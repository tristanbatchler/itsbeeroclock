import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as iam from "aws-cdk-lib/aws-iam";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";
import { viewerRequestCode } from "./viewer-request";

// The old domain expires about 26 March 2027 and won't be renewed. Until then
// these hosts redirect to APP_DOMAIN_NAME. "Retiring itsbeeroclock.au" in
// infra/cdk/README.md says how to remove them.
const OLD_HOSTS = ["itsbeeroclock.au", "www.itsbeeroclock.au"];

export class BeerOClockStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const domainName = process.env.APP_DOMAIN_NAME;
    if (!domainName) {
      throw new Error("APP_DOMAIN_NAME environment variable not set");
    }
    if (OLD_HOSTS.includes(domainName)) {
      throw new Error(
        `APP_DOMAIN_NAME is still ${domainName}, which would redirect to itself. Set it to beer.tbat.me.`,
      );
    }

    // A forgotten secret fails the deploy rather than shipping broken sign-in.
    const requireEnv = (name: string): string => {
      const value = process.env[name];
      if (!value) {
        throw new Error(`${name} environment variable not set`);
      }
      return value;
    };

    const frontendBucket = new s3.Bucket(this, "FrontendBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Separate bucket for user-uploaded content (custom beer thumbnails).
    // Served via CloudFront OAC — not publicly accessible directly.
    const uploadsBucket = new s3.Bucket(this, "UploadsBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const apiFn = new lambda.Function(this, "ApiFn", {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      architecture: lambda.Architecture.ARM_64,
      handler: "bootstrap",
      code: lambda.Code.fromAsset("../../backend/deployment.zip"),
      timeout: cdk.Duration.seconds(15),
      environment: {
        GOOGLE_CLIENT_ID: requireEnv("GOOGLE_CLIENT_ID"),
        GOOGLE_CLIENT_SECRET: requireEnv("GOOGLE_CLIENT_SECRET"),
        SESSION_SECRET: requireEnv("SESSION_SECRET"),
        APP_ORIGIN: `https://${domainName}`,
      },
    });

    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ],
        resources: ["*"],
      }),
    );

    const table = new dynamodb.Table(this, "BeerTable", {
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    table.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
    });

    // GSI2: supports time-range queries on a user's drinks.
    // PK (partition) = USER#{userId}, Timestamp (sort) = epoch ms integer.
    // Use QueryDrinksByTimeRange() in keys.go to build the KeyConditionExpression.
    table.addGlobalSecondaryIndex({
      indexName: "GSI2",
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "Timestamp", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    table.grantReadWriteData(apiFn);
    apiFn.addEnvironment("TABLE_NAME", table.tableName);

    uploadsBucket.grantPut(apiFn);
    uploadsBucket.grantDelete(apiFn); // Delete data removes custom beer images
    apiFn.addEnvironment("S3_BUCKET", uploadsBucket.bucketName);
    apiFn.addEnvironment("APP_DOMAIN_NAME", domainName);

    const normaliseRequestFn = new cloudfront.Function(
      this,
      "NormaliseRequest",
      {
        functionName: "beeroclock-normalise-request",
        code: cloudfront.FunctionCode.fromInline(
          viewerRequestCode(domainName, OLD_HOSTS),
        ),
        runtime: cloudfront.FunctionRuntime.JS_2_0,
      },
    );

    const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this,
      "SecurityHeaders",
      {
        responseHeadersPolicyName: "beeroclock-security-headers",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.days(365),
            includeSubdomains: true,
            override: true,
          },
        },
      },
    );

    const cacheHeadersAssets = new cloudfront.ResponseHeadersPolicy(
      this,
      "CacheHeadersAssets",
      {
        responseHeadersPolicyName: "beeroclock-cache-headers-assets",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.days(365),
            includeSubdomains: true,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: "Cache-Control",
              value: "max-age=31536000, immutable",
              override: true,
            },
          ],
        },
      },
    );

    const cacheHeadersDefault = new cloudfront.ResponseHeadersPolicy(
      this,
      "CacheHeadersDefault",
      {
        responseHeadersPolicyName: "beeroclock-cache-headers-default",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.days(365),
            includeSubdomains: true,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: "Cache-Control",
              value: "max-age=604800",
              override: true,
            },
          ],
        },
      },
    );

    const api = new apigw.LambdaRestApi(this, "BeerOClockApi", {
      handler: apiFn,
      proxy: true,
      deployOptions: {
        stageName: "prod",
        loggingLevel: apigw.MethodLoggingLevel.INFO,
        // Data tracing would write Cookie and Set-Cookie values and sign-in codes to CloudWatch.
        dataTraceEnabled: false,
        metricsEnabled: true,
      },
    });

    // Covers beer.tbat.me, itsbeeroclock.au and *.itsbeeroclock.au, because a
    // distribution has only one certificate.
    const certificate = acm.Certificate.fromCertificateArn(
      this,
      "Certificate",
      "arn:aws:acm:us-east-1:295309428291:certificate/26755358-66e1-4af8-a401-050403c47ac0",
    );

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      domainNames: [domainName, ...OLD_HOSTS],
      certificate,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cacheHeadersDefault,
        functionAssociations: [
          {
            function: normaliseRequestFn,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        "/assets/*": {
          origin:
            origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: cacheHeadersAssets,
        },
        "/api/*": {
          origin: new origins.RestApiOrigin(api),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy:
            cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy,
          functionAssociations: [
            {
              function: normaliseRequestFn,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },
        "/custom/*": {
          origin: origins.S3BucketOrigin.withOriginAccessControl(uploadsBucket),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy,
        },
      },
      errorResponses: [
        // Return index.html for unknown routes so React Router can handle them.
        // Must use 200 status — returning 404 causes monitoring tools, crawlers,
        // and isitdown checkers to report the site as down even though it works.
        {
          httpStatus: 403,
          responseHttpStatus: 200,
          responsePagePath: "/index.html",
        },
        {
          httpStatus: 404,
          responseHttpStatus: 200,
          responsePagePath: "/index.html",
        },
      ],
    });

    new s3deploy.BucketDeployment(this, "DeployFrontend", {
      sources: [s3deploy.Source.asset("../../frontend/dist")],
      destinationBucket: frontendBucket,
      prune: false,
      memoryLimit: 1024,
      ephemeralStorageSize: cdk.Size.mebibytes(1024),
      distribution,
      distributionPaths: ["/*"],
    });

    new cdk.CfnOutput(this, "CloudFrontUrl", {
      value: `https://${distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, "ApiUrl", { value: api.url });
    new cdk.CfnOutput(this, "TableName", { value: table.tableName });
    new cdk.CfnOutput(this, "UploadsBucketName", {
      value: uploadsBucket.bucketName,
    });
  }
}

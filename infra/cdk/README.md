# Beer O'Clock — Infrastructure (CDK)

This directory contains the AWS CDK stack that provisions all cloud resources for Beer O'Clock.

## What gets deployed

| Resource         | Purpose                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `FrontendBucket` | S3 bucket for the compiled React app (static assets, beer images)                                                  |
| `UploadsBucket`  | S3 bucket for user-uploaded custom beer thumbnails. Uses `RETAIN` removal policy so uploads survive stack updates. |
| `ApiFn`          | Go Lambda function (ARM64, provided.al2023)                                                                        |
| `BeerTable`      | DynamoDB single-table with GSI1 (catalogue scan) and GSI2 (drink time-range queries)                               |
| `BeerOClockApi`  | API Gateway (Lambda proxy)                                                                                         |
| `Distribution`   | CloudFront distribution serving the frontend, `/api/*` (API Gateway), and `/custom/*` (uploads bucket)             |

## CloudFront behaviors

| Path pattern   | Origin           | Notes                                                                                 |
| -------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `/assets/*`    | `FrontendBucket` | Immutable cache (`Cache-Control: max-age=31536000, immutable`)                        |
| `/api/*`       | API Gateway      | Caching disabled; forwards `Authorization` header via `ALL_VIEWER_EXCEPT_HOST_HEADER` |
| `/custom/*`    | `UploadsBucket`  | User-uploaded thumbnails via CloudFront OAC                                           |
| `/*` (default) | `FrontendBucket` | 7-day cache TTL (`max-age=604800`); SPA fallback via `errorResponses` returning 200   |

The default behavior uses a CloudFront Function (`beeroclock-normalise-request`) on viewer-request to redirect the old domain, itsbeeroclock.au, to the same path on the current one. Its code is in `lib/viewer-request.ts`, with tests in `test/`. It also runs on `/api/*`, where it only redirects the start of a sign-in, so tabs still open on the old domain can finish syncing.

**Important:** `errorResponses` maps S3 403/404 → `index.html` with `responseHttpStatus: 200`. This is required so that monitoring tools, crawlers, and uptime checkers see a 200 for all valid SPA routes. Using 404 here causes external monitors to incorrectly report the site as down.

## Environment variables injected into the Lambda at deploy time

The CDK reads these from your local environment at deploy time and injects them into the Lambda automatically:

| Variable                  | Purpose                                                    |
| ------------------------- | ---------------------------------------------------------- |
| `TABLE_NAME`              | DynamoDB table name (set automatically from stack output)  |
| `S3_BUCKET`               | Uploads bucket name (set automatically from stack output)  |
| `APP_DOMAIN_NAME`         | Your domain (used to construct CloudFront image URLs)      |
| `GOOGLE_CLIENT_ID`        | Google OAuth client ID. The stack throws if it's missing   |
| `GOOGLE_CLIENT_SECRET`    | Google OAuth client secret. The stack throws if it's missing |
| `SESSION_SECRET`          | Signs session cookies. The stack throws if it's missing    |
| `APP_ORIGIN`              | Set by the stack to `https://{APP_DOMAIN_NAME}`            |

You do **not** need to manage these manually in production — CDK handles it.

## First deploy

```bash
# From the repo root
cd infra/cdk
npx cdk bootstrap   # once per AWS account/region
npx cdk deploy BeerOClockStack
```

## CI/CD

The `GitHubRoleStack` provisions the IAM OIDC role used by GitHub Actions. Deploy it once:

```bash
npx cdk deploy GitHubRoleStack
```

Copy the `RoleArn` output into the `AWS_DEPLOY_ROLE_ARN` GitHub secret. After that, every push to `master` deploys automatically via `.github/workflows/deploy.yml` — no long-lived AWS credentials stored anywhere.

After deploying, note the stack outputs:

```
BeerOClockStack.TableName        → copy to TABLE_NAME in .env
BeerOClockStack.UploadsBucketName → copy to S3_BUCKET in .env
BeerOClockStack.CloudFrontUrl    → your CloudFront URL (before custom domain is active)
BeerOClockStack.ApiUrl           → API Gateway URL (for debugging)
```

These values are only needed in `.env` for **local development**. In production the Lambda gets them automatically.

## Subsequent deploys

```bash
# From repo root — builds frontend + backend then deploys
npm run deploy
```

Or manually:

```bash
cd backend && ./build_lambda.sh && cd ..
cd infra/cdk && npx cdk deploy
```

The `BucketDeployment` construct syncs the latest `frontend/dist/` to S3 and invalidates CloudFront automatically.

## Useful commands

```bash
npx cdk diff     # compare local stack with what's deployed
npx cdk synth    # emit the CloudFormation template without deploying
npx cdk destroy  # tear down (UploadsBucket is RETAIN — won't be deleted)
```

## Retiring itsbeeroclock.au

The old domain expires about 26 March 2027. After that, ACM can't renew a certificate that includes it, so do this before July 2027:

1. Request a certificate for the new domain only. It validates by itself, because the CNAME already in Cloudflare is the same one:

   ```bash
   aws acm request-certificate --region us-east-1 --domain-name beer.tbat.me --validation-method DNS
   ```

2. In `lib/cdk-stack.ts`, use the new certificate ARN and set `domainNames: [domainName]`. Remove `OLD_HOSTS`, its check, `normaliseRequestFn` and both `functionAssociations`.
3. Delete `lib/viewer-request.ts` and its test.
4. After deploying, delete the unused certificates in ACM (us-east-1). Keep the validation CNAME in Cloudflare, because renewals need it.

## Notes

- The ACM certificate ARN is hardcoded in `cdk-stack.ts`. It must be in `us-east-1` (CloudFront requirement). Update it if you're deploying to a different account.
- `BeerTable` uses `RETAIN` with point-in-time recovery on, so deleting the stack leaves the table and its data in place.
- The `FrontendBucket` uses `DESTROY` + `autoDeleteObjects` — it is fully replaced on every deploy. Never store anything important there manually.
- The `UploadsBucket` uses `RETAIN` — it will not be deleted even if you run `cdk destroy`. This protects user-uploaded images.
- Cache TTL for the default behavior is 7 days (`max-age=604800`). Assets under `/assets/*` use immutable caching and are content-hashed by Vite, so they can be cached indefinitely.

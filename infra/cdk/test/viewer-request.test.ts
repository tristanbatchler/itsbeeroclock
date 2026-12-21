import { viewerRequestCode } from "../lib/viewer-request";

const code = viewerRequestCode("new.test", ["old.test", "www.old.test"]);
const handler = new Function(`${code}; return handler;`)();

const request = (host: string, uri: string, querystring = {}) => ({
  request: { method: "GET", uri, querystring, headers: { host: { value: host } } },
});

test("the new domain passes through", () => {
  const event = request("new.test", "/about");
  expect(handler(event)).toBe(event.request);
});

test.each(["old.test", "www.old.test"])("%s redirects to the same path", (host) => {
  const response = handler(request(host, "/about"));
  expect(response.statusCode).toBe(301);
  expect(response.headers.location.value).toBe("https://new.test/about");
});

test("the redirect keeps the query string", () => {
  const response = handler(
    request("old.test", "/", {
      a: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] },
      b: { value: "x%20y" },
      flag: { value: "" },
    }),
  );
  expect(response.headers.location.value).toBe("https://new.test/?a=1&a=2&b=x%20y&flag");
});

test("old API calls pass through, but sign-in starts on the new domain", () => {
  const event = request("old.test", "/api/sync");
  expect(handler(event)).toBe(event.request);
  expect(handler(request("old.test", "/api/auth/google/start")).headers.location.value).toBe(
    "https://new.test/api/auth/google/start",
  );
});

test("the old service worker is replaced, not redirected", () => {
  const response = handler(request("old.test", "/sw.js"));
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"].value).toBe("text/javascript");
  expect(() => new Function(response.body.data)).not.toThrow();
  expect(response.body.data).toContain("unregister()");
});

test("the code fits CloudFront's 10 KB limit", () => {
  expect(Buffer.byteLength(viewerRequestCode("beer.tbat.me", ["itsbeeroclock.au"]))).toBeLessThan(10240);
});

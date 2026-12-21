// Replaces the old domain's service worker. Without it, returning visitors would
// keep getting the app from the old worker's cache and never reach the redirect.
// It clears the caches, unregisters itself and reloads open tabs, which then redirect.
const RETIRE_SERVICE_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const key of await caches.keys()) await caches.delete(key);
  const tabs = await self.clients.matchAll({ type: 'window' });
  await self.registration.unregister();
  await Promise.all(tabs.map((tab) => tab.navigate(tab.url).catch(() => {})));
})()));
`;

/**
 * Code for the CloudFront Function that sends the old hosts to the new domain.
 *
 * Two paths on the old hosts are not redirected:
 * - /sw.js, because browsers reject a service worker script that redirects.
 * - /api/*, so tabs still running the old app can finish syncing. Starting a
 *   sign-in does redirect, because Google returns to the new domain and the state
 *   cookie has to be set there.
 */
export function viewerRequestCode(
  domainName: string,
  oldHosts: string[],
): string {
  return `
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (!${JSON.stringify(oldHosts)}.includes(request.headers.host.value)) {
    return request;
  }
  if (uri === '/sw.js') {
    return {
      statusCode: 200,
      statusDescription: 'OK',
      headers: { 'content-type': { value: 'text/javascript' } },
      body: { encoding: 'text', data: ${JSON.stringify(RETIRE_SERVICE_WORKER)} }
    };
  }
  if (uri.startsWith('/api/') && uri !== '/api/auth/google/start') {
    return request;
  }
  var query = [];
  Object.keys(request.querystring).forEach(function (key) {
    var param = request.querystring[key];
    (param.multiValue || [param]).forEach(function (item) {
      query.push(item.value === '' ? key : key + '=' + item.value);
    });
  });
  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: {
      location: {
        value: 'https://${domainName}' + uri + (query.length ? '?' + query.join('&') : '')
      }
    }
  };
}
`;
}

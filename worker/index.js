export { KchatHub } from './hub.js';

function withSecurityHeaders(response, { noStore = false } = {}) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (noStore) {
    headers.set('Cache-Control', 'no-store');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getHubStub(env) {
  const id = env.KCHAT_HUB.idFromName('global');
  return env.KCHAT_HUB.get(id);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    // WebSocket upgrade -> Durable Object
    if (pathname === '/ws') {
      return getHubStub(env).fetch(request);
    }

    // REST API -> Durable Object
    if (pathname.startsWith('/api/')) {
      const response = await getHubStub(env).fetch(request);
      return withSecurityHeaders(response, { noStore: pathname.startsWith('/api/admin/') });
    }

    // Separate admin panel page
    if (pathname === '/admin' || pathname === '/admin/') {
      const assetReq = new Request(new URL('/admin.html', url.origin), request);
      const response = await env.ASSETS.fetch(assetReq);
      return withSecurityHeaders(response, { noStore: true });
    }

    // Root and SPA room routes
    if (pathname === '/' || /^\/room\/[a-z0-9]{4,12}\/?$/i.test(pathname)) {
      const assetReq = new Request(new URL('/index.html', url.origin), request);
      const response = await env.ASSETS.fetch(assetReq);
      return withSecurityHeaders(response);
    }

    // Static assets
    const assetRes = await env.ASSETS.fetch(request);
    if (assetRes.status === 404 && !pathname.includes('.')) {
      const fallback = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), request));
      return withSecurityHeaders(fallback);
    }
    return withSecurityHeaders(assetRes);
  },
};

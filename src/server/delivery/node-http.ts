import * as image from './http.ts';
import * as trash from './trash-http.ts';
import * as shared from '../sharing/image-http.ts';
import * as backup from '../backup/file-http.ts';

const routes: {
  path: RegExp;
  handle: (request: Request, id: string) => Response | Promise<Response>;
  options?: () => Response;
  unsupported?: () => Response;
}[] = [
  {
    path: /^\/i\/([^/]+)$/,
    handle: (request: Request, imageId: string) =>
      image[request.method === 'HEAD' ? 'HEAD' : 'GET'](request, imageId),
    options: image.OPTIONS,
    unsupported: image.POST,
  },
  {
    path: /^\/s\/image\/([^/]+)\/media$/,
    handle: (request: Request, token: string) =>
      shared[request.method === 'HEAD' ? 'HEAD' : 'GET'](request, token),
  },
  {
    path: /^\/api\/trash\/([^/]+)\/preview$/,
    handle: (request: Request, id: string) =>
      trash[request.method === 'HEAD' ? 'HEAD' : 'GET'](request, id),
  },
  {
    path: /^\/api\/backups\/([^/]+)\/file$/,
    handle: (request: Request, id: string) =>
      backup[request.method === 'HEAD' ? 'HEAD' : 'GET'](request, {
        params: Promise.resolve({ id }),
      }),
  },
];

export function mediaResponse(request: Request) {
  // Next's Pages API restores the original URL before calling this handler.
  // Do not read req.query: rewrites merge route parameters into that object.
  const pathname = new URL(request.url).pathname;
  for (const route of routes) {
    const match = route.path.exec(pathname);
    if (!match) continue;
    let id: string;
    try {
      id = decodeURIComponent(match[1]);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      return new Response(null, {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (request.method === 'GET' || request.method === 'HEAD')
      return route.handle(request, id);
    const headers = {
      'Cache-Control': 'no-store',
      Allow: 'GET, HEAD, OPTIONS',
    };
    if (request.method === 'OPTIONS')
      return route.options?.() ?? new Response(null, { status: 204, headers });
    return (
      route.unsupported?.() ?? new Response(null, { status: 405, headers })
    );
  }
  return new Response(null, {
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  });
}

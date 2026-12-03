import { beforeEach, expect, it, vi } from 'vitest';
import { mediaResponse } from '../../../src/server/delivery/node-http.ts';

const handlers = vi.hoisted(() => ({
  image: vi.fn(),
  shared: vi.fn(),
  trash: vi.fn(),
  backup: vi.fn(),
}));
vi.mock('../../../src/server/delivery/http.ts', () => ({
  GET: handlers.image,
  HEAD: handlers.image,
  OPTIONS: () => new Response(null, { status: 204 }),
  POST: () => new Response(null, { status: 405 }),
}));
vi.mock('../../../src/server/sharing/image-http.ts', () => ({
  GET: handlers.shared,
  HEAD: handlers.shared,
}));
vi.mock('../../../src/server/delivery/trash-http.ts', () => ({
  GET: handlers.trash,
  HEAD: handlers.trash,
}));
vi.mock('../../../src/server/backup/file-http.ts', () => ({
  GET: handlers.backup,
  HEAD: handlers.backup,
}));
beforeEach(() => {
  vi.resetAllMocks();
  for (const handler of Object.values(handlers))
    handler.mockImplementation(() => new Response(null));
});

it.each([
  ['/i/original-image', 'image', 'original-image'],
  ['/s/image/original-token/media', 'shared', 'original-token'],
  ['/api/trash/original-image/preview', 'trash', 'original-image'],
  ['/api/backups/original-backup/file', 'backup', 'original-backup'],
] as const)(
  'uses the original %s path and preserves raw duplicate/unknown query keys',
  async (path, name, id) => {
    const request = new Request(
      `http://localhost${path}?id=forged&imageId=forged&token=forged&type=original&type=thumbnail&__proto__=value&nxtPid=forged`,
      { headers: { cookie: 'owner=real', 'x-ariso-auth-ip': '192.0.2.1' } },
    );
    await mediaResponse(request);
    expect(handlers[name]).toHaveBeenCalledOnce();
    expect(handlers[name].mock.calls[0][0]).toBe(request);
    if (name === 'backup')
      expect(await handlers[name].mock.calls[0][1].params).toEqual({ id });
    else expect(handlers[name].mock.calls[0][1]).toBe(id);
    expect(new URL(request.url).searchParams.getAll('type')).toEqual([
      'original',
      'thumbnail',
    ]);
    expect(new URL(request.url).searchParams.get('__proto__')).toBe('value');
    expect(request.headers.get('cookie')).toBe('owner=real');
  },
);

it.each([
  '/api/media-response',
  '/api/media-response?token=original-token&imageId=original-image',
  '/api/media-response/share/original-token',
  '/_next/data/build/i/original-image.json',
])(
  'never exposes the internal transport as an additional image URL: %s',
  async (path) => {
    const response = await mediaResponse(
      new Request(`http://localhost${path}`),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const handler of Object.values(handlers))
      expect(handler).not.toHaveBeenCalled();
  },
);

it.each(['/i/%ZZ', '/s/image/%E0%A4/media', '/api/backups/%FF/file'])(
  'returns a bounded input error for malformed path encoding: %s',
  async (path) => {
    const response = await mediaResponse(
      new Request(`http://localhost${path}`),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const handler of Object.values(handlers))
      expect(handler).not.toHaveBeenCalled();
  },
);

it.each(['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])(
  'does not start media delivery for %s',
  async (method) => {
    const response = await mediaResponse(
      new Request('http://localhost/api/backups/backup-id/file', { method }),
    );
    expect(response.status).toBe(method === 'OPTIONS' ? 204 : 405);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    for (const handler of Object.values(handlers))
      expect(handler).not.toHaveBeenCalled();
  },
);

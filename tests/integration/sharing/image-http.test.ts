import { afterAll, beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { launchLocalDelivery } from '../delivery/local-fixture.ts';
import { mediaImages } from '../../../src/server/media/schema.ts';
import { imageShares } from '../../../src/server/sharing/image-schema.ts';

let app: Awaited<ReturnType<typeof launchLocalDelivery>>;
let asset: Awaited<ReturnType<typeof app.seed>>;
beforeAll(async () => {
  app = await launchLocalDelivery();
  asset = await app.seed();
  app.db
    .update(mediaImages)
    .set({ visibility: 'private' })
    .where(eq(mediaImages.id, asset.imageId))
    .run();
}, 30000);
afterAll(async () => {
  await app?.close();
});

it('serves a public PNG directly and leaves the framework optimizer unavailable', async () => {
  const publicAsset = await app.seed();
  const imagePath = `/i/${publicAsset.imageId}?type=original`;
  const direct = await fetch(`${app.origin}${imagePath}`);
  expect(direct.status).toBe(200);
  expect(direct.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await direct.arrayBuffer())).toEqual(publicAsset.bytes);
  const query = new URLSearchParams({ url: imagePath, w: '640', q: '75' });
  const optimized = await fetch(`${app.origin}/_next/image?${query}`);
  expect(optimized.status).toBe(404);
});

it('enforces real owner sessions and source checks, serves an independent anonymous view, and revokes its private bytes', async () => {
  const endpoint = `${app.origin}/api/images/${asset.imageId}/share`;
  expect((await fetch(endpoint)).status).toBe(401);
  expect(
    (
      await fetch(endpoint, {
        headers: { authorization: `Bearer ${app.token}` },
      })
    ).status,
  ).toBe(401);
  const setup = await fetch(endpoint, { headers: { cookie: app.cookie } });
  expect(setup.status).toBe(200);
  expect(await setup.json()).toMatchObject({
    share: null,
    sourceVersion: 'original',
  });
  const body = JSON.stringify({ sourceVersion: 'original', hours: 1 });
  expect(
    (
      await fetch(endpoint, {
        method: 'POST',
        headers: {
          cookie: app.cookie,
          origin: 'https://unrelated.example',
          'content-type': 'application/json',
        },
        body,
      })
    ).status,
  ).toBe(403);
  const created = await fetch(endpoint, {
    method: 'POST',
    headers: {
      cookie: app.cookie,
      origin: app.origin,
      'content-type': 'application/json',
    },
    body,
  });
  expect(created.status).toBe(200);
  const { share } = await created.json();
  const page = await fetch(`${app.origin}/s/image/${share.token}`);
  expect(page.status).toBe(200);
  expect(page.headers.get('cache-control')).toContain('no-store');
  expect(page.headers.get('referrer-policy')).toBe('no-referrer');
  const html = await page.text();
  expect(html).toContain('临时图片分享');
  expect(html).not.toContain('旅行.final');
  const media = `${app.origin}/s/image/${share.token}/media`;
  const bytes = await fetch(media, { redirect: 'manual' });
  expect(bytes.status).toBe(200);
  expect(bytes.headers.get('cache-control')).toBe('private, no-store');
  expect(bytes.headers.get('location')).toBeNull();
  expect(Buffer.from(await bytes.arrayBuffer())).toEqual(asset.bytes);
  expect(
    (
      await fetch(`${app.origin}/i/${asset.imageId}?type=original`, {
        redirect: 'manual',
      })
    ).status,
  ).toBe(401);
  expect((await fetch(`${media}?type=original`)).status).toBe(400);
  const listing = await fetch(`${app.origin}/api/shares/images`, {
    headers: { cookie: app.cookie },
  });
  expect(await listing.json()).toMatchObject({
    total: 1,
    items: [{ imageId: asset.imageId }],
  });
  const revoked = await fetch(endpoint, {
    method: 'DELETE',
    headers: { cookie: app.cookie, origin: app.origin },
  });
  expect(revoked.status).toBe(200);
  for (const method of ['GET', 'HEAD']) {
    const unavailableMedia = await fetch(media, { method });
    expect(unavailableMedia.status).toBe(410);
    expect(unavailableMedia.headers.get('cache-control')).toBe(
      'private, no-store',
    );
  }
  const unavailablePage = await fetch(`${app.origin}/s/image/${share.token}`);
  expect(unavailablePage.status).toBe(410);
  expect(await unavailablePage.text()).not.toContain('旅行.final');
});

it('returns 410 for a pre-expired private share page and media GET and HEAD', async () => {
  const expiredAsset = await app.seed();
  app.db
    .update(mediaImages)
    .set({ visibility: 'private' })
    .where(eq(mediaImages.id, expiredAsset.imageId))
    .run();
  const created = await fetch(
    `${app.origin}/api/images/${expiredAsset.imageId}/share`,
    {
      method: 'POST',
      headers: {
        cookie: app.cookie,
        origin: app.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sourceVersion: 'original', hours: 1 }),
    },
  );
  expect(created.status).toBe(200);
  const { share } = await created.json();
  app.db
    .update(imageShares)
    .set({ expiresAt: new Date(0) })
    .where(eq(imageShares.imageId, expiredAsset.imageId))
    .run();

  const pageUrl = `${app.origin}/s/image/${share.token}`;
  const page = await fetch(pageUrl);
  expect(page.status).toBe(410);
  expect(page.headers.get('cache-control')).toContain('no-store');
  expect(await page.text()).not.toContain('旅行.final');
  for (const method of ['GET', 'HEAD']) {
    const media = await fetch(`${pageUrl}/media`, { method });
    expect(media.status).toBe(410);
    expect(media.headers.get('cache-control')).toBe('private, no-store');
  }
});

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAccessProtectionRuntime } from '../../../src/server/access-protection/runtime.ts';
import { updateAccessProtectionSettings } from '../../../src/server/access-protection/settings.ts';
import {
  createClientIpResolver,
  stampClientIp,
} from '../../../src/server/http/client-ip.ts';
import { getAuth } from '../../../src/server/identity/auth.ts';
import { updateSmtpSettings } from '../../../src/server/identity/mail.ts';
import { createContentMutations } from '../../../src/server/runtime/content-mutations.ts';
import { createSecretCrypto } from '../../../src/server/runtime/crypto.ts';
import { openRuntimeDatabase } from '../../../src/server/runtime/db.ts';
import { parseRuntimeEnv } from '../../../src/server/runtime/env.ts';
import { migrateRuntimeDatabase } from '../../../src/server/runtime/migrations.ts';
import { siteSettings } from '../../../src/server/site/schema.ts';
import { email, password, seedAuthOwner } from './auth-fixture.ts';

let connection: ReturnType<typeof openRuntimeDatabase>;
let runtime: Parameters<typeof getAuth>[0];
let media: ReturnType<typeof createAccessProtectionRuntime>;
let origin: string;
let clock = Date.now();
const paths = ['sign-in/email', 'request-password-reset'] as const;
type AuthPath = (typeof paths)[number];

function stampedHeaders(
  setting: string | undefined,
  peer: string | undefined,
  forwarded: string | undefined,
  marker = 1,
) {
  const request = {
    headers: {
      ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }),
      'x-ariso-auth-ip': `203.0.113.${marker}`,
    },
    socket: { remoteAddress: peer },
  } as unknown as IncomingMessage;
  stampClientIp(request, createClientIpResolver(setting));
  return request.headers as Record<string, string>;
}

function post(path: AuthPath, headers: Record<string, string>) {
  return getAuth(runtime)!.handler(
    new Request(`${origin}/api/auth/${path}`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(
        path === 'sign-in/email'
          ? { email, password }
          : { email: 'absent@example.test', redirectTo: '/reset-password' },
      ),
    }),
  );
}

beforeEach(async () => {
  // The real memory limiter retains state across auth instances in one process.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime((clock += 60_001));
  connection = openRuntimeDatabase(':memory:');
  migrateRuntimeDatabase(connection.db, resolve('drizzle'));
  origin = 'http://localhost:3186';
  await seedAuthOwner(connection, origin);
  const config = parseRuntimeEnv({
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    ARISO_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    LOG_LEVEL: 'error',
  });
  runtime = {
    connection,
    config,
    github: { enabled: false, clientId: '', clientSecret: null },
    contentMutations: createContentMutations(),
  };
  // An unknown recipient exercises reset throttling without contacting SMTP.
  updateSmtpSettings(connection.db, createSecretCrypto(config.encryptionKey), {
    host: 'localhost',
    port: 465,
    mode: 'tls',
    fromName: 'Ariso',
    fromEmail: 'sender@example.test',
    clearCredentials: true,
  });
  updateAccessProtectionSettings(connection.db, {
    mode: 'enforce',
    rate: 10,
    burst: 200,
  });
  media = createAccessProtectionRuntime({
    db: connection.db,
    logger: { info: vi.fn(), warn: vi.fn() },
  });
});

afterEach(() => {
  media?.stop();
  connection?.close();
  vi.useRealTimers();
});

it.each([
  ['direct', 'none', '198.51.100.'],
  ['unconfigured', undefined, '198.51.100.'],
  ['missing proxy chain', '192.0.2.10', undefined],
  ['invalid proxy chain', '192.0.2.10', 'invalid-'],
])(
  'keeps login and reset limits on the socket source with %s configuration',
  async (_label, setting, forwarded) => {
    const headers = (attempt: number) =>
      stampedHeaders(
        setting,
        '::ffff:192.0.2.10',
        forwarded === undefined ? undefined : `${forwarded}${attempt}`,
        attempt,
      );
    for (const path of paths) {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const response = await post(path, headers(attempt));
        expect(response.status).toBe(attempt <= 3 ? 200 : 429);
        if (attempt === 4)
          expect(Number(response.headers.get('x-retry-after'))).toBeGreaterThan(
            0,
          );
      }
    }
    const blocked = media.check(
      new Request(`${origin}/i/example`, { headers: headers(1) }),
      false,
    );
    if (setting !== 'none') {
      expect(blocked?.status).toBe(503);
      expect(await blocked!.json()).toMatchObject({
        code: 'ACCESS_PROTECTION_IP_UNAVAILABLE',
      });
    } else expect(blocked).toBeNull();
  },
);

it.each(paths)(
  'gives trusted proxy clients independent %s limits that survive an origin change',
  async (path) => {
    const headers = (client: string) =>
      stampedHeaders('192.0.2.10', '192.0.2.10', client);
    for (const client of ['198.51.100.20', '198.51.100.21']) {
      for (let attempt = 0; attempt < 3; attempt++)
        expect((await post(path, headers(client))).status).toBe(200);
    }
    const original = origin;
    for (origin of [original, 'https://updated.example.test', original]) {
      connection.db.update(siteSettings).set({ publicUrl: origin }).run();
      for (const client of ['198.51.100.20', '198.51.100.21'])
        expect((await post(path, headers(client))).status).toBe(429);
    }
  },
);

it('keeps a shared login and reset allowance when neither source nor peer is available', async () => {
  for (const path of paths) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const headers = stampedHeaders(
        'none',
        undefined,
        `198.51.100.${attempt}`,
        attempt,
      );
      expect(headers['x-ariso-auth-ip']).toBeUndefined();
      expect((await post(path, headers)).status).toBe(attempt <= 3 ? 200 : 429);
    }
  }
});

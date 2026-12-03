import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { hashPassword } from 'better-auth/crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { GET, POST } from '../../../src/app/api/auth/[...all]/route.ts';
import { POST as changeAccountPassword } from '../../../src/app/api/account/password/route.ts';
import { getAuth } from '../../../src/server/identity/auth.ts';
import * as mail from '../../../src/server/identity/mail.ts';
import { resetCliPassword } from '../../../src/server/identity/reset-password.ts';
import {
  account,
  session,
  smtpSettings,
  verification,
} from '../../../src/server/identity/schema.ts';
import { siteSettings } from '../../../src/server/site/schema.ts';
import { createSecretCrypto } from '../../../src/server/runtime/crypto.ts';
import { openRuntimeDatabase } from '../../../src/server/runtime/db.ts';
import { migrateRuntimeDatabase } from '../../../src/server/runtime/migrations.ts';
import { initializeRuntimePaths } from '../../../src/server/runtime/paths.ts';
import { startServer } from '../../../src/server/startup/server-start.ts';
import * as runtimeLogger from '../../../src/server/runtime/logger.ts';
import { prepareInitialStorage } from '../../../src/server/storage/defaults.ts';
import {
  createSmtpCertificates,
  openSmtpFixture,
} from '../../experiments/identity/smtp-fixture.ts';
import { email, password, seedAuthOwner } from './auth-fixture.ts';
import { launchPasswordResetProcess } from './password-reset-process.ts';

const origin = 'http://localhost:3184';
const nextPassword = 'production-reset-new-password';
let directory: string;
let connection: ReturnType<typeof openRuntimeDatabase>;
let runtime: ReturnType<typeof startServer>;
let auth: NonNullable<ReturnType<typeof getAuth>>;
let certificates: ReturnType<typeof createSmtpCertificates>;
let deliveries: { token: string; url: string }[];
let diagnostics: string[];
const createLogger = runtimeLogger.createRuntimeLogger;
const fixtures: Awaited<ReturnType<typeof openSmtpFixture>>[] = [];
const originalTransport = nodemailer.createTransport.bind(nodemailer);
const state = globalThis as typeof globalThis & {
  arisoServerRuntime?: ReturnType<typeof startServer>;
};
let ip = 0;
function post(
  path: string,
  body: object,
  headers: Record<string, string> = {},
) {
  return POST(
    new Request(`${origin}/api/auth/${path}`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-ariso-auth-ip': `192.0.2.${++ip}`,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}
const apply = (address = email, headers = {}) =>
  post(
    'request-password-reset',
    { email: address, redirectTo: '/arbitrary-page' },
    headers,
  );
const reset = (token: string, newPassword = nextPassword) =>
  post('reset-password', { token, newPassword });
const login = (value = password) =>
  post('sign-in/email', { email, password: value });
const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
const readSession = async (value: string) =>
  (
    await GET(
      new Request(`${origin}/api/auth/get-session`, {
        headers: { cookie: value },
      }),
    )
  ).json();
const credential = () => connection.db.select().from(account).get()!.password;
function saveSmtp(port = 465) {
  mail.updateSmtpSettings(
    connection.db,
    createSecretCrypto(runtime.config.encryptionKey),
    {
      host: 'localhost',
      port,
      mode: 'tls',
      fromName: 'Ariso',
      fromEmail: 'sender@example.test',
      clearCredentials: true,
    },
  );
}
function captureMail() {
  return vi
    .spyOn(mail, 'sendSmtpMail')
    .mockImplementation(async (_config, message) => {
      const url = message.text.match(/https?:\/\/[^\s]+/)![0];
      deliveries.push({ url, token: new URL(url).pathname.split('/').at(-1)! });
      return {
        acceptance: 'smtp-accepted',
        finalReceipt: 'unverified',
        accepted: [message.to],
        rejected: [],
        messageId: 'isolated-reset-mail',
      };
    });
}
function trustFixture() {
  vi.spyOn(nodemailer, 'createTransport').mockImplementation((options) =>
    originalTransport({
      ...(options as SMTPTransport.Options),
      tls: { ...(options as SMTPTransport.Options).tls, ca: certificates.ca },
    }),
  );
}
beforeAll(() => {
  certificates = createSmtpCertificates();
});
afterAll(() => certificates.close());
beforeEach(async () => {
  diagnostics = [];
  vi.spyOn(runtimeLogger, 'createRuntimeLogger').mockImplementation(
    (module, level) =>
      createLogger(module, level, {
        write(value) {
          diagnostics.push(value);
        },
      }),
  );
  directory = mkdtempSync(join(tmpdir(), 'ariso-password-reset-production-'));
  const env = {
    DATA_DIR: join(directory, 'data'),
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    ARISO_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    LOG_LEVEL: 'error',
  };
  initializeRuntimePaths(env.DATA_DIR);
  connection = openRuntimeDatabase(join(env.DATA_DIR, 'ariso.db'));
  migrateRuntimeDatabase(connection.db, resolve('drizzle'));
  prepareInitialStorage(connection.db, {
    storage: join(env.DATA_DIR, 'storage'),
  });
  await seedAuthOwner(connection, origin);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  runtime = startServer();
  auth = getAuth(runtime)!;
  deliveries = [];
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  await runtime?.stop();
  delete state.arisoServerRuntime;
  vi.unstubAllEnvs();
  connection?.close();
  rmSync(directory, { recursive: true, force: true });
});

it('keeps absent SMTP unavailable for known and unknown emails without generating a token', async () => {
  for (const address of [email, 'absent@example.test']) {
    const response = await apply(address);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      code: 'SMTP_NOT_CONFIGURED',
    });
  }
  expect(connection.db.select().from(verification).all()).toEqual([]);
});

it('delivers through real TLS SMTP, fixes the callback, and returns identical unknown-email feedback', async () => {
  const fixture = await openSmtpFixture(certificates, { secure: true });
  fixtures.push(fixture);
  trustFixture();
  saveSmtp(fixture.port);
  const known = await apply(email.toUpperCase());
  expect(known.status).toBe(200);
  expect(await (await apply('absent@example.test')).json()).toEqual(
    await known.json(),
  );
  expect(fixture.received).toHaveLength(1);
  const sent = fixture.received[0];
  expect(sent.secure).toBe(true);
  expect(sent.recipients).toEqual([email]);
  // Quoted-printable folding is an SMTP representation, not part of the URL.
  const text = sent.raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const url = text.match(
    /http:\/\/localhost:3184\/api\/auth\/reset-password\/[^\s]+/,
  )![0];
  const link = new URL(url);
  expect(link.searchParams.get('callbackURL')).toBe('/reset-password');
  link.searchParams.set('callbackURL', '/arbitrary-page');
  const response = await GET(new Request(link));
  expect(response.status).toBe(302);
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('location')).toBe(
    `${origin}/reset-password?token=${link.pathname.split('/').at(-1)}`,
  );
  const record = connection.db.select().from(verification).get()!;
  expect(record.expiresAt.getTime() - record.createdAt.getTime()).toBeCloseTo(
    3600000,
    -2,
  );
});

it('rebuilds links from the current publicUrl and prohibits direct server delivery calls', async () => {
  saveSmtp();
  captureMail();
  await expect(
    auth.api.requestPasswordReset({ body: { email } }),
  ).rejects.toMatchObject({ body: { code: 'RESET_REQUEST_REQUIRED' } });
  await apply();
  connection.db
    .update(siteSettings)
    .set({ publicUrl: 'https://updated.example.test' })
    .run();
  const response = await POST(
    new Request(
      'https://updated.example.test/api/auth/request-password-reset',
      {
        method: 'POST',
        headers: {
          origin: 'https://updated.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email,
          redirectTo: '/arbitrary-page',
        }),
      },
    ),
  );
  expect(response.status).toBe(200);
  expect(new URL(deliveries[1].url).origin).toBe(
    'https://updated.example.test',
  );
  expect(new URL(deliveries[1].url).searchParams.get('callbackURL')).toBe(
    '/reset-password',
  );
});

it('waits for delivery, propagates real failures, and isolates concurrent requests', async () => {
  saveSmtp();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  vi.spyOn(mail, 'sendSmtpMail').mockImplementation(async () => {
    const current = ++calls;
    if (calls === 2) entered.resolve();
    await release.promise;
    if (current === 2)
      throw new mail.SmtpSendError({
        code: 'EAUTH',
        command: 'AUTH',
        responseCode: 535,
      });
    return {
      acceptance: 'smtp-accepted',
      finalReceipt: 'unverified',
      accepted: [email],
      rejected: [],
      messageId: 'isolated',
    };
  });
  let finished = false;
  const success = apply().then((result) => {
    finished = true;
    return result;
  });
  const failure = apply();
  await entered.promise;
  expect(finished).toBe(false);
  release.resolve();
  expect((await success).status).toBe(200);
  const failed = await failure;
  expect(failed.status).toBe(502);
  expect(await failed.json()).toMatchObject({
    code: 'RESET_EMAIL_DELIVERY_FAILED',
  });
  expect((await apply()).status).toBe(200);
});

it('preserves SMTP timeout status and unknown delivery semantics', async () => {
  saveSmtp();
  vi.spyOn(mail, 'sendSmtpMail').mockRejectedValue(
    new mail.SmtpSendError({
      code: 'ETIMEDOUT',
      command: 'DATA',
      message: 'Timeout',
    }),
  );
  const response = await apply();
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({
    code: 'RESET_EMAIL_DELIVERY_UNKNOWN',
  });
});

it('does not claim success after real SMTP DATA acceptance loses its response or log reset URLs', async () => {
  const fixture = await openSmtpFixture(
    certificates,
    { secure: true },
    { disconnectAfterData: 'close' },
  );
  fixtures.push(fixture);
  trustFixture();
  saveSmtp(fixture.port);
  const response = await apply();
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    code: 'RESET_EMAIL_DELIVERY_UNKNOWN',
  });
  expect(fixture.received).toHaveLength(1);
  const token = connection.db
    .select()
    .from(verification)
    .get()!
    .identifier.replace('reset-password:', '');
  expect(diagnostics.join('\n')).toContain('Password reset email failed');
  expect(diagnostics.join('\n')).not.toContain(token);
  expect(diagnostics.join('\n')).not.toContain('/api/auth/reset-password/');
});

it('changes a real credential once, revokes both old Cookies, and issues no new Cookie', async () => {
  saveSmtp();
  captureMail();
  const cookies = [cookie(await login()), cookie(await login())];
  await apply();
  const token = deliveries[0].token;
  const response = await reset(token);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: true });
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(connection.db.select().from(session).all()).toEqual([]);
  for (const value of cookies) expect(await readSession(value)).toBeNull();
  expect((await login()).status).toBe(401);
  expect((await login(nextPassword)).status).toBe(200);
  expect((await reset(token)).status).toBe(400);
});

it('invalidates every unused reset link when the authenticated owner changes their password', async () => {
  saveSmtp();
  captureMail();
  const active = cookie(await login());
  const other = cookie(await login());
  const currentSession = await readSession(active);
  await apply();
  await apply();
  const response = await changeAccountPassword(
    new Request(`${origin}/api/account/password`, {
      method: 'POST',
      headers: {
        origin,
        cookie: active,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: password,
        newPassword: nextPassword,
        confirmPassword: nextPassword,
      }),
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ code: 'ACCOUNT_PASSWORD_UPDATED' });
  expect(response.headers.getSetCookie()).toEqual([]);
  const changedCredential = credential();
  for (const delivery of deliveries) {
    const rejected = await reset(delivery.token, 'previous-link-password');
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ code: 'INVALID_TOKEN' });
    const callback = await GET(new Request(delivery.url));
    expect(callback.headers.get('location')).toBe(
      `${origin}/reset-password?error=INVALID_TOKEN`,
    );
  }
  expect(credential()).toBe(changedCredential);
  expect((await readSession(active)).session.id).toBe(
    currentSession.session.id,
  );
  expect(await readSession(other)).toBeNull();
  expect((await login()).status).toBe(401);
  expect((await login(nextPassword)).status).toBe(200);
  expect((await login('previous-link-password')).status).toBe(401);
});

it('validates password length before consuming and preserves password whitespace', async () => {
  saveSmtp();
  captureMail();
  await apply();
  const token = deliveries[0].token;
  for (const value of ['short', 'x'.repeat(129)]) {
    expect((await reset(token, value)).status).toBe(400);
    expect(connection.db.select().from(verification).all()).toHaveLength(1);
  }
  const value = '  abcd  ';
  expect((await reset(token, value)).status).toBe(200);
  expect((await login(value)).status).toBe(200);
  expect((await login(value.trim())).status).toBe(401);
});

it('advances the clock beyond one hour, rejects callbacks and reset, and permits a fresh application', async () => {
  saveSmtp();
  captureMail();
  const active = cookie(await login());
  const previous = credential();
  await apply();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 3600001);
  const response = await GET(new Request(deliveries[0].url));
  expect(response.headers.get('location')).toBe(
    `${origin}/reset-password?error=INVALID_TOKEN`,
  );
  expect((await reset(deliveries[0].token)).status).toBe(400);
  expect(credential()).toBe(previous);
  expect(await readSession(active)).not.toBeNull();
  vi.useRealTimers();
  await apply();
  expect((await reset(deliveries[1].token)).status).toBe(200);
});

it('atomically allows exactly one consumption after two production processes read the same disk token', async () => {
  saveSmtp();
  captureMail();
  await apply();
  const cookies = [cookie(await login()), cookie(await login())];
  const candidates = ['first-race-password', 'second-race-password'];
  const children = await Promise.all(
    candidates.map((password) =>
      launchPasswordResetProcess({
        database: join(directory, 'data', 'ariso.db'),
        origin,
        secret: runtime.config.betterAuthSecret,
        encryptionKey: runtime.config.encryptionKey.toString('hex'),
        token: deliveries[0].token,
        password,
      }),
    ),
  );
  try {
    expect(children[0].child.pid).not.toBe(children[1].child.pid);
    await Promise.all(children.map((child) => child.consuming));
    expect(connection.db.select().from(verification).all()).toHaveLength(1);
    for (const child of children) child.resume();
    const results = await Promise.all(children.map((child) => child.result));
    expect(results.map((response) => response.status).sort()).toEqual([
      200, 400,
    ]);
    const winner = results.findIndex((response) => response.status === 200);
    expect(results[winner].body).toEqual({ status: true });
    expect(results[1 - winner].body).toMatchObject({ code: 'INVALID_TOKEN' });
    for (const result of results) expect(result.cookies).toEqual([]);
    expect((await login(candidates[winner])).status).toBe(200);
    expect((await login(candidates[1 - winner])).status).toBe(401);
    for (const value of cookies) expect(await readSession(value)).toBeNull();
  } finally {
    await Promise.all(children.map((child) => child.stop()));
  }
}, 20000);

it.each(['consume', 'hash', 'password-write', 'session-revoke'] as const)(
  'preserves actual partial state after %s failure and supports retry or fresh-link recovery',
  async (fault) => {
    saveSmtp();
    captureMail();
    const cookies = [cookie(await login()), cookie(await login())];
    const previous = credential();
    await apply();
    const context = await auth.$context;
    const hash = context.password.hash;
    const triggers = {
      consume:
        "CREATE TRIGGER reject_reset BEFORE DELETE ON verification BEGIN SELECT RAISE(ABORT, 'injected reset consume failure'); END",
      'password-write':
        "CREATE TRIGGER reject_reset BEFORE UPDATE OF password ON account BEGIN SELECT RAISE(ABORT, 'injected reset write failure'); END",
      'session-revoke':
        "CREATE TRIGGER reject_reset BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'injected reset revoke failure'); END",
    };
    if (fault === 'hash')
      context.password.hash = async () => {
        throw new Error('injected reset hash failure');
      };
    else connection.db.$client.exec(triggers[fault]);
    try {
      const failed = await reset(deliveries[0].token);
      expect(failed.status).toBe(500);
      expect(failed.headers.getSetCookie()).toEqual([]);
      expect(await failed.text()).not.toContain(deliveries[0].token);
      expect(diagnostics.join('\n')).toContain('injected reset');
      for (const secret of [
        deliveries[0].token,
        deliveries[0].url,
        password,
        nextPassword,
      ])
        expect(diagnostics.join('\n')).not.toContain(secret);
      expect(connection.db.select().from(verification).all()).toHaveLength(
        fault === 'consume' || fault === 'hash' ? 1 : 0,
      );
      expect(credential()).toBe(previous);
      expect(connection.db.select().from(session).all()).toHaveLength(
        fault === 'password-write' ? 0 : 2,
      );
      for (const value of cookies) {
        const current = await readSession(value);
        if (fault === 'password-write') expect(current).toBeNull();
        else expect(current).not.toBeNull();
      }
    } finally {
      context.password.hash = hash;
      if (fault !== 'hash')
        connection.db.$client.exec('DROP TRIGGER reject_reset');
    }
    expect((await login()).status).toBe(200);
    expect((await login(nextPassword)).status).toBe(401);
    if (fault === 'consume' || fault === 'hash') {
      const retried = await reset(deliveries[0].token);
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ status: true });
      expect(retried.headers.getSetCookie()).toEqual([]);
      expect((await login(nextPassword)).status).toBe(200);
    }
    const replay = await reset(deliveries[0].token);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ code: 'INVALID_TOKEN' });
    await apply();
    expect(
      (await reset(deliveries[1].token, 'fresh-recovery-password')).status,
    ).toBe(200);
    for (const value of cookies) expect(await readSession(value)).toBeNull();
    expect((await login('fresh-recovery-password')).status).toBe(200);
  },
);

it('CLI invalidates an email reset still hashing without losing its new password or session', async () => {
  saveSmtp();
  captureMail();
  await apply();
  await apply();
  const context = await auth.$context;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hash = context.password.hash;
  context.password.hash = async (value) => {
    entered.resolve();
    await release.promise;
    return hashPassword(value);
  };
  const pending = reset(deliveries[0].token);
  let result: Response;
  try {
    await entered.promise;
    expect(connection.db.select().from(verification).all()).toHaveLength(2);
    await resetCliPassword(
      connection.db,
      'cli-while-email-in-flight',
      'cli-while-email-in-flight',
    );
    expect(connection.db.select().from(verification).all()).toEqual([]);
    const afterCli = cookie(await login('cli-while-email-in-flight'));
    expect(await readSession(afterCli)).not.toBeNull();
    release.resolve();
    result = await pending;
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ code: 'INVALID_TOKEN' });
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(await readSession(afterCli)).not.toBeNull();
    expect((await login(nextPassword)).status).toBe(401);
    expect((await login('cli-while-email-in-flight')).status).toBe(200);
  } finally {
    release.resolve();
    await pending;
    context.password.hash = hash;
  }
});

it('records the real CLI boundary: a consumed email reset can write after CLI and revoke its later session', async () => {
  saveSmtp();
  captureMail();
  await apply();
  await apply();
  const context = await auth.$context;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const consume = context.internalAdapter.consumeVerificationValue;
  context.internalAdapter.consumeVerificationValue = async (...args) => {
    const consumed = await consume(...args);
    entered.resolve();
    await release.promise;
    return consumed;
  };
  const pending = reset(deliveries[0].token);
  try {
    await entered.promise;
    expect(connection.db.select().from(verification).all()).toHaveLength(1);
    await resetCliPassword(
      connection.db,
      'cli-after-email-consumed',
      'cli-after-email-consumed',
    );
    const afterCli = cookie(await login('cli-after-email-consumed'));
    expect(await readSession(afterCli)).not.toBeNull();
    release.resolve();
    const result = await pending;
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ status: true });
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(await readSession(afterCli)).toBeNull();
    expect((await login(nextPassword)).status).toBe(200);
    expect((await login('cli-after-email-consumed')).status).toBe(401);
  } finally {
    release.resolve();
    await pending;
    context.internalAdapter.consumeVerificationValue = consume;
  }
});

it('rejects foreign origins and unexposed auth methods without generating tokens', async () => {
  saveSmtp();
  captureMail();
  expect(
    (
      await apply(email, {
        origin: 'https://foreign.example.test',
        cookie: 'browser=present',
      })
    ).status,
  ).toBe(403);
  expect(
    (await GET(new Request(`${origin}/api/auth/request-password-reset`)))
      .status,
  ).toBe(404);
  expect(
    (await post('sign-up/email', { email, password, name: 'Unauthorized' }))
      .status,
  ).toBe(404);
  expect(deliveries).toEqual([]);
  expect(connection.db.select().from(smtpSettings).all()).toHaveLength(1);
});
it('backup pauses actual password reset without consuming its real token, while login and reset-email requests remain available', async () => {
  saveSmtp();
  captureMail();
  expect((await apply()).status).toBe(200);
  const token = deliveries[0].token;
  const before = credential();
  runtime.contentMutations.closeAdmission();
  const rejected = await reset(token);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    code: 'SITE_BACKUP_IN_PROGRESS',
  });
  expect(credential()).toBe(before);
  expect(
    connection.db
      .select()
      .from(verification)
      .all()
      .some((row) => row.identifier === `reset-password:${token}`),
  ).toBe(true);
  const loggedIn = await login();
  expect(loggedIn.status).toBe(200);
  expect(await readSession(cookie(loggedIn))).not.toBeNull();
  expect((await apply()).status).toBe(200);
  runtime.contentMutations.openAdmission();
  expect((await reset(token)).status).toBe(200);
  expect((await login(nextPassword)).status).toBe(200);
  expect((await reset(token)).status).toBe(400);
});
it('backup preparation drains a password reset already hashing before snapshot admission closes', async () => {
  saveSmtp();
  captureMail();
  await apply();
  const token = deliveries[0].token;
  const context = await auth.$context;
  const originalHash = context.password.hash;
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(context.password, 'hash').mockImplementation(async (value) => {
    reached.resolve();
    await resume.promise;
    return originalHash(value);
  });
  const pending = reset(token);
  await reached.promise;
  runtime.contentMutations.closeAdmission();
  expect(runtime.contentMutations.activeCount).toBe(1);
  let drained = false;
  const idle = runtime.contentMutations.waitForIdle().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  resume.resolve();
  expect((await pending).status).toBe(200);
  await idle;
  expect(drained).toBe(true);
  expect(runtime.contentMutations.activeCount).toBe(0);
});

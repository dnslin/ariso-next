import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertPortClosed,
  containerEnvironment,
  loginAfterRateLimit,
  parseRecords,
} from '../../../scripts/verify-container.mjs';

vi.mock('node:timers/promises', async (importOriginal) => {
  const timers = await importOriginal<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

afterEach(() => vi.mocked(delay).mockReset());

describe('container login client', () => {
  it('returns an unthrottled login response without retrying', async () => {
    const response = new Response(null, { status: 200 });
    const login = vi.fn().mockResolvedValue(response);
    expect(await loginAfterRateLimit(login)).toBe(response);
    expect(login).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it.each([401, 429])(
    'waits once, then preserves the exact %s response',
    async (status) => {
      let resume!: () => void;
      vi.mocked(delay).mockReturnValueOnce(
        new Promise<void>((resolve) => (resume = resolve)),
      );
      const throttled = new Response(null, {
        status: 429,
        headers: { 'x-retry-after': '2' },
      });
      const response = new Response(null, { status });
      const login = vi
        .fn()
        .mockResolvedValueOnce(throttled)
        .mockResolvedValue(response);
      const pending = loginAfterRateLimit(login);
      await Promise.resolve();
      expect(delay).toHaveBeenCalledWith(2000, undefined, {
        signal: undefined,
      });
      expect(login).toHaveBeenCalledTimes(1);
      resume();
      expect(await pending).toBe(response);
      expect(login).toHaveBeenCalledTimes(2);
    },
  );

  it('fails instead of retrying a 429 without a valid window', async () => {
    const login = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429 }));
    await expect(loginAfterRateLimit(login)).rejects.toThrow('x-retry-after');
    expect(login).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });
});

describe('container verification assertions', () => {
  const record = {
    time: '2026-09-16T12:00:00Z',
    level: 'info',
    module: 'runtime.prestart',
    msg: 'prestart completed',
    phase: 'prestart',
  };
  it('接受逐行 JSON 并保留可诊断字段', () => {
    expect(parseRecords(`${JSON.stringify(record)}\n`)).toEqual([record]);
  });
  it.each([
    '',
    'Next.js started',
    JSON.stringify({ ...record, time: 'today' }),
    JSON.stringify({ ...record, msg: undefined }),
    JSON.stringify({ ...record, level: 'unknown' }),
    JSON.stringify({ ...record, module: '' }),
  ])('拒绝空日志、普通文本或缺失必要字段: %s', (logs) => {
    expect(() => parseRecords(logs)).toThrow();
  });
  it('显式隔离父进程配置，保留Docker连接环境', () => {
    const parent = {
      PATH: '/bin',
      DOCKER_HOST: 'unix:///test.sock',
      BETTER_AUTH_SECRET: 'real',
      ARISO_ENCRYPTION_KEY: 'real',
      LOG_LEVEL: 'fatal',
    };
    expect(containerEnvironment(parent)).toEqual({
      PATH: '/bin',
      DOCKER_HOST: 'unix:///test.sock',
    });
    expect(parent.BETTER_AUTH_SECRET).toBe('real');
  });
  it('即使没有HTTP响应也拒绝已监听TCP端口，关闭后通过', async () => {
    const server = createServer((socket) => socket.on('error', () => {}));
    await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('TCP address missing');
    try {
      await expect(assertPortClosed(address.port)).rejects.toThrow(
        'TCP listener',
      );
    } finally {
      await new Promise<void>((accept, reject) =>
        server.close((error) => (error ? reject(error) : accept())),
      );
    }
    await expect(assertPortClosed(address.port)).resolves.toBeUndefined();
  });
});

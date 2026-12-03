import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex, PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { sendMediaResponse } from '../../../src/server/http/node-response.ts';
import { responseStream } from '../../../src/server/delivery/stream.ts';

const bytes = readFileSync(
  new URL('../../fixtures/runtime/images/sample.png', import.meta.url),
);

function connection(method = 'GET', url = '/i/image-id') {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  const socketErrors: Error[] = [];
  socket.on('error', (error) => socketErrors.push(error));
  const incoming = new IncomingMessage(socket as Socket);
  incoming.httpVersion = '1.1';
  incoming.httpVersionMajor = 1;
  incoming.httpVersionMinor = 1;
  incoming.method = method;
  incoming.url = url;
  incoming.headers = {};
  const outgoing = new ServerResponse(incoming);
  outgoing.assignSocket(socket as Socket);
  return {
    incoming,
    outgoing,
    socket,
    socketErrors,
    wire() {
      const raw = Buffer.concat(chunks);
      const boundary = raw.indexOf('\r\n\r\n');
      return {
        headers: raw.subarray(0, boundary).toString(),
        body: raw.subarray(boundary + 4),
      };
    },
  };
}

it('writes exact image bytes with their trusted length and no HTTP chunk framing', async () => {
  const client = connection();
  client.incoming.headers['content-length'] = '999999';
  let signal: AbortSignal | undefined;
  try {
    await sendMediaResponse(client.incoming, client.outgoing, (request) => {
      signal = request.signal;
      client.incoming.emit('close');
      return new Response(bytes, {
        headers: {
          'Content-Length': String(bytes.length),
          'Content-Type': 'image/png',
          'Cache-Control': 'private, no-store, no-transform',
        },
      });
    });
    const { headers, body } = client.wire();
    expect(headers).toMatch(/^HTTP\/1.1 200 /);
    expect(headers).toContain(`content-length: ${bytes.length}\r\n`);
    expect(headers).not.toMatch(/transfer-encoding/i);
    expect(body).toEqual(bytes);
    expect(signal!.aborted).toBe(false);
  } finally {
    client.socket.destroy();
  }
});

it('preserves HEAD representation length without writing a body or losing separate cookies', async () => {
  const client = connection('HEAD');
  const cancelled = vi.fn();
  const finished = once(client.outgoing, 'finish');
  try {
    await sendMediaResponse(client.incoming, client.outgoing, () => {
      const response = new Response(new ReadableStream({ cancel: cancelled }), {
        headers: { 'Content-Length': String(bytes.length) },
      });
      response.headers.append('Set-Cookie', 'first=1; Path=/');
      response.headers.append('Set-Cookie', 'second=2; Path=/');
      return response;
    });
    await finished;
    const { headers, body } = client.wire();
    expect(headers).toContain(`content-length: ${bytes.length}\r\n`);
    expect(headers).toContain('set-cookie: first=1; Path=/\r\n');
    expect(headers).toContain('set-cookie: second=2; Path=/\r\n');
    expect(headers).not.toMatch(/transfer-encoding/i);
    expect(body.length).toBe(0);
    expect(cancelled).toHaveBeenCalledOnce();
  } finally {
    client.socket.destroy();
  }
});

it('cancels the actual source before its first byte when the response connection closes', async () => {
  const client = connection();
  const source = new PassThrough();
  const started = vi.fn();
  const errors = vi.fn();
  try {
    const writing = sendMediaResponse(
      client.incoming,
      client.outgoing,
      (request) =>
        new Response(responseStream(source, request.signal, started, errors)),
    );
    await setImmediate();
    client.outgoing.destroy();
    await writing;
    expect(source.destroyed).toBe(true);
    expect(started).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    source.destroy();
    client.socket.destroy();
  }
});

it('retains a disk stream error instead of treating the resulting connection close as cancellation', async () => {
  const client = connection();
  const failure = Object.assign(new Error('disk read failed'), { code: 'EIO' });
  const source = new Readable({
    read() {
      this.destroy(failure);
    },
  });
  try {
    await expect(
      sendMediaResponse(
        client.incoming,
        client.outgoing,
        (request) =>
          new Response(
            responseStream(source, request.signal, vi.fn(), vi.fn()),
          ),
      ),
    ).rejects.toBe(failure);
    expect(client.outgoing.destroyed).toBe(true);
    expect(client.socketErrors).toContain(failure);
  } finally {
    source.destroy();
    client.socket.destroy();
  }
});

it('rejects a malformed original URL without invoking business logic or returning a bare 500', async () => {
  const client = connection('GET', 'http://[');
  const handle = vi.fn();
  const finished = once(client.outgoing, 'finish');
  try {
    await sendMediaResponse(client.incoming, client.outgoing, handle);
    await finished;
    expect(client.wire().headers).toMatch(/^HTTP\/1.1 400 /);
    expect(client.wire().headers).toContain('Cache-Control: no-store');
    expect(handle).not.toHaveBeenCalled();
  } finally {
    client.socket.destroy();
  }
});

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

/** Only application-created media responses enter this writer, never fetch responses. */
export async function sendMediaResponse(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handle: (request: Request) => Response | Promise<Response>,
) {
  const controller = new AbortController();
  const abort = () => {
    if (!outgoing.writableFinished)
      controller.abort(
        new DOMException('The client disconnected', 'AbortError'),
      );
  };
  outgoing.once('close', abort);
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else if (value !== undefined) headers.set(name, value);
    }
    let request: Request;
    try {
      request = new Request(new URL(incoming.url ?? '/', 'http://localhost'), {
        method: incoming.method,
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      outgoing.writeHead(400, { 'Cache-Control': 'no-store' });
      outgoing.end();
      return;
    }
    if (incoming.aborted || outgoing.destroyed) abort();
    const response = await handle(request);
    if (outgoing.destroyed) {
      await response.body?.cancel();
      return;
    }
    outgoing.statusCode = response.status;
    if (response.statusText) outgoing.statusMessage = response.statusText;
    response.headers.forEach((value, name) => {
      if (name !== 'set-cookie') outgoing.setHeader(name, value);
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader('set-cookie', cookies);
    if (incoming.method === 'HEAD' || !response.body) {
      await response.body?.cancel();
      outgoing.end();
      return;
    }
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      outgoing,
    );
  } catch (error) {
    const failure = error as { name?: string; code?: string };
    if (
      controller.signal.aborted &&
      (failure.name === 'AbortError' ||
        failure.code === 'ERR_STREAM_PREMATURE_CLOSE')
    )
      return;
    throw error;
  } finally {
    outgoing.off('close', abort);
  }
}

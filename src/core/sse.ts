import { BotSdkError } from './errors.js';
import type { BotEvent, BotEventConnection, BotEventListener } from './types.js';

/** Streaming begins after headers; history can be reconciled before consuming buffered events. */
export function eventConnection(body: ReadableStream<Uint8Array>, abort: () => void): BotEventConnection {
  const reader = body.getReader();
  let consumed = false;
  let closed = false;
  return {
    async consume(onEvent) {
      if (consumed) throw new BotSdkError('A stream can be consumed only once', { operation: 'stream' });
      consumed = true;
      for await (const { data, name, id } of readSseFrames(reader)) {
        if (closed) break;
        dispatchBotEvent(data, name, id, onEvent);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      abort();
      try { await reader.cancel(); } catch { /* The connection can already be aborted. */ }
    },
  };
}

export async function* readSseFrames(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const decoder = new TextDecoder();
  let buffer = '';
  // Abort the acquired body as well as the original fetch. A long-lived response
  // can otherwise remain blocked on read() after the caller aborts its signal.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) return;
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const frame = parseFrame(block);
        if (frame) yield frame;
      }
      if (done) break;
    }
    // A truncated frame is not an event.
  } finally {
    signal?.removeEventListener('abort', cancel);
    try { await reader.cancel(); } catch { /* The connection can already be aborted. */ }
  }
}

function parseFrame(block: string) {
  let name = '', id: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const split = line.indexOf(':');
    const field = split < 0 ? line : line.slice(0, split);
    const value = split < 0 ? '' : line.slice(split + 1).replace(/^ /, '');
    if (field === 'event') name = value;
    if (field === 'id' && !value.includes('\0')) id = value;
    if (field === 'data') data.push(value);
  }
  if (data.length) return { data: data.join('\n'), name, id };
}

function dispatchBotEvent(data: string, name: string, id: string | undefined, onEvent: BotEventListener): void {
  if (data === '[DONE]') return;
  let payload: unknown;
  try { payload = JSON.parse(data); }
  catch (cause) { throw new BotSdkError('Invalid Bot event JSON', { operation: 'stream', cause }); }
  if (!payload || typeof payload !== 'object') return;
  const event = payload as BotEvent;
  if (name === 'error' || event.type === 'error') {
    const error = event.error as { type?: string; message?: string } | undefined;
    const code = error?.type;
    throw new BotSdkError(error?.message || 'The Bot event stream returned an error', {
      operation: 'stream', code,
      retryable: !code || ['api_error', 'overloaded_error'].includes(code),
    });
  }
  if (typeof event.type === 'string') onEvent(event, id);
}

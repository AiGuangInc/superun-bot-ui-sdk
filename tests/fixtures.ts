import { vi } from 'vitest';
import type { BotEvent, BotEventConnection, BotEventListener, BotTransport } from '../src/core/index.js';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function liveStream() {
  const completion = deferred<void>();
  let sink: BotEventListener | undefined;
  const connection: BotEventConnection = {
    consume: vi.fn(async listener => { sink = listener; await completion.promise; }),
    close: vi.fn(() => { completion.resolve(); }),
  };
  return {
    connection,
    emit: (event: BotEvent, id?: string) => sink?.(event, id),
    end: () => completion.resolve(),
    fail: (error: unknown) => completion.reject(error),
  };
}

export function stubTransport(overrides: Partial<BotTransport> = {}): BotTransport {
  return {
    prepare: vi.fn(async () => ({})),
    listConversations: vi.fn(async () => ({ data: [{ id: 'conversation-a', status: 'idle' }], next_page: null })),
    createConversation: vi.fn(async () => ({ id: 'new-conversation', status: 'idle' })),
    getConversation: vi.fn(async (_bot, id) => ({ id, status: 'idle' })),
    listEvents: vi.fn(async () => ({ data: [], next_page: null })),
    listBotEvents: vi.fn(async () => ({ data: [], next_page: null })),
    openBotStream: vi.fn(async (_bot, id) => {
      const { connection } = liveStream();
      return {
        consume(listener: BotEventListener) {
          listener({ type: 'bot.session_status', status: 'idle', conversation: { id } });
          return connection.consume(listener);
        },
        close: connection.close,
      };
    }),
    sendMessage: vi.fn(async () => ({ data: [] })),
    interrupt: vi.fn(async () => ({ data: [] })),
    openEventStream: vi.fn(async () => liveStream().connection),
    ...overrides,
  };
}

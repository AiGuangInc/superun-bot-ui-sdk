import { describe, expect, it, vi } from 'vitest';
import {
  createBotClient, createIndexedDbBotCache, createMemoryBotCache,
} from '../src/core/index.js';
import type { BotEvent } from '../src/core/index.js';
import { liveStream, stubTransport } from './fixtures.js';

function userEvent(seq: number, text: string, extra?: Partial<BotEvent>): BotEvent {
  return {
    id: `be_${seq}`,
    type: 'user.message',
    message_id: `msg_u_${seq}`,
    content: [{ type: 'text', text }],
    ...extra,
  };
}

function botEvent(seq: number, text: string, extra?: Partial<BotEvent>): BotEvent {
  return {
    id: `be_${seq}`,
    type: 'bot.message',
    message_id: `msg_b_${seq}`,
    content: [{ type: 'text', text }],
    ...extra,
  };
}

describe('BotEventCache implementations', () => {
  it('stores contiguous events, extracts user-only anchors, and evicts oldest feeds by maxFeeds', async () => {
    const cache = createMemoryBotCache({ maxFeeds: 2 });
    await cache.appendEvents('feed-1', [
      userEvent(3, '  First\n  prompt   line '),
      botEvent(4, 'Assistant answer'),
      { id: 'be_5', type: 'user.message', message_id: 'msg_file', content: [{ type: 'document', title: 'report.pdf' }] },
    ], { newestCursor: 'be_5', olderPage: 'p1', reachedBeginning: false });

    await cache.prependEvents('feed-1', [
      userEvent(1, 'Earliest turn'),
      botEvent(2, 'Earliest reply'),
    ], { olderPage: null, reachedBeginning: true });

    const hydrated = await cache.hydrate('feed-1', { tailLimit: 2 });
    expect(hydrated?.meta).toMatchObject({
      newestCursor: 'be_5',
      olderPage: null,
      reachedBeginning: true,
    });
    expect(hydrated?.tail.events.map(e => e.id)).toEqual(['be_4', 'be_5']);
    expect(hydrated?.anchors).toEqual([
      { id: 'msg_u_1', preview: 'Earliest turn' },
      { id: 'msg_u_3', preview: 'First prompt line' },
      { id: 'msg_file', preview: '', attachmentName: 'report.pdf', hasAttachment: true },
    ]);

    const around = await cache.readSlice('feed-1', { aroundMessageId: 'msg_u_3', beforeCount: 1, afterCount: 1 });
    expect(around?.slice?.events.map(e => e.id)).toEqual(['be_2', 'be_3', 'be_4']);

    await cache.appendEvents('feed-2', [userEvent(10, 'Feed two')]);
    await new Promise(resolve => setTimeout(resolve, 2));
    await cache.hydrate('feed-1');
    await new Promise(resolve => setTimeout(resolve, 2));
    await cache.appendEvents('feed-3', [userEvent(20, 'Feed three')]);

    expect(await cache.hydrate('feed-2')).toBeNull();
    expect(await cache.hydrate('feed-1')).not.toBeNull();
    expect(await cache.hydrate('feed-3')).not.toBeNull();
  });

  it('degrades gracefully to in-memory cache when IndexedDB is unavailable or blocked', async () => {
    const failingFactory = {
      open() {
        throw new DOMException('Blocked in private mode', 'SecurityError');
      },
    } as unknown as IDBFactory;

    const cache = createIndexedDbBotCache({ namespace: 'user-a', indexedDB: failingFactory });
    await cache.appendEvents('conv-1', [userEvent(1, 'Hello under fallback'), botEvent(2, 'World')], {
      newestCursor: 'be_2',
      reachedBeginning: true,
    });
    const hydrated = await cache.hydrate('conv-1');
    expect(hydrated?.anchors).toEqual([{ id: 'msg_u_1', preview: 'Hello under fallback' }]);
    expect(hydrated?.tail.events).toHaveLength(2);
    cache.close?.();
  });

  it('persists across IndexedDB transactions, isolates namespaces, and evicts per-namespace overflow', async () => {
    const { factory, installKeyRange } = createStubIdb();
    const restoreRange = installKeyRange();
    try {
      const userA = createIndexedDbBotCache({ namespace: 'acct-a', maxFeeds: 2, indexedDB: factory });
      const userB = createIndexedDbBotCache({ namespace: 'acct-b', maxFeeds: 2, indexedDB: factory });

      await userA.appendEvents('conv-1', [userEvent(3, 'Turn A2'), botEvent(4, 'Reply A2')], {
        newestCursor: 'be_4',
        olderPage: 'p1',
      });
      await userA.prependEvents('conv-1', [userEvent(1, 'Turn A1'), botEvent(2, 'Reply A1')], {
        olderPage: null,
        reachedBeginning: true,
      });
      await userB.appendEvents('conv-1', [userEvent(1, 'Private to B')], {
        newestCursor: 'be_1',
        reachedBeginning: true,
      });

      const hydratedA = await userA.hydrate('conv-1', { tailLimit: 2 });
      expect(hydratedA?.anchors.map(a => a.preview)).toEqual(['Turn A1', 'Turn A2']);
      expect(hydratedA?.tail.events.map(e => e.id)).toEqual(['be_3', 'be_4']);

      const aroundA = await userA.readSlice('conv-1', { aroundMessageId: 'msg_u_1', beforeCount: 1, afterCount: 1 });
      expect(aroundA?.slice?.events.map(e => e.id)).toEqual(['be_1', 'be_2']);

      // Namespace isolation: B still sees only B's data for the same feedKey
      const hydratedB = await userB.hydrate('conv-1');
      expect(hydratedB?.anchors.map(a => a.preview)).toEqual(['Private to B']);

      // Per-namespace LRU eviction on userA does not touch userB
      await new Promise(r => setTimeout(r, 2));
      await userA.appendEvents('conv-2', [userEvent(10, 'Conv 2')]);
      await new Promise(r => setTimeout(r, 2));
      await userA.appendEvents('conv-3', [userEvent(20, 'Conv 3')]);
      expect(await userA.hydrate('conv-1')).toBeNull();
      expect(await userA.hydrate('conv-2')).not.toBeNull();
      expect(await userB.hydrate('conv-1')).not.toBeNull();

      await userA.clear?.();
      expect(await userA.hydrate('conv-2')).toBeNull();
      expect(await userB.hydrate('conv-1')).not.toBeNull();

      userA.close?.();
      userB.close?.();
    } finally {
      restoreRange();
    }
  });
});

function compareKeys(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const diff = compareKeys(a[i], b[i]);
      if (diff !== 0) return diff;
    }
    return a.length - b.length;
  }
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  const sa = String(a), sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

function extractKey(value: Record<string, unknown>, keyPath: string | string[]): unknown {
  return Array.isArray(keyPath) ? keyPath.map(k => value[k]) : value[keyPath];
}

function createStubIdb() {
  const prevRange = (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange;
  class StubRange {
    constructor(readonly lower: unknown, readonly upper: unknown) {}
    includes(key: unknown) {
      return compareKeys(key, this.lower) >= 0 && compareKeys(key, this.upper) <= 0;
    }
    static bound(lower: unknown, upper: unknown) { return new StubRange(lower, upper); }
  }
  const matches = (query: unknown, key: unknown) =>
    query instanceof StubRange ? query.includes(key) : compareKeys(key, query) === 0;

  interface StoreDef {
    keyPath: string | string[];
    rows: Map<string, { key: unknown; value: Record<string, unknown> }>;
    indexes: Map<string, string | string[]>;
  }
  const dbs = new Map<string, Map<string, StoreDef>>();

  const makeReq = <T>(compute: () => T): IDBRequest<T> => {
    const req = { result: undefined as unknown as T, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    queueMicrotask(() => {
      req.result = compute();
      req.onsuccess?.();
    });
    return req as unknown as IDBRequest<T>;
  };

  const factory = {
    open(name: string) {
      let stores = dbs.get(name);
      const isNew = !stores;
      if (!stores) {
        stores = new Map();
        dbs.set(name, stores);
      }
      const storeMap = stores;
      const db = {
        objectStoreNames: { contains: (s: string) => storeMap.has(s) },
        createObjectStore(storeName: string, opts: { keyPath: string | string[] }) {
          const def: StoreDef = { keyPath: opts.keyPath, rows: new Map(), indexes: new Map() };
          storeMap.set(storeName, def);
          return {
            createIndex(idxName: string, keyPath: string | string[]) {
              def.indexes.set(idxName, keyPath);
            },
          };
        },
        transaction() {
          const tx = {
            error: null,
            oncomplete: null as (() => void) | null,
            onabort: null as (() => void) | null,
            onerror: null as (() => void) | null,
            objectStore(storeName: string) {
              const def = storeMap.get(storeName)!;
              const sortedEntries = () => [...def.rows.values()].sort((a, b) => compareKeys(a.key, b.key));
              return {
                get: (query: unknown) => makeReq(() => sortedEntries().find(e => matches(query, e.key))?.value),
                getAll: (query?: unknown) => makeReq(() =>
                  sortedEntries().filter(e => query === undefined || matches(query, e.key)).map(e => e.value)),
                put: (val: Record<string, unknown>) => makeReq(() => {
                  const key = extractKey(val, def.keyPath);
                  def.rows.set(JSON.stringify(key), { key, value: structuredClone(val) });
                  return key;
                }),
                delete: (query: unknown) => makeReq(() => {
                  for (const [id, entry] of def.rows) {
                    if (matches(query, entry.key)) def.rows.delete(id);
                  }
                }),
                index(idxName: string) {
                  const idxPath = def.indexes.get(idxName)!;
                  const indexed = () => sortedEntries()
                    .filter(e => (Array.isArray(idxPath) ? idxPath.every(k => e.value[k] !== undefined) : e.value[idxPath] !== undefined))
                    .map(e => ({ idxKey: extractKey(e.value, idxPath), value: e.value }))
                    .sort((a, b) => compareKeys(a.idxKey, b.idxKey));
                  return {
                    get: (query: unknown) => makeReq(() => indexed().find(e => matches(query, e.idxKey))?.value),
                    getAll: (query?: unknown) => makeReq(() =>
                      indexed().filter(e => query === undefined || matches(query, e.idxKey)).map(e => e.value)),
                  };
                },
              };
            },
          };
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        },
        close() {},
        onversionchange: null,
      };
      const openReq = {
        result: db,
        error: null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (isNew) openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });
      return openReq;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    installKeyRange() {
      (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange = StubRange;
      return () => { (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange = prevRange; };
    },
  };
}

describe('Client cache sync, backfill, gap reset, and jump window', () => {
  it('keeps cache and anchors disabled by default when no cache is configured', async () => {
    const live = liveStream();
    const transport = stubTransport({
      openBotStream: vi.fn(async () => live.connection),
      listBotEvents: vi.fn(async () => ({
        data: [botEvent(2, 'Reply'), userEvent(1, 'Question')],
        next_page: 'older-1',
      })),
    });
    const client = createBotClient({ transport });
    const session = client.botConversation('bot-a', 'conv-default');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().history).toBe('ready'));
    expect(session.getSnapshot().anchors).toEqual([]);
    expect(session.getSnapshot().hasNewerHistory).toBe(false);
    expect(transport.listBotEvents).toHaveBeenCalledTimes(1);
    release();
    client.dispose();
  });

  it('hydrates from cache on warm start, catches up with after cursor, and backfills older pages silently', async () => {
    const cache = createMemoryBotCache();

    // Cold open: page 0 has events 5..6, older pages p1 (3..4) and p2 (1..2).
    const firstStream = liveStream();
    const coldList = vi.fn(async (_bot, _conv, opts) => {
      if (opts?.page === 'p1') return { data: [botEvent(4, 'R2'), userEvent(3, 'Turn 2')], next_page: 'p2' };
      if (opts?.page === 'p2') return { data: [botEvent(2, 'R1'), userEvent(1, 'Turn 1')], next_page: null };
      return { data: [botEvent(6, 'R3'), userEvent(5, 'Turn 3')], next_page: 'p1' };
    });
    const firstClient = createBotClient({
      transport: stubTransport({ openBotStream: async () => firstStream.connection, listBotEvents: coldList }),
      cache,
      cacheOptions: { maxBackfillPages: 5, backfillDelayMs: 5 },
    });
    const firstSession = firstClient.botConversation('bot-a', 'conv-1');
    const releaseFirst = firstSession.connect();

    await vi.waitFor(() => expect(firstSession.getSnapshot().anchors.map(a => a.preview)).toEqual([
      'Turn 1', 'Turn 2', 'Turn 3',
    ]));
    // Backfill only populates cache + anchors without bloating mounted messages!
    expect(firstSession.getSnapshot().messages.map(m => m.id)).toEqual(['msg_u_5', 'msg_b_6']);
    expect(firstSession.getSnapshot().hasOlderHistory).toBe(true);

    // Scrolling up serves older history directly from local cache with zero extra network calls!
    const callsBeforeScroll = coldList.mock.calls.length;
    await firstSession.loadOlderHistory();
    expect(coldList.mock.calls.length).toBe(callsBeforeScroll);
    expect(firstSession.getSnapshot().messages.map(m => m.id)).toEqual([
      'msg_u_1', 'msg_b_2', 'msg_u_3', 'msg_b_4', 'msg_u_5', 'msg_b_6',
    ]);
    expect(firstSession.getSnapshot().hasOlderHistory).toBe(false);
    releaseFirst();
    firstClient.dispose();

    // Warm reopen on a new client sharing the same cache: hydrates immediately and uses order=asc&after=be_6!
    const secondStream = liveStream();
    const warmList = vi.fn(async (_bot, _conv, opts) => {
      expect(opts).toMatchObject({ order: 'asc', after: 'be_6' });
      return { data: [userEvent(7, 'Turn 4'), botEvent(8, 'R4')] };
    });
    const secondClient = createBotClient({
      transport: stubTransport({ openBotStream: async () => secondStream.connection, listBotEvents: warmList }),
      cache,
    });
    const secondSession = secondClient.botConversation('bot-a', 'conv-1');
    const releaseSecond = secondSession.connect();
    await vi.waitFor(() => expect(secondSession.getSnapshot().history).toBe('ready'));
    expect(warmList).toHaveBeenCalledTimes(1);
    expect(secondSession.getSnapshot().anchors.map(a => a.preview)).toEqual([
      'Turn 1', 'Turn 2', 'Turn 3', 'Turn 4',
    ]);
    expect(secondSession.getSnapshot().messages.at(-1)?.id).toBe('msg_b_8');
    releaseSecond();
    secondClient.dispose();
  });

  it('resets the cached feed instead of leaving a middle gap when offline delta exceeds incremental page cap', async () => {
    const cache = createMemoryBotCache();
    await cache.appendEvents(JSON.stringify(['conv', 'bot', 'bot-a', 'conv-gap', null]), [
      userEvent(1, 'Very old turn'),
      botEvent(2, 'Very old reply'),
    ], { newestCursor: 'be_2', olderPage: null, reachedBeginning: true });

    const live = liveStream();
    let ascCalls = 0;
    const listBotEvents = vi.fn(async (_bot, _conv, opts) => {
      if (opts?.order === 'asc') {
        ascCalls++;
        return { data: [userEvent(ascCalls * 10, `Delta ${ascCalls}`)], next_page: `asc-next-${ascCalls}` };
      }
      return {
        data: [botEvent(500, 'Fresh reply'), userEvent(499, 'Fresh turn')],
        next_page: 'older-from-499',
      };
    });

    const client = createBotClient({
      transport: stubTransport({ openBotStream: async () => live.connection, listBotEvents }),
      cache,
      cacheOptions: { maxBackfillPages: 0 },
    });
    const session = client.botConversation('bot-a', 'conv-gap');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().history).toBe('ready'));

    expect(ascCalls).toBe(5);
    expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['msg_u_499', 'msg_b_500']);
    expect(session.getSnapshot().anchors.map(a => a.id)).toEqual(['msg_u_499']);
    expect(session.getSnapshot().hasOlderHistory).toBe(true);
    release();
    client.dispose();
  });

  it('switches to a jump window for far anchors, preserves answered/connector state, and restores live streaming on jumpToLatest', async () => {
    const cache = createMemoryBotCache();
    const totalTurns = 80; // 160 events total
    const allEvents: BotEvent[] = [];
    for (let t = 1; t <= totalTurns; t++) {
      const base = (t - 1) * 2 + 1;
      allEvents.push(userEvent(base, `Prompt #${t}`));
      if (t === 5) {
        allEvents.push({
          id: `be_${base + 1}`,
          type: 'bot.question',
          question_id: 'q_early',
          question: 'Approve deploy?',
          options: ['Yes', 'No'],
        });
      } else if (t === 6) {
        allEvents[allEvents.length - 1] = userEvent(base, 'Yes', { question_id: 'q_early' });
        allEvents.push({
          id: `be_${base + 1}`,
          type: 'bot.connector',
          card_id: 'card_early',
          connector_key: 'github',
          status: 'authorization_required',
          action_id: 'act_1',
        });
      } else if (t === 60) {
        allEvents.push({
          id: `be_${base + 1}`,
          type: 'bot.connector',
          card_id: 'card_early',
          connector_key: 'github',
          status: 'connected',
        });
      } else {
        allEvents.push(botEvent(base + 1, `Answer #${t}`));
      }
    }

    const feedKey = JSON.stringify(['conv', 'bot', 'bot-a', 'conv-long', null]);
    await cache.appendEvents(feedKey, allEvents, {
      newestCursor: `be_${totalTurns * 2}`,
      olderPage: null,
      reachedBeginning: true,
    });

    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({ data: [] }),
      }),
      cache,
      cacheOptions: { maxMountedMessages: 80 },
    });
    const session = client.botConversation('bot-a', 'conv-long');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().history).toBe('ready'));

    // Hydrated tail has latest 60 events; anchors has all 80 user turns!
    expect(session.getSnapshot().anchors).toHaveLength(80);
    expect(session.getSnapshot().hasNewerHistory).toBe(false);

    // Jump far back to Prompt #5!
    const jumped = await session.jumpToMessage('msg_u_9');
    expect(jumped).toBe(true);
    expect(session.getSnapshot().hasNewerHistory).toBe(true);
    expect(session.getSnapshot().messages.some(m => m.id === 'msg_u_9')).toBe(true);
    // Question q_early is marked answered and connector card_early shows latest 'connected' status!
    const questionMsg = session.getSnapshot().messages.find(m => m.id === 'q_early');
    expect(questionMsg?.parts[0]).toMatchObject({ type: 'question', answered: true });
    const cardMsg = session.getSnapshot().messages.find(m => m.id === 'card_early');
    expect(cardMsg?.parts[0]).toMatchObject({ type: 'connector', card: { status: 'connected' } });

    // While viewing the historical window, live SSE delivers a new message at the tail without yanking the window!
    live.emit({
      id: 'be_161',
      type: 'bot.message',
      message_id: 'live_tail_msg',
      content: [{ type: 'text', text: 'New reply at tail' }],
    });
    expect(session.getSnapshot().messages.some(m => m.id === 'live_tail_msg')).toBe(false);

    // Clicking jumpToLatest restores the live tail immediately, including the new tail message!
    session.jumpToLatest();
    expect(session.getSnapshot().hasNewerHistory).toBe(false);
    expect(session.getSnapshot().messages.at(-1)).toMatchObject({
      id: 'live_tail_msg',
      complete: true,
      parts: [{ type: 'text', text: 'New reply at tail' }],
    });

    release();
    client.dispose();
  });
});

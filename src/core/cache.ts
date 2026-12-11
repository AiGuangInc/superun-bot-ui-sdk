import { extractUserAnchor } from './projection.js';
import type { BotEvent, BotMessageAnchor } from './types.js';

const BASE_SEQ = 1_000_000_000;
const DEFAULT_DB_NAME = 'superun-bot-cache-v1';
const DB_VERSION = 1;
const DEFAULT_MAX_FEEDS = 50;
const DEFAULT_TAIL_LIMIT = 60;

export interface CachedFeedMeta {
  readonly minSeq: number;
  readonly maxSeq: number;
  readonly newestCursor?: string;
  readonly newestTime?: number;
  readonly olderPage?: string | null;
  readonly reachedBeginning: boolean;
  readonly answeredQuestionIds: readonly string[];
  readonly connectorCards: readonly BotEvent[];
}

export interface CachedEventSlice {
  readonly events: readonly BotEvent[];
  readonly minSeq: number;
  readonly maxSeq: number;
}

export interface CachedFeedHydration {
  readonly meta: CachedFeedMeta;
  readonly tail: CachedEventSlice;
  readonly anchors: readonly BotMessageAnchor[];
}

export interface BotCacheWriteMeta {
  readonly newestCursor?: string;
  readonly newestTime?: number;
  readonly olderPage?: string | null;
  readonly reachedBeginning?: boolean;
}

export interface BotCacheReadSliceOptions {
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
  readonly aroundMessageId?: string;
  readonly beforeCount?: number;
  readonly afterCount?: number;
  readonly limit?: number;
}

export interface BotEventCache {
  hydrate(feedKey: string, options?: { tailLimit?: number }): Promise<CachedFeedHydration | null>;
  appendEvents(feedKey: string, events: readonly BotEvent[], meta?: BotCacheWriteMeta): Promise<{
    meta: CachedFeedMeta;
    anchors: readonly BotMessageAnchor[];
  }>;
  prependEvents(feedKey: string, events: readonly BotEvent[], meta?: BotCacheWriteMeta): Promise<{
    meta: CachedFeedMeta;
    anchors: readonly BotMessageAnchor[];
  }>;
  readSlice(feedKey: string, options: BotCacheReadSliceOptions): Promise<{
    meta: CachedFeedMeta;
    slice: CachedEventSlice | null;
  } | null>;
  resetFeed(feedKey: string): Promise<void>;
  clear?(): Promise<void>;
  close?(): void;
}

export interface BotIndexedDbCacheOptions {
  /** Isolate cached events by account identity and backend environment. */
  readonly namespace: string;
  readonly dbName?: string;
  /** Maximum cached conversations or groups retained per namespace (default: 50). */
  readonly maxFeeds?: number;
  /** Optional IndexedDB factory override for isolated testing. */
  readonly indexedDB?: IDBFactory;
}

export interface BotClientCacheOptions {
  /** Maximum older pages prefetched in the background per feed (default: 10, 0 to disable). */
  readonly maxBackfillPages?: number;
  /** Delay in milliseconds between background backfill requests (default: 180). */
  readonly backfillDelayMs?: number;
  /** Maximum mounted messages before a far anchor jump switches to a local window (default: 120). */
  readonly maxMountedMessages?: number;
}

function seqKey(seq: number): string {
  return String(seq).padStart(12, '0');
}

function messageIdOf(event: BotEvent): string | undefined {
  return typeof event.message_id === 'string' ? event.message_id : event.id;
}

function cardRevision(event: BotEvent): bigint | undefined {
  return typeof event.card_id === 'string' && event.id && /^(be|ge)_\d+$/.test(event.id)
    ? BigInt(event.id.slice(3))
    : undefined;
}

function mergeMetadata(
  previous: CachedFeedMeta | undefined,
  events: readonly BotEvent[],
  patch: BotCacheWriteMeta | undefined,
  minSeq: number,
  maxSeq: number,
): CachedFeedMeta {
  const answered = new Set(previous?.answeredQuestionIds ?? []);
  const cards = new Map<string, BotEvent>();
  for (const existing of previous?.connectorCards ?? []) {
    if (typeof existing.card_id === 'string') cards.set(existing.card_id, existing);
  }
  for (const event of events) {
    if (event.type === 'user.message' && typeof event.question_id === 'string' && event.question_id) {
      answered.add(event.question_id);
    }
    if (event.type === 'bot.connector' && typeof event.card_id === 'string') {
      const nextRev = cardRevision(event);
      const prev = cards.get(event.card_id);
      const prevRev = prev ? cardRevision(prev) : undefined;
      if (nextRev !== undefined && (prevRev === undefined || nextRev > prevRev)) {
        cards.set(event.card_id, event);
      }
    }
  }
  const newestCursor = patch?.newestCursor ?? previous?.newestCursor;
  const newestTime = patch?.newestTime ?? previous?.newestTime;
  const olderPage = patch?.olderPage !== undefined ? patch.olderPage : previous?.olderPage;
  const reachedBeginning = Boolean(previous?.reachedBeginning || patch?.reachedBeginning);
  return Object.freeze({
    minSeq,
    maxSeq,
    ...(newestCursor !== undefined ? { newestCursor } : {}),
    ...(newestTime !== undefined && Number.isFinite(newestTime) ? { newestTime } : {}),
    ...(olderPage !== undefined ? { olderPage } : {}),
    reachedBeginning,
    answeredQuestionIds: Object.freeze([...answered]),
    connectorCards: Object.freeze([...cards.values()]),
  });
}

function dedupeAnchors(anchors: readonly BotMessageAnchor[]): readonly BotMessageAnchor[] {
  const byId = new Map<string, BotMessageAnchor>();
  for (const anchor of anchors) byId.set(anchor.id, anchor);
  return Object.freeze([...byId.values()]);
}

function computeSliceBounds(
  meta: CachedFeedMeta,
  options: BotCacheReadSliceOptions,
  targetSeq?: number,
): { fromSeq: number; toSeq: number } | null {
  if (meta.maxSeq < meta.minSeq) return null;
  if (options.aroundMessageId !== undefined) {
    if (targetSeq === undefined) return null;
    const fromSeq = Math.max(meta.minSeq, targetSeq - (options.beforeCount ?? 20));
    const toSeq = Math.min(meta.maxSeq, targetSeq + (options.afterCount ?? 40));
    return fromSeq <= toSeq ? { fromSeq, toSeq } : null;
  }
  if (options.beforeSeq !== undefined) {
    const toSeq = Math.min(meta.maxSeq, options.beforeSeq - 1);
    const fromSeq = Math.max(meta.minSeq, toSeq - (options.limit ?? 30) + 1);
    return fromSeq <= toSeq ? { fromSeq, toSeq } : null;
  }
  if (options.afterSeq !== undefined) {
    const fromSeq = Math.max(meta.minSeq, options.afterSeq + 1);
    const toSeq = Math.min(meta.maxSeq, fromSeq + (options.limit ?? 40) - 1);
    return fromSeq <= toSeq ? { fromSeq, toSeq } : null;
  }
  return null;
}

interface MemoryFeedState {
  meta: CachedFeedMeta;
  updatedAt: number;
  events: Map<number, BotEvent>;
  seqByEventId: Map<string, number>;
  seqByMessageId: Map<string, number>;
  anchors: Map<number, BotMessageAnchor>;
}

/** Ephemeral in-memory event cache for tests, SSR, or fallback when IndexedDB is unavailable. */
export function createMemoryBotCache(options: { maxFeeds?: number } = {}): BotEventCache {
  const maxFeeds = Math.max(1, options.maxFeeds ?? DEFAULT_MAX_FEEDS);
  const feeds = new Map<string, MemoryFeedState>();

  const anchorsOf = (feed: MemoryFeedState): readonly BotMessageAnchor[] => {
    const ordered = [...feed.anchors.entries()].sort((a, b) => a[0] - b[0]).map(([, anchor]) => anchor);
    return dedupeAnchors(ordered);
  };

  const evictIfNeeded = () => {
    if (feeds.size <= maxFeeds) return;
    const sorted = [...feeds.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    while (feeds.size > maxFeeds) {
      const oldest = sorted.shift();
      if (!oldest) break;
      feeds.delete(oldest[0]);
    }
  };

  const rangeEvents = (feed: MemoryFeedState, fromSeq: number, toSeq: number): CachedEventSlice => {
    const list: BotEvent[] = [];
    for (let seq = fromSeq; seq <= toSeq; seq++) {
      const event = feed.events.get(seq);
      if (event) list.push(event);
    }
    return Object.freeze({ events: Object.freeze(list), minSeq: fromSeq, maxSeq: toSeq });
  };

  const putAt = (feed: MemoryFeedState, seq: number, event: BotEvent) => {
    feed.events.set(seq, event);
    if (event.id) feed.seqByEventId.set(event.id, seq);
    const msgId = messageIdOf(event);
    if (msgId) feed.seqByMessageId.set(msgId, seq);
    const anchor = extractUserAnchor(event);
    if (anchor) feed.anchors.set(seq, anchor);
  };

  return {
    async hydrate(feedKey, opts) {
      const feed = feeds.get(feedKey);
      if (!feed || feed.events.size === 0) return null;
      feed.updatedAt = Date.now();
      const tailLimit = Math.max(1, opts?.tailLimit ?? DEFAULT_TAIL_LIMIT);
      const fromSeq = Math.max(feed.meta.minSeq, feed.meta.maxSeq - tailLimit + 1);
      return {
        meta: feed.meta,
        tail: rangeEvents(feed, fromSeq, feed.meta.maxSeq),
        anchors: anchorsOf(feed),
      };
    },

    async appendEvents(feedKey, events, patch) {
      let feed = feeds.get(feedKey);
      const durable = events.filter(event => typeof event.id === 'string' && event.id);
      if (!feed) {
        let minSeq = BASE_SEQ;
        let maxSeq = BASE_SEQ - 1;
        feed = {
          meta: mergeMetadata(undefined, [], patch, minSeq, maxSeq),
          updatedAt: Date.now(),
          events: new Map(),
          seqByEventId: new Map(),
          seqByMessageId: new Map(),
          anchors: new Map(),
        };
        feeds.set(feedKey, feed);
      }
      let { minSeq, maxSeq } = feed.meta;
      for (const event of durable) {
        const existingSeq = event.id ? feed.seqByEventId.get(event.id) : undefined;
        if (existingSeq !== undefined) {
          putAt(feed, existingSeq, event);
        } else {
          maxSeq = feed.events.size === 0 ? BASE_SEQ : maxSeq + 1;
          if (feed.events.size === 0) minSeq = maxSeq;
          putAt(feed, maxSeq, event);
        }
      }
      feed.meta = mergeMetadata(feed.meta, durable, patch, minSeq, maxSeq);
      feed.updatedAt = Date.now();
      evictIfNeeded();
      return { meta: feed.meta, anchors: anchorsOf(feed) };
    },

    async prependEvents(feedKey, events, patch) {
      let feed = feeds.get(feedKey);
      const durable = events.filter(event => typeof event.id === 'string' && event.id);
      if (!feed || feed.events.size === 0) {
        return this.appendEvents(feedKey, durable, patch);
      }
      const fresh: BotEvent[] = [];
      for (const event of durable) {
        const existingSeq = event.id ? feed.seqByEventId.get(event.id) : undefined;
        if (existingSeq !== undefined) putAt(feed, existingSeq, event);
        else fresh.push(event);
      }
      let { minSeq, maxSeq } = feed.meta;
      if (fresh.length > 0) {
        const startSeq = minSeq - fresh.length;
        for (let i = 0; i < fresh.length; i++) {
          putAt(feed, startSeq + i, fresh[i]!);
        }
        minSeq = startSeq;
      }
      feed.meta = mergeMetadata(feed.meta, durable, patch, minSeq, maxSeq);
      feed.updatedAt = Date.now();
      evictIfNeeded();
      return { meta: feed.meta, anchors: anchorsOf(feed) };
    },

    async readSlice(feedKey, opts) {
      const feed = feeds.get(feedKey);
      if (!feed || feed.events.size === 0) return null;
      const targetSeq = opts.aroundMessageId !== undefined ? feed.seqByMessageId.get(opts.aroundMessageId) : undefined;
      const bounds = computeSliceBounds(feed.meta, opts, targetSeq);
      return {
        meta: feed.meta,
        slice: bounds ? rangeEvents(feed, bounds.fromSeq, bounds.toSeq) : null,
      };
    },

    async resetFeed(feedKey) {
      feeds.delete(feedKey);
    },

    async clear() {
      feeds.clear();
    },
  };
}

interface StoredFeedRow {
  scopedKey: string;
  namespace: string;
  updatedAt: number;
  meta: CachedFeedMeta;
}

interface StoredEventRow {
  scopedKey: string;
  seqKey: string;
  seq: number;
  eventId: string;
  messageId?: string;
  event: BotEvent;
}

interface StoredAnchorRow {
  scopedKey: string;
  seqKey: string;
  seq: number;
  id: string;
  anchor: BotMessageAnchor;
}

function reqPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

/** Browser IndexedDB event cache with automatic per-namespace isolation and in-memory fallback. */
export function createIndexedDbBotCache(options: BotIndexedDbCacheOptions): BotEventCache {
  const namespace = options.namespace || 'default';
  const dbName = options.dbName || DEFAULT_DB_NAME;
  const maxFeeds = Math.max(1, options.maxFeeds ?? DEFAULT_MAX_FEEDS);
  const fallback = createMemoryBotCache({ maxFeeds });
  let degraded = false;
  let closed = false;
  let dbPromise: Promise<IDBDatabase> | null = null;
  let openedDb: IDBDatabase | null = null;

  const scope = (feedKey: string) => `${namespace}\u0000${feedKey}`;

  const getFactory = (): IDBFactory | undefined => {
    if (options.indexedDB) return options.indexedDB;
    return typeof globalThis !== 'undefined' ? (globalThis as { indexedDB?: IDBFactory }).indexedDB : undefined;
  };

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    const factory = getFactory();
    if (!factory || closed) {
      degraded = true;
      return Promise.reject(new Error('IndexedDB unavailable'));
    }
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const request = factory.open(dbName, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('feeds')) {
            const feeds = db.createObjectStore('feeds', { keyPath: 'scopedKey' });
            feeds.createIndex('by_namespace_updated', ['namespace', 'updatedAt'], { unique: false });
          }
          if (!db.objectStoreNames.contains('events')) {
            const events = db.createObjectStore('events', { keyPath: ['scopedKey', 'seqKey'] });
            events.createIndex('by_event_id', ['scopedKey', 'eventId'], { unique: true });
            events.createIndex('by_message_id', ['scopedKey', 'messageId'], { unique: false });
          }
          if (!db.objectStoreNames.contains('anchors')) {
            const anchors = db.createObjectStore('anchors', { keyPath: ['scopedKey', 'seqKey'] });
            anchors.createIndex('by_anchor_id', ['scopedKey', 'id'], { unique: false });
          }
        };
        request.onsuccess = () => {
          openedDb = request.result;
          if (closed) {
            openedDb.close();
            openedDb = null;
            reject(new Error('Cache closed'));
            return;
          }
          openedDb.onversionchange = () => {
            openedDb?.close();
            openedDb = null;
            dbPromise = null;
          };
          resolve(openedDb);
        };
        request.onerror = () => reject(request.error ?? new Error('Could not open IndexedDB'));
        request.onblocked = () => reject(new Error('IndexedDB open blocked'));
      } catch (error) {
        reject(error);
      }
    });
    return dbPromise;
  };

  const withFallback = async <T>(idbOp: (db: IDBDatabase) => Promise<T>, memOp: () => Promise<T>): Promise<T> => {
    if (degraded || closed) return memOp();
    try {
      const db = await openDb();
      return await idbOp(db);
    } catch {
      degraded = true;
      return memOp();
    }
  };

  const deleteScopedRows = (tx: IDBTransaction, targetScopedKey: string) => {
    tx.objectStore('feeds').delete(targetScopedKey);
    const range = IDBKeyRange.bound([targetScopedKey, ''], [targetScopedKey, '\uffff']);
    tx.objectStore('events').delete(range);
    tx.objectStore('anchors').delete(range);
  };

  const evictOverflow = async (tx: IDBTransaction) => {
    const feedsStore = tx.objectStore('feeds');
    const index = feedsStore.index('by_namespace_updated');
    const range = IDBKeyRange.bound([namespace, -Infinity], [namespace, Infinity]);
    const rows = await reqPromise(index.getAll(range)) as StoredFeedRow[];
    if (rows.length <= maxFeeds) return;
    rows.sort((a, b) => a.updatedAt - b.updatedAt);
    const removeCount = rows.length - maxFeeds;
    for (let i = 0; i < removeCount; i++) {
      const victim = rows[i];
      if (victim) deleteScopedRows(tx, victim.scopedKey);
    }
  };

  const readAnchorsInTx = async (tx: IDBTransaction, scopedKey: string): Promise<readonly BotMessageAnchor[]> => {
    const range = IDBKeyRange.bound([scopedKey, '000000000000'], [scopedKey, '999999999999']);
    const rows = await reqPromise(tx.objectStore('anchors').getAll(range)) as StoredAnchorRow[];
    return dedupeAnchors(rows.map(row => row.anchor));
  };

  const readEventSliceInTx = async (
    tx: IDBTransaction,
    scopedKey: string,
    fromSeq: number,
    toSeq: number,
  ): Promise<CachedEventSlice> => {
    const range = IDBKeyRange.bound([scopedKey, seqKey(fromSeq)], [scopedKey, seqKey(toSeq)]);
    const rows = await reqPromise(tx.objectStore('events').getAll(range)) as StoredEventRow[];
    return Object.freeze({
      events: Object.freeze(rows.map(row => row.event)),
      minSeq: fromSeq,
      maxSeq: toSeq,
    });
  };

  const writeRowInTx = (tx: IDBTransaction, scopedKey: string, seq: number, event: BotEvent) => {
    const key = seqKey(seq);
    const msgId = messageIdOf(event);
    const row: StoredEventRow = {
      scopedKey,
      seqKey: key,
      seq,
      eventId: event.id!,
      ...(msgId ? { messageId: msgId } : {}),
      event,
    };
    tx.objectStore('events').put(row);
    const anchor = extractUserAnchor(event);
    if (anchor) {
      const anchorRow: StoredAnchorRow = { scopedKey, seqKey: key, seq, id: anchor.id, anchor };
      tx.objectStore('anchors').put(anchorRow);
    }
  };

  const writeBatch = async (
    db: IDBDatabase,
    feedKey: string,
    events: readonly BotEvent[],
    patch: BotCacheWriteMeta | undefined,
    mode: 'append' | 'prepend',
  ): Promise<{ meta: CachedFeedMeta; anchors: readonly BotMessageAnchor[] }> => {
    const scopedKey = scope(feedKey);
    const durable = events.filter(event => typeof event.id === 'string' && event.id);
    const tx = db.transaction(['feeds', 'events', 'anchors'], 'readwrite');
    const feedsStore = tx.objectStore('feeds');
    const byEventId = tx.objectStore('events').index('by_event_id');

    const existingFeed = await reqPromise(feedsStore.get(scopedKey)) as StoredFeedRow | undefined;
    const existingSeqs = await Promise.all(
      durable.map(event => reqPromise(byEventId.get([scopedKey, event.id!])) as Promise<StoredEventRow | undefined>),
    );

    const hasRows = Boolean(existingFeed && existingFeed.meta.maxSeq >= existingFeed.meta.minSeq);
    let minSeq = hasRows ? existingFeed!.meta.minSeq : BASE_SEQ;
    let maxSeq = hasRows ? existingFeed!.meta.maxSeq : BASE_SEQ - 1;

    if (mode === 'append' || !hasRows) {
      let empty = !hasRows;
      for (let i = 0; i < durable.length; i++) {
        const event = durable[i]!;
        const found = existingSeqs[i];
        if (found) {
          writeRowInTx(tx, scopedKey, found.seq, event);
        } else {
          maxSeq = empty ? BASE_SEQ : maxSeq + 1;
          if (empty) {
            minSeq = maxSeq;
            empty = false;
          }
          writeRowInTx(tx, scopedKey, maxSeq, event);
        }
      }
    } else {
      const fresh: BotEvent[] = [];
      for (let i = 0; i < durable.length; i++) {
        const event = durable[i]!;
        const found = existingSeqs[i];
        if (found) writeRowInTx(tx, scopedKey, found.seq, event);
        else fresh.push(event);
      }
      if (fresh.length > 0) {
        const startSeq = minSeq - fresh.length;
        for (let i = 0; i < fresh.length; i++) {
          writeRowInTx(tx, scopedKey, startSeq + i, fresh[i]!);
        }
        minSeq = startSeq;
      }
    }

    const meta = mergeMetadata(existingFeed?.meta, durable, patch, minSeq, maxSeq);
    const feedRow: StoredFeedRow = { scopedKey, namespace, updatedAt: Date.now(), meta };
    feedsStore.put(feedRow);
    await evictOverflow(tx);
    const anchors = await readAnchorsInTx(tx, scopedKey);
    await txDone(tx);
    return { meta, anchors };
  };

  return {
    hydrate(feedKey, opts) {
      return withFallback(async db => {
        const scopedKey = scope(feedKey);
        const tx = db.transaction(['feeds', 'events', 'anchors'], 'readonly');
        const feedRow = await reqPromise(tx.objectStore('feeds').get(scopedKey)) as StoredFeedRow | undefined;
        if (!feedRow || feedRow.meta.maxSeq < feedRow.meta.minSeq) return null;
        const tailLimit = Math.max(1, opts?.tailLimit ?? DEFAULT_TAIL_LIMIT);
        const fromSeq = Math.max(feedRow.meta.minSeq, feedRow.meta.maxSeq - tailLimit + 1);
        const [tail, anchors] = await Promise.all([
          readEventSliceInTx(tx, scopedKey, fromSeq, feedRow.meta.maxSeq),
          readAnchorsInTx(tx, scopedKey),
        ]);
        await txDone(tx);
        return { meta: feedRow.meta, tail, anchors };
      }, () => fallback.hydrate(feedKey, opts));
    },

    appendEvents(feedKey, events, patch) {
      return withFallback(
        db => writeBatch(db, feedKey, events, patch, 'append'),
        () => fallback.appendEvents(feedKey, events, patch),
      );
    },

    prependEvents(feedKey, events, patch) {
      return withFallback(
        db => writeBatch(db, feedKey, events, patch, 'prepend'),
        () => fallback.prependEvents(feedKey, events, patch),
      );
    },

    readSlice(feedKey, opts) {
      return withFallback(async db => {
        const scopedKey = scope(feedKey);
        const tx = db.transaction(['feeds', 'events', 'anchors'], 'readonly');
        const feedRow = await reqPromise(tx.objectStore('feeds').get(scopedKey)) as StoredFeedRow | undefined;
        if (!feedRow || feedRow.meta.maxSeq < feedRow.meta.minSeq) return null;
        let targetSeq: number | undefined;
        if (opts.aroundMessageId !== undefined) {
          const anchorRow = await reqPromise(
            tx.objectStore('anchors').index('by_anchor_id').get([scopedKey, opts.aroundMessageId]),
          ) as StoredAnchorRow | undefined;
          if (anchorRow) {
            targetSeq = anchorRow.seq;
          } else {
            const eventRow = await reqPromise(
              tx.objectStore('events').index('by_message_id').get([scopedKey, opts.aroundMessageId]),
            ) as StoredEventRow | undefined;
            targetSeq = eventRow?.seq;
          }
        }
        const bounds = computeSliceBounds(feedRow.meta, opts, targetSeq);
        const slice = bounds ? await readEventSliceInTx(tx, scopedKey, bounds.fromSeq, bounds.toSeq) : null;
        await txDone(tx);
        return { meta: feedRow.meta, slice };
      }, () => fallback.readSlice(feedKey, opts));
    },

    resetFeed(feedKey) {
      return withFallback(async db => {
        const tx = db.transaction(['feeds', 'events', 'anchors'], 'readwrite');
        deleteScopedRows(tx, scope(feedKey));
        await txDone(tx);
      }, () => fallback.resetFeed(feedKey));
    },

    clear() {
      return withFallback(async db => {
        const tx = db.transaction(['feeds', 'events', 'anchors'], 'readwrite');
        const index = tx.objectStore('feeds').index('by_namespace_updated');
        const range = IDBKeyRange.bound([namespace, -Infinity], [namespace, Infinity]);
        const rows = await reqPromise(index.getAll(range)) as StoredFeedRow[];
        for (const row of rows) deleteScopedRows(tx, row.scopedKey);
        await txDone(tx);
        await fallback.clear?.();
      }, async () => { await fallback.clear?.(); });
    },

    close() {
      closed = true;
      openedDb?.close();
      openedDb = null;
      dbPromise = null;
      fallback.close?.();
    },
  };
}

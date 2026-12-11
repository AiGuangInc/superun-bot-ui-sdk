import { isBotThumbnailUnsupported, isSignedFileEndpointUnsupported } from './oss-upload.js';
import type { RequestOptions } from './types.js';

const DEFAULT_DB_NAME = 'superun-bot-media-cache-v1';
const DB_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 400;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 3;

const IMAGE_EXTENSIONS = new Map<string, string>([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['svg', 'image/svg+xml'],
]);

const VIDEO_EXTENSIONS = new Map<string, string>([
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['m4v', 'video/mp4'],
  ['ogv', 'video/ogg'],
]);

export type BotMediaKind = 'image' | 'video' | 'other';

export interface BotMediaClassification {
  readonly kind: BotMediaKind;
  readonly mediaType?: string;
}

export function inferBotMediaKind(input: {
  partType?: 'image' | 'document';
  filename?: string;
  mediaType?: string;
  url?: string;
}): BotMediaClassification {
  const declared = input.mediaType?.split(';')[0]?.trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream') {
    const normalized = declared === 'image/jpg' ? 'image/jpeg' : declared;
    if (normalized.startsWith('image/')) return { kind: 'image', mediaType: normalized };
    if (normalized.startsWith('video/')) return { kind: 'video', mediaType: normalized };
    return { kind: 'other', mediaType: normalized };
  }
  const rawName = input.filename || input.url?.split(/[?#]/)[0];
  const ext = rawName?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext) {
    const imageMime = IMAGE_EXTENSIONS.get(ext);
    if (imageMime) return { kind: 'image', mediaType: imageMime };
    const videoMime = VIDEO_EXTENSIONS.get(ext);
    if (videoMime) return { kind: 'video', mediaType: videoMime };
  }
  if (input.partType === 'image') {
    return { kind: 'image', mediaType: 'image/png' };
  }
  return { kind: 'other', mediaType: declared };
}

export interface CachedMediaPreview {
  readonly fileId: string;
  readonly blob: Blob;
  readonly mimeType: string;
  readonly sourceMimeType?: string;
  readonly filename?: string;
  readonly updatedAt: number;
}

export interface MediaPreviewInput {
  readonly fileId: string;
  readonly blob: Blob;
  readonly mimeType?: string;
  readonly sourceMimeType?: string;
  readonly filename?: string;
  readonly updatedAt?: number;
}

export interface BotMediaPreviewCache {
  peek?(fileId: string): CachedMediaPreview | undefined;
  get(fileId: string): Promise<CachedMediaPreview | null>;
  put(entry: MediaPreviewInput): Promise<CachedMediaPreview>;
  markUnsupported?(fileId: string): void;
  isUnsupported?(fileId: string): boolean;
  delete(fileId: string): Promise<void>;
  clear?(): Promise<void>;
  close?(): void;
}

export interface BotMemoryMediaCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly unsupportedTtlMs?: number;
}

export interface BotIndexedDbMediaCacheOptions extends BotMemoryMediaCacheOptions {
  /** Isolate cached media previews by account identity and backend environment. */
  readonly namespace: string;
  readonly dbName?: string;
  readonly indexedDB?: IDBFactory;
}

function normalizePreviewEntry(entry: MediaPreviewInput): CachedMediaPreview {
  const mimeType = (entry.mimeType || entry.blob.type || 'image/webp').split(';')[0]!.trim().toLowerCase() || 'image/webp';
  const blob = entry.blob.type === mimeType ? entry.blob : new Blob([entry.blob], { type: mimeType });
  return Object.freeze({
    fileId: entry.fileId,
    blob,
    mimeType,
    ...(entry.sourceMimeType ? { sourceMimeType: entry.sourceMimeType } : {}),
    ...(entry.filename ? { filename: entry.filename } : {}),
    updatedAt: entry.updatedAt ?? Date.now(),
  });
}

export function createMemoryBotMediaCache(options: BotMemoryMediaCacheOptions = {}): BotMediaPreviewCache {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const unsupportedTtlMs = Math.max(0, options.unsupportedTtlMs ?? DEFAULT_UNSUPPORTED_TTL_MS);
  const entries = new Map<string, CachedMediaPreview>();
  const unsupported = new Map<string, number>();
  let totalBytes = 0;

  const evictIfNeeded = () => {
    while (entries.size > maxEntries || (entries.size > 1 && totalBytes > maxBytes)) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const victim = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (victim) totalBytes = Math.max(0, totalBytes - victim.blob.size);
    }
  };

  const touch = (fileId: string): CachedMediaPreview | undefined => {
    const found = entries.get(fileId);
    if (!found) return undefined;
    entries.delete(fileId);
    const updated: CachedMediaPreview = Object.freeze({ ...found, updatedAt: Date.now() });
    entries.set(fileId, updated);
    return updated;
  };

  return {
    peek(fileId) {
      return touch(fileId);
    },

    async get(fileId) {
      return touch(fileId) ?? null;
    },

    async put(input) {
      const normalized = normalizePreviewEntry(input);
      if (normalized.blob.size > maxBytes) return normalized;
      const existing = entries.get(normalized.fileId);
      if (existing) {
        entries.delete(normalized.fileId);
        totalBytes = Math.max(0, totalBytes - existing.blob.size);
      }
      unsupported.delete(normalized.fileId);
      entries.set(normalized.fileId, normalized);
      totalBytes += normalized.blob.size;
      evictIfNeeded();
      return normalized;
    },

    markUnsupported(fileId) {
      if (unsupportedTtlMs <= 0 || entries.has(fileId)) return;
      unsupported.set(fileId, Date.now() + unsupportedTtlMs);
    },

    isUnsupported(fileId) {
      const expiresAt = unsupported.get(fileId);
      if (expiresAt === undefined) return false;
      if (expiresAt <= Date.now()) {
        unsupported.delete(fileId);
        return false;
      }
      return true;
    },

    async delete(fileId) {
      const existing = entries.get(fileId);
      entries.delete(fileId);
      unsupported.delete(fileId);
      if (existing) totalBytes = Math.max(0, totalBytes - existing.blob.size);
    },

    async clear() {
      entries.clear();
      unsupported.clear();
      totalBytes = 0;
    },
  };
}

interface StoredMediaPreviewRow {
  scopedKey: string;
  namespace: string;
  fileId: string;
  bytes: Uint8Array;
  sizeBytes: number;
  mimeType: string;
  sourceMimeType?: string;
  filename?: string;
  updatedAt: number;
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

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Uint8Array(await new Response(blob).arrayBuffer());
}

/**
 * Persistent IndexedDB media preview cache with L1 in-memory read-through and automatic
 * fallback to memory when IndexedDB is unavailable or restricted.
 */
export function createIndexedDbBotMediaCache(options: BotIndexedDbMediaCacheOptions): BotMediaPreviewCache {
  const namespace = options.namespace || 'default';
  const dbName = options.dbName || DEFAULT_DB_NAME;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const memory = createMemoryBotMediaCache({
    maxEntries: Math.min(maxEntries, 160),
    maxBytes: Math.min(maxBytes, 12 * 1024 * 1024),
    unsupportedTtlMs: options.unsupportedTtlMs,
  });
  let degraded = false;
  let closed = false;
  let dbPromise: Promise<IDBDatabase> | null = null;
  let openedDb: IDBDatabase | null = null;

  const scope = (fileId: string) => `${namespace}\u0000${fileId}`;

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
          if (!db.objectStoreNames.contains('previews')) {
            const store = db.createObjectStore('previews', { keyPath: 'scopedKey' });
            store.createIndex('by_namespace_updated', ['namespace', 'updatedAt'], { unique: false });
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

  const evictOverflow = async (tx: IDBTransaction) => {
    const store = tx.objectStore('previews');
    const index = store.index('by_namespace_updated');
    const range = IDBKeyRange.bound([namespace, -Infinity], [namespace, Infinity]);
    const rows = (await reqPromise(index.getAll(range))) as StoredMediaPreviewRow[];
    if (rows.length <= 1 && (rows[0]?.sizeBytes ?? 0) <= maxBytes) return;
    rows.sort((a, b) => a.updatedAt - b.updatedAt);
    let totalBytes = rows.reduce((sum, row) => sum + (row.sizeBytes || 0), 0);
    let remaining = rows.length;
    for (const row of rows) {
      if (remaining <= maxEntries && (remaining <= 1 || totalBytes <= maxBytes)) break;
      store.delete(row.scopedKey);
      totalBytes = Math.max(0, totalBytes - (row.sizeBytes || 0));
      remaining--;
    }
  };

  return {
    peek(fileId) {
      return memory.peek?.(fileId);
    },

    async get(fileId) {
      const warm = memory.peek?.(fileId);
      if (warm) return warm;
      if (degraded || closed) return memory.get(fileId);
      try {
        const db = await openDb();
        const tx = db.transaction(['previews'], 'readonly');
        const row = (await reqPromise(tx.objectStore('previews').get(scope(fileId)))) as StoredMediaPreviewRow | undefined;
        await txDone(tx);
        if (!row || !(row.bytes instanceof Uint8Array)) return null;
        const hydrated = await memory.put({
          fileId: row.fileId,
          blob: new Blob([row.bytes as Uint8Array<ArrayBuffer>], { type: row.mimeType }),
          mimeType: row.mimeType,
          sourceMimeType: row.sourceMimeType,
          filename: row.filename,
          updatedAt: row.updatedAt,
        });
        return hydrated;
      } catch {
        degraded = true;
        return memory.get(fileId);
      }
    },

    async put(input) {
      const cached = await memory.put(input);
      if (degraded || closed || cached.blob.size > maxBytes) return cached;
      try {
        const bytes = await readBlobBytes(cached.blob);
        if (closed) return cached;
        const db = await openDb();
        const tx = db.transaction(['previews'], 'readwrite');
        const row: StoredMediaPreviewRow = {
          scopedKey: scope(cached.fileId),
          namespace,
          fileId: cached.fileId,
          bytes,
          sizeBytes: bytes.byteLength,
          mimeType: cached.mimeType,
          ...(cached.sourceMimeType ? { sourceMimeType: cached.sourceMimeType } : {}),
          ...(cached.filename ? { filename: cached.filename } : {}),
          updatedAt: cached.updatedAt,
        };
        tx.objectStore('previews').put(row);
        await evictOverflow(tx);
        await txDone(tx);
      } catch {
        degraded = true;
      }
      return cached;
    },

    markUnsupported(fileId) {
      memory.markUnsupported?.(fileId);
    },

    isUnsupported(fileId) {
      return memory.isUnsupported?.(fileId) ?? false;
    },

    async delete(fileId) {
      await memory.delete(fileId);
      if (degraded || closed) return;
      try {
        const db = await openDb();
        const tx = db.transaction(['previews'], 'readwrite');
        tx.objectStore('previews').delete(scope(fileId));
        await txDone(tx);
      } catch {
        degraded = true;
      }
    },

    async clear() {
      await memory.clear?.();
      if (degraded || closed) return;
      try {
        const db = await openDb();
        const tx = db.transaction(['previews'], 'readwrite');
        const store = tx.objectStore('previews');
        const range = IDBKeyRange.bound([namespace, -Infinity], [namespace, Infinity]);
        const rows = (await reqPromise(store.index('by_namespace_updated').getAll(range))) as StoredMediaPreviewRow[];
        for (const row of rows) store.delete(row.scopedKey);
        await txDone(tx);
      } catch {
        degraded = true;
      }
    },

    close() {
      closed = true;
      openedDb?.close();
      openedDb = null;
      dbPromise = null;
      memory.close?.();
    },
  };
}

export interface MediaPreviewFetchResult {
  readonly blob: Blob;
  readonly mimeType?: string;
  readonly sourceMimeType?: string;
  readonly filename?: string;
}

export type MediaPreviewFetcher = (signal: AbortSignal) => Promise<MediaPreviewFetchResult | null | undefined>;

export interface BotMediaPreviewLoader {
  readonly cache: BotMediaPreviewCache;
  peek(fileId: string): CachedMediaPreview | undefined;
  load(fileId: string, fetcher: MediaPreviewFetcher, options?: RequestOptions): Promise<CachedMediaPreview | null>;
  put(entry: MediaPreviewInput): Promise<CachedMediaPreview>;
  dispose(): void;
}

interface InFlightTask {
  controller: AbortController;
  waiters: number;
  promise: Promise<CachedMediaPreview | null>;
}

/**
 * Coalesces concurrent cold-miss thumbnail fetches per `fileId`, bounds concurrency,
 * and persists resolved previews into `cache` so subsequent renders incur zero requests.
 */
export function createBotMediaPreviewLoader(options: {
  cache: BotMediaPreviewCache;
  concurrency?: number;
}): BotMediaPreviewLoader {
  const { cache } = options;
  const maxConcurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const inFlight = new Map<string, InFlightTask>();
  const queue: Array<() => void> = [];
  let activeCount = 0;
  let disposed = false;

  const acquireSlot = (signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted || disposed) return Promise.resolve(false);
    if (activeCount < maxConcurrency) {
      activeCount++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      let settled = false;
      const grant = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeCount++;
        resolve(true);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = queue.indexOf(grant);
        if (idx !== -1) queue.splice(idx, 1);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      queue.push(grant);
    });
  };

  const releaseSlot = () => {
    activeCount = Math.max(0, activeCount - 1);
    const next = queue.shift();
    if (next) next();
  };

  return {
    cache,

    peek(fileId) {
      return cache.peek?.(fileId);
    },

    put(entry) {
      return cache.put(entry);
    },

    async load(fileId, fetcher, requestOptions) {
      const callerSignal = requestOptions?.signal;
      callerSignal?.throwIfAborted();
      if (disposed) return null;

      const warm = cache.peek?.(fileId);
      if (warm) return warm;
      if (cache.isUnsupported?.(fileId)) return null;

      let task = inFlight.get(fileId);
      if (!task) {
        const controller = new AbortController();
        const run = (async (): Promise<CachedMediaPreview | null> => {
          const stored = await cache.get(fileId);
          if (stored) return stored;
          if (cache.isUnsupported?.(fileId)) return null;
          const acquired = await acquireSlot(controller.signal);
          if (!acquired) return null;
          try {
            const recheck = cache.peek?.(fileId) ?? (await cache.get(fileId));
            if (recheck) return recheck;
            const fetched = await fetcher(controller.signal);
            if (controller.signal.aborted || disposed) return null;
            if (!fetched) {
              cache.markUnsupported?.(fileId);
              return null;
            }
            return await cache.put({
              fileId,
              blob: fetched.blob,
              mimeType: fetched.mimeType,
              sourceMimeType: fetched.sourceMimeType,
              filename: fetched.filename,
            });
          } catch (error) {
            if (!controller.signal.aborted && (isBotThumbnailUnsupported(error) || isSignedFileEndpointUnsupported(error))) {
              cache.markUnsupported?.(fileId);
              return null;
            }
            throw error;
          } finally {
            releaseSlot();
          }
        })();
        const currentTask: InFlightTask = {
          controller,
          waiters: 0,
          promise: run.finally(() => {
            if (inFlight.get(fileId) === currentTask) inFlight.delete(fileId);
          }),
        };
        void currentTask.promise.catch(() => undefined);
        task = currentTask;
        inFlight.set(fileId, task);
      }

      task.waiters++;
      if (!callerSignal) {
        try {
          return await task.promise;
        } finally {
          task.waiters = Math.max(0, task.waiters - 1);
        }
      }

      return new Promise<CachedMediaPreview | null>((resolve, reject) => {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          callerSignal.removeEventListener('abort', onCallerAbort);
          task!.waiters = Math.max(0, task!.waiters - 1);
          if (task!.waiters === 0 && inFlight.get(fileId) === task) {
            inFlight.delete(fileId);
            task!.controller.abort(callerSignal.reason);
          }
        };
        const onCallerAbort = () => {
          release();
          reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (callerSignal.aborted) {
          onCallerAbort();
          return;
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        task!.promise.then(
          value => {
            release();
            resolve(value);
          },
          error => {
            release();
            reject(error);
          },
        );
      });
    },

    dispose() {
      disposed = true;
      queue.length = 0;
      for (const [, task] of inFlight) task.controller.abort();
      inFlight.clear();
    },
  };
}

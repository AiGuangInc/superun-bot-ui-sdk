import { describe, expect, it, vi } from 'vitest';
import {
  BotSdkError,
  createBotMediaPreviewLoader,
  createIndexedDbBotMediaCache,
  createMemoryBotMediaCache,
  inferBotMediaKind,
  isBotThumbnailUnsupported,
} from '../src/core/index.js';

describe('Bot media preview classification and cache', () => {
  it('classifies image, video, and non-media attachments by declared MIME or extension', () => {
    expect(inferBotMediaKind({ partType: 'document', filename: 'chart.png', mediaType: 'application/octet-stream' })).toEqual({
      kind: 'image',
      mediaType: 'image/png',
    });
    expect(inferBotMediaKind({ partType: 'document', filename: 'demo.mp4' })).toEqual({
      kind: 'video',
      mediaType: 'video/mp4',
    });
    expect(inferBotMediaKind({ partType: 'image' })).toEqual({
      kind: 'image',
      mediaType: 'image/png',
    });
    expect(inferBotMediaKind({ partType: 'document', filename: 'report.pdf', mediaType: 'application/pdf' })).toEqual({
      kind: 'other',
      mediaType: 'application/pdf',
    });
  });

  it('evicts oldest entries by maxEntries and maxBytes in memory cache', async () => {
    const cache = createMemoryBotMediaCache({ maxEntries: 2, maxBytes: 12 });
    await cache.put({ fileId: 'f1', blob: new Blob(['aaaa'], { type: 'image/webp' }), mimeType: 'image/webp' });
    await cache.put({ fileId: 'f2', blob: new Blob(['bbbb'], { type: 'image/webp' }), mimeType: 'image/webp' });
    expect(cache.peek?.('f1')).toBeDefined(); // touch f1 so f2 becomes LRU
    await cache.put({ fileId: 'f3', blob: new Blob(['cccc'], { type: 'image/webp' }), mimeType: 'image/webp' });

    expect(await cache.get('f2')).toBeNull();
    expect(await cache.get('f1')).not.toBeNull();
    expect(await cache.get('f3')).not.toBeNull();

    await cache.put({ fileId: 'f4', blob: new Blob(['dddddddd'], { type: 'image/webp' }), mimeType: 'image/webp' });
    expect(await cache.get('f1')).toBeNull();
    expect(await cache.get('f3')).not.toBeNull();
    expect(await cache.get('f4')).not.toBeNull();
  });

  it('degrades gracefully when IndexedDB is blocked', async () => {
    const blockedFactory = {
      open() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    } as unknown as IDBFactory;
    const cache = createIndexedDbBotMediaCache({ namespace: 'acct-1', indexedDB: blockedFactory });
    await cache.put({
      fileId: 'img_1',
      blob: new Blob(['thumb-bytes'], { type: 'image/webp' }),
      mimeType: 'image/webp',
      filename: 'poster.png',
    });
    const loaded = await cache.get('img_1');
    expect(loaded?.filename).toBe('poster.png');
    expect(await loaded?.blob.text()).toBe('thumb-bytes');
    cache.close?.();
  });

  it('coalesces concurrent cold misses, isolates caller aborts, and memoizes unsupported thumbnails', async () => {
    const cache = createMemoryBotMediaCache();
    const loader = createBotMediaPreviewLoader({ cache, concurrency: 2 });
    let notifyStarted!: () => void;
    const started = new Promise<void>(resolve => {
      notifyStarted = resolve;
    });
    let resolveFetch!: (value: { blob: Blob; mimeType: string }) => void;
    const fetcher = vi.fn(
      (_signal: AbortSignal) => {
        notifyStarted();
        return new Promise<{ blob: Blob; mimeType: string }>(resolve => {
          resolveFetch = resolve;
        });
      },
    );

    const callerA = new AbortController();
    const callerB = new AbortController();
    const pA = loader.load('file_shared', fetcher, { signal: callerA.signal });
    const pB = loader.load('file_shared', fetcher, { signal: callerB.signal });

    await started;
    expect(fetcher).toHaveBeenCalledOnce();

    // Aborting callerA alone does not cancel callerB's shared fetch.
    callerA.abort();
    await expect(pA).rejects.toThrow();
    expect(fetcher.mock.calls[0]![0].aborted).toBe(false);

    resolveFetch({ blob: new Blob(['cached-webp'], { type: 'image/webp' }), mimeType: 'image/webp' });
    const resultB = await pB;
    expect(await resultB?.blob.text()).toBe('cached-webp');

    // Subsequent loads hit cache without calling fetcher again.
    const secondFetcher = vi.fn();
    const cachedHit = await loader.load('file_shared', secondFetcher);
    expect(secondFetcher).not.toHaveBeenCalled();
    expect(await cachedHit?.blob.text()).toBe('cached-webp');

    // Unsupported thumbnail errors (422) are soft-cached instead of hammering the server.
    const unsupportedError = new BotSdkError('Unsupported', {
      operation: 'getFileDownloadUrl',
      status: 422,
      code: 'thumbnail_unsupported',
    });
    expect(isBotThumbnailUnsupported(unsupportedError)).toBe(true);
    const failFetcher = vi.fn(async () => {
      throw unsupportedError;
    });
    await expect(loader.load('file_pdf', failFetcher)).resolves.toBeNull();
    await expect(loader.load('file_pdf', failFetcher)).resolves.toBeNull();
    expect(failFetcher).toHaveBeenCalledOnce();

    loader.dispose();
  });
});

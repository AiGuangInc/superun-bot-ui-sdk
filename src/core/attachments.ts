import { BotSdkError } from './errors.js';
import type { BotAttachment, BotFile } from './types.js';

export type BotDraftAttachmentStatus = 'uploading' | 'ready' | 'failed';

export interface BotDraftAttachment<TMeta = unknown> {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly size: number;
  readonly mediaType: string;
  readonly previewUrl?: string;
  readonly status: BotDraftAttachmentStatus;
  readonly attachment?: BotAttachment;
  readonly error?: unknown;
  /** Caller-defined upload target scope captured when the file was uploaded (for example, conversationId). */
  readonly uploadScope?: string;
  readonly meta?: TMeta;
}

export interface BotAttachmentUploadContext<TMeta = unknown> {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly uploadScope?: string;
  readonly meta?: TMeta;
}

export type BotAttachmentUploader<TMeta = unknown> = (
  file: File,
  context: BotAttachmentUploadContext<TMeta>,
) => Promise<BotAttachment | BotFile>;

export interface BotAttachmentQueueSnapshot<TMeta = unknown> {
  readonly items: readonly BotDraftAttachment<TMeta>[];
  readonly uploading: boolean;
  readonly waiting: boolean;
  readonly hasFailed: boolean;
  readonly readyCount: number;
}

export interface BotAttachmentAddOptions<TMeta = unknown> {
  uploadScope?: string;
  meta?: TMeta;
  createPreviewUrl?: (file: File) => string | undefined;
}

export type BotAttachmentAddResult<TMeta = unknown> =
  | { readonly accepted: true; readonly items: readonly BotDraftAttachment<TMeta>[] }
  | { readonly accepted: false; readonly reason: 'empty' | 'limit' | 'invalid' };

export interface BotAttachmentPrepareOptions {
  /** Expected upload scope; ready items uploaded for a different scope will be re-uploaded. */
  uploadScope?: string;
  /** Retry failed attachments when preparing for send (default: false). */
  retryFailed?: boolean;
  /** Optional signal cancelling the wait without aborting background uploads. */
  signal?: AbortSignal;
}

export interface BotAttachmentPrepareResult<TMeta = unknown> {
  readonly status: 'ready' | 'failed' | 'aborted';
  readonly items: readonly BotDraftAttachment<TMeta>[];
  readonly attachments: readonly BotAttachment[];
  readonly ids: readonly string[];
}

export interface BotAttachmentQueueOptions<TMeta = unknown> {
  upload: BotAttachmentUploader<TMeta>;
  maxCount?: number | (() => number | undefined);
  validate?: (files: readonly File[], current: readonly BotDraftAttachment<TMeta>[]) => boolean;
  createPreviewUrl?: ((file: File) => string | undefined) | false;
  revokePreviewUrl?: (url: string) => void;
  createId?: () => string;
}

export interface BotAttachmentQueue<TMeta = unknown> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BotAttachmentQueueSnapshot<TMeta>;
  getServerSnapshot(): BotAttachmentQueueSnapshot<TMeta>;
  add(files: readonly File[] | FileList, options?: BotAttachmentAddOptions<TMeta>): BotAttachmentAddResult<TMeta>;
  remove(id: string): void;
  retry(id: string, uploadScope?: string): Promise<boolean>;
  prepareForSend(options?: BotAttachmentPrepareOptions): Promise<BotAttachmentPrepareResult<TMeta>>;
  markSent(ids: readonly string[]): void;
  clear(): void;
  dispose(): void;
}

export const EMPTY_ATTACHMENT_QUEUE: BotAttachmentQueueSnapshot<never> = Object.freeze({
  items: Object.freeze([]),
  uploading: false,
  waiting: false,
  hasFailed: false,
  readyCount: 0,
});

function defaultCreatePreviewUrl(file: File): string | undefined {
  if (!/^(image|video)\//.test(file.type)) return undefined;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  return URL.createObjectURL(file);
}

function defaultRevokePreviewUrl(url: string) {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

let fallbackId = 0;
function defaultCreateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `bot-attachment-${Date.now()}-${++fallbackId}`;
}

function normalizeUploadedAttachment(result: unknown): BotAttachment {
  if (!result || typeof result !== 'object') {
    throw new BotSdkError('The uploader did not return a valid attachment reference', {
      operation: 'uploadFile',
      outcome: 'rejected',
    });
  }
  const value = result as Record<string, unknown>;
  if (typeof value.file_id === 'string' && value.file_id) {
    return { file_id: value.file_id };
  }
  if (
    typeof value.name === 'string' && value.name &&
    typeof value.mediaType === 'string' && value.mediaType
  ) {
    if (typeof value.url === 'string' && value.url) {
      return { name: value.name, mediaType: value.mediaType, url: value.url };
    }
    if (typeof value.data === 'string' && value.data) {
      return { name: value.name, mediaType: value.mediaType, data: value.data };
    }
  }
  if (typeof value.id === 'string' && value.id) {
    return { file_id: value.id };
  }
  throw new BotSdkError('The uploader did not return a valid attachment reference', {
    operation: 'uploadFile',
    outcome: 'rejected',
  });
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return promise.then(value => ({ aborted: false as const, value }));
  if (signal.aborted) return Promise.resolve({ aborted: true as const });
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      resolve({ aborted: true });
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        cleanup();
        resolve({ aborted: false, value });
      },
      error => {
        cleanup();
        if (signal.aborted) resolve({ aborted: true });
        else reject(error);
      },
    );
  });
}

/**
 * Manages concurrent draft-attachment uploads and supports clicking Send while uploads are still
 * in flight: `prepareForSend()` enters a `waiting` state, awaits active uploads, and resolves once
 * every attachment is ready to be transmitted together with the message.
 */
export function createBotAttachmentQueue<TMeta = unknown>(
  options: BotAttachmentQueueOptions<TMeta>,
): BotAttachmentQueue<TMeta> {
  const createId = options.createId ?? defaultCreateId;
  const revokePreview = options.revokePreviewUrl ?? defaultRevokePreviewUrl;
  const previewFactory = options.createPreviewUrl === false ? undefined : (options.createPreviewUrl ?? defaultCreatePreviewUrl);

  let items: BotDraftAttachment<TMeta>[] = [];
  let waitCount = 0;
  let disposed = false;
  const listeners = new Set<() => void>();
  const controllers = new Map<string, AbortController>();
  const promises = new Map<string, Promise<{ attachment: BotAttachment; uploadScope?: string }>>();
  const ownedPreviews = new Set<string>();

  const buildSnapshot = (): BotAttachmentQueueSnapshot<TMeta> => {
    let uploading = false;
    let hasFailed = false;
    let readyCount = 0;
    for (const item of items) {
      if (item.status === 'uploading') uploading = true;
      else if (item.status === 'failed') hasFailed = true;
      else readyCount++;
    }
    return { items, uploading, waiting: waitCount > 0, hasFailed, readyCount };
  };

  let snapshot: BotAttachmentQueueSnapshot<TMeta> = buildSnapshot();
  const serverSnapshot = EMPTY_ATTACHMENT_QUEUE as BotAttachmentQueueSnapshot<TMeta>;

  const emit = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };

  const revokeUrl = (url?: string) => {
    if (!url || !ownedPreviews.has(url)) return;
    ownedPreviews.delete(url);
    revokePreview(url);
  };

  const abortEntry = (id: string) => {
    const controller = controllers.get(id);
    if (controller) {
      controllers.delete(id);
      controller.abort();
    }
    promises.delete(id);
  };

  const startUpload = (entry: BotDraftAttachment<TMeta>, uploadScope?: string) => {
    abortEntry(entry.id);
    const controller = new AbortController();
    controllers.set(entry.id, controller);
    const signal = controller.signal;
    let uploadCall: Promise<BotAttachment | BotFile>;
    try {
      uploadCall = Promise.resolve(options.upload(entry.file, { id: entry.id, signal, uploadScope, meta: entry.meta }));
    } catch (error) {
      uploadCall = Promise.reject(error);
    }
    const task = uploadCall.then(result => {
        const attachment = normalizeUploadedAttachment(result);
        if (controllers.get(entry.id) === controller) controllers.delete(entry.id);
        if (promises.get(entry.id) === task) promises.delete(entry.id);
        if (!disposed && !signal.aborted && items.some(item => item.id === entry.id)) {
          items = items.map(item => item.id === entry.id
            ? { ...item, status: 'ready', attachment, error: undefined, uploadScope }
            : item);
          emit();
        }
        return { attachment, uploadScope };
      }, error => {
        if (controllers.get(entry.id) === controller) controllers.delete(entry.id);
        if (promises.get(entry.id) === task) promises.delete(entry.id);
        if (!disposed && !signal.aborted && items.some(item => item.id === entry.id)) {
          items = items.map(item => item.id === entry.id
            ? { ...item, status: 'failed', attachment: undefined, error }
            : item);
          emit();
        }
        throw error;
      });
    // Prevent unhandled rejections when an upload fails before the user clicks Send.
    void task.catch(() => {});
    promises.set(entry.id, task);
    return task;
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return snapshot;
    },
    getServerSnapshot() {
      return serverSnapshot;
    },
    add(input, addOptions) {
      if (disposed) return { accepted: false, reason: 'invalid' };
      const list = Array.from(input);
      if (!list.length) return { accepted: false, reason: 'empty' };
      const limit = typeof options.maxCount === 'function' ? options.maxCount() : options.maxCount;
      if (limit !== undefined && items.length + list.length > limit) {
        return { accepted: false, reason: 'limit' };
      }
      if (options.validate && !options.validate(list, items)) {
        return { accepted: false, reason: 'invalid' };
      }
      const makePreview = addOptions?.createPreviewUrl ?? previewFactory;
      const added: BotDraftAttachment<TMeta>[] = list.map(file => {
        const previewUrl = makePreview?.(file);
        if (previewUrl) ownedPreviews.add(previewUrl);
        return {
          id: createId(),
          file,
          name: file.name,
          size: file.size,
          mediaType: file.type,
          previewUrl,
          status: 'uploading',
          uploadScope: addOptions?.uploadScope,
          meta: addOptions?.meta,
        };
      });
      items = [...items, ...added];
      emit();
      for (const entry of added) {
        startUpload(entry, addOptions?.uploadScope);
      }
      return { accepted: true, items: added };
    },
    remove(id) {
      const removed = items.find(item => item.id === id);
      abortEntry(id);
      if (!removed) return;
      revokeUrl(removed.previewUrl);
      items = items.filter(item => item.id !== id);
      emit();
    },
    async retry(id, uploadScope) {
      if (disposed) return false;
      const entry = items.find(item => item.id === id);
      if (!entry || entry.status === 'uploading') return false;
      const scope = uploadScope ?? entry.uploadScope;
      items = items.map(item => item.id === id
        ? { ...item, status: 'uploading', attachment: undefined, error: undefined, uploadScope: scope }
        : item);
      emit();
      try {
        await startUpload(entry, scope);
        return !disposed;
      } catch {
        return false;
      }
    },
    async prepareForSend(prepareOptions) {
      if (disposed || prepareOptions?.signal?.aborted) {
        return { status: 'aborted', items: [], attachments: [], ids: [] };
      }
      const target = [...items];
      if (!target.length) {
        return { status: 'ready', items: [], attachments: [], ids: [] };
      }
      const expectedScope = prepareOptions?.uploadScope;
      const retryFailed = Boolean(prepareOptions?.retryFailed);
      const scopeMatches = (item: BotDraftAttachment<TMeta>) =>
        expectedScope === undefined || item.uploadScope === expectedScope;

      // Fast path: every staged attachment is already ready for the current scope.
      if (target.every(item => item.status === 'ready' && item.attachment && scopeMatches(item))) {
        return {
          status: 'ready',
          items: target,
          attachments: target.map(item => item.attachment!),
          ids: target.map(item => item.id),
        };
      }

      // Snapshot active upload promises before any await so fast-settling uploads are never missed.
      const inflight = new Map(target.map(item => [item.id, promises.get(item.id)] as const));

      waitCount++;
      emit();
      try {
        const resolvedItems: BotDraftAttachment<TMeta>[] = [];
        const resolvedAttachments: BotAttachment[] = [];
        const resolvedIds: string[] = [];

        for (const item of target) {
          if (disposed || prepareOptions?.signal?.aborted) {
            return { status: 'aborted', items: [], attachments: [], ids: [] };
          }
          let latest = items.find(current => current.id === item.id);
          if (!latest) continue;

          if (latest.status === 'ready' && latest.attachment && scopeMatches(latest)) {
            resolvedItems.push(latest);
            resolvedAttachments.push(latest.attachment);
            resolvedIds.push(latest.id);
            continue;
          }

          let activePromise = inflight.get(item.id) ?? promises.get(item.id);
          if (activePromise) {
            try {
              const outcome = await awaitWithSignal(activePromise, prepareOptions?.signal);
              if (outcome.aborted || disposed) {
                return { status: 'aborted', items: [], attachments: [], ids: [] };
              }
              latest = items.find(current => current.id === item.id);
              if (!latest) continue;
              if (expectedScope === undefined || outcome.value.uploadScope === expectedScope) {
                resolvedItems.push(latest);
                resolvedAttachments.push(outcome.value.attachment);
                resolvedIds.push(latest.id);
                continue;
              }
            } catch {
              if (disposed || prepareOptions?.signal?.aborted) {
                return { status: 'aborted', items: [], attachments: [], ids: [] };
              }
              // Item may have been removed while awaiting; only fail if it still belongs to the draft.
              if (!items.some(current => current.id === item.id)) continue;
              return { status: 'failed', items: [], attachments: [], ids: [] };
            }
          }

          latest = items.find(current => current.id === item.id);
          if (!latest) continue;
          if (latest.status === 'failed' && !retryFailed) {
            return { status: 'failed', items: [], attachments: [], ids: [] };
          }

          const scope = expectedScope ?? latest.uploadScope;
          items = items.map(current => current.id === latest!.id
            ? { ...current, status: 'uploading', attachment: undefined, error: undefined, uploadScope: scope }
            : current);
          emit();
          activePromise = startUpload(latest, scope);
          try {
            const outcome = await awaitWithSignal(activePromise, prepareOptions?.signal);
            if (outcome.aborted || disposed) {
              return { status: 'aborted', items: [], attachments: [], ids: [] };
            }
            const updated = items.find(current => current.id === item.id);
            if (!updated) continue;
            resolvedItems.push(updated);
            resolvedAttachments.push(outcome.value.attachment);
            resolvedIds.push(updated.id);
          } catch {
            if (disposed || prepareOptions?.signal?.aborted) {
              return { status: 'aborted', items: [], attachments: [], ids: [] };
            }
            if (!items.some(current => current.id === item.id)) continue;
            return { status: 'failed', items: [], attachments: [], ids: [] };
          }
        }

        return {
          status: 'ready',
          items: resolvedItems,
          attachments: resolvedAttachments,
          ids: resolvedIds,
        };
      } finally {
        waitCount = Math.max(0, waitCount - 1);
        if (!disposed) emit();
      }
    },
    markSent(ids) {
      if (!ids.length) return;
      const sent = new Set(ids);
      let changed = false;
      const remaining: BotDraftAttachment<TMeta>[] = [];
      for (const item of items) {
        if (sent.has(item.id)) {
          abortEntry(item.id);
          revokeUrl(item.previewUrl);
          changed = true;
        } else {
          remaining.push(item);
        }
      }
      if (!changed) return;
      items = remaining;
      emit();
    },
    clear() {
      for (const id of [...controllers.keys()]) abortEntry(id);
      for (const url of [...ownedPreviews]) revokeUrl(url);
      if (!items.length) return;
      items = [];
      emit();
    },
    dispose() {
      disposed = true;
      for (const id of [...controllers.keys()]) abortEntry(id);
      for (const url of [...ownedPreviews]) revokeUrl(url);
      items = [];
      listeners.clear();
    },
  };
}

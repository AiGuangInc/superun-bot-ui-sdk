import type { BotClientCacheOptions, BotEventCache, CachedFeedMeta } from './cache.js';
import { BotSdkError, sdkError } from './errors.js';
import {
  createBotMediaPreviewLoader, createMemoryBotMediaCache,
  type BotMediaPreviewCache, type BotMediaPreviewLoader, type CachedMediaPreview,
} from './media-cache.js';
import { fetchSignedOssFile } from './oss-upload.js';
import { EMPTY_SUGGESTIONS, extractLatestSuggestions, extractUserAnchor, MessageProjection } from './projection.js';
import type {
  BotActivityState, BotArchivedConversation, BotArchivedGroupConversations, BotConnectorCard, BotConnectorFinishOptions, BotConversation,
  BotConversationCreateOptions, BotEvent, BotEventConnection,
  BotFileDownloadUrl, BotFileDownloadUrlOptions, BotGroupDelivery,
  BotGroupMessageInput, BotGroupSendOptions, BotGroupSessionStatus, BotMessage, BotMessageAnchor, BotMessageInput,
  BotPage, BotQuestionAnswerOptions, BotSubagentInfo, BotSuggestion, BotTransport,
  ConversationRequestOptions, EventPageOptions, PageOptions, RequestOptions, StreamOptions,
} from './types.js';

export interface ConversationSnapshot {
  readonly conversation: BotConversation | null;
  readonly messages: readonly BotMessage[];
  readonly suggestions: readonly BotSuggestion[];
  readonly anchors: readonly BotMessageAnchor[];
  readonly sessionStatus: string | null;
  readonly stopReason: BotEvent['stop_reason'];
  readonly subagentStatus: string | null;
  readonly subagents: readonly BotSubagentInfo[];
  readonly botStatuses: Readonly<Record<string, BotGroupSessionStatus>>;
  readonly connection: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
  readonly history: 'idle' | 'loading' | 'ready' | 'failed';
  readonly hasOlderHistory: boolean;
  readonly loadingOlderHistory: boolean;
  readonly olderHistoryError: BotSdkError | null;
  readonly hasNewerHistory: boolean;
  readonly loadingNewerHistory: boolean;
  readonly sending: boolean;
  readonly error: BotSdkError | null;
}

export interface BotClientOptions {
  transport: BotTransport;
  reconnect?: { minDelayMs?: number; maxDelayMs?: number; jitter?: number };
  cache?: BotEventCache;
  cacheOptions?: BotClientCacheOptions;
  mediaCache?: BotMediaPreviewCache | false;
}

export function isBotSessionRunning(status: string | null | undefined, stopReason?: BotEvent['stop_reason']): boolean {
  return ['running', 'rescheduling'].includes(status ?? '') || stopReason?.type === 'requires_action';
}

export function isBotSubagentRunning(status: string | null | undefined): boolean {
  return status === 'running' || status === 'rescheduling';
}

export function getBotActivityState(
  status: string | null | undefined,
  stopReason?: BotEvent['stop_reason'],
  subagentStatus?: string | null,
): BotActivityState {
  if (isBotSessionRunning(status, stopReason)) return 'session';
  if (isBotSubagentRunning(subagentStatus)) return 'subagent';
  return 'idle';
}

const EMPTY_SUBAGENTS: readonly BotSubagentInfo[] = Object.freeze([]);
const PRIMARY_THREAD_ID = 'sthr_primary';
const RAW_THREAD_STATUSES: Readonly<Record<string, string>> = {
  'session.thread_status_running': 'running',
  'session.thread_status_rescheduled': 'rescheduling',
  'session.thread_status_idle': 'idle',
  'session.thread_status_terminated': 'terminated',
};

function normalizeSubagents(value: unknown): readonly BotSubagentInfo[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_SUBAGENTS;
  const items: BotSubagentInfo[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const threadId = typeof raw.thread_id === 'string' && raw.thread_id ? raw.thread_id : '';
    const status = typeof raw.status === 'string' && raw.status ? raw.status : '';
    if (!threadId || !status) continue;
    const agentName = typeof raw.agent_name === 'string' && raw.agent_name ? raw.agent_name : undefined;
    items.push(Object.freeze({ thread_id: threadId, status, ...(agentName ? { agent_name: agentName } : {}) }));
  }
  return items.length ? Object.freeze(items) : EMPTY_SUBAGENTS;
}

function summarizeSubagentStatus(subagents: readonly BotSubagentInfo[], explicit?: unknown): string {
  if (typeof explicit === 'string' && explicit) return explicit;
  if (subagents.some(item => item.status === 'running')) return 'running';
  if (subagents.some(item => item.status === 'rescheduling')) return 'rescheduling';
  return 'idle';
}

function computeSnapshotSuggestions(snapshot: Omit<ConversationSnapshot, 'suggestions'>): readonly BotSuggestion[] {
  if (
    snapshot.hasNewerHistory ||
    snapshot.sending ||
    isBotSessionRunning(snapshot.sessionStatus, snapshot.stopReason) ||
    isBotSubagentRunning(snapshot.subagentStatus)
  ) {
    return EMPTY_SUGGESTIONS;
  }
  for (const state of Object.values(snapshot.botStatuses)) {
    if (getBotActivityState(state?.status, state?.stopReason, state?.subagentStatus) !== 'idle') {
      return EMPTY_SUGGESTIONS;
    }
  }
  return extractLatestSuggestions(snapshot.messages);
}

export const EMPTY_CONVERSATION: ConversationSnapshot = Object.freeze({
  conversation: null, messages: Object.freeze([]), suggestions: EMPTY_SUGGESTIONS, anchors: Object.freeze([]),
  sessionStatus: null, stopReason: undefined,
  subagentStatus: null, subagents: EMPTY_SUBAGENTS,
  botStatuses: Object.freeze({}),
  connection: 'idle', history: 'idle', sending: false, error: null,
  hasOlderHistory: false, loadingOlderHistory: false, olderHistoryError: null,
  hasNewerHistory: false, loadingNewerHistory: false,
});

const HISTORY_PAGE_SIZE = 30;
const MAX_INCREMENTAL_PAGES = 5;
const DEFAULT_MAX_BACKFILL_PAGES = 10;
const DEFAULT_BACKFILL_DELAY_MS = 180;
const DEFAULT_MAX_MOUNTED_MESSAGES = 120;
const LIVE_CACHE_FLUSH_MS = 120;
const CHAT_TYPES = new Set([
  'user.message', 'bot.message', 'bot.connector', 'bot.question',
]);
const TRANSIENT_TYPES = new Set(['event_start', 'event_delta', 'event_stop', 'bot.message_preview']);

function parseBeSeq(id: string | undefined): bigint | undefined {
  return typeof id === 'string' && /^be_\d+$/.test(id) ? BigInt(id.slice(3)) : undefined;
}

interface EventFeed {
  readonly botId?: string;
  readonly feedKey: string;
  readonly conversationId?: string;
  readonly groupId?: string;
  readonly cursorPrefix?: 'be_' | 'ge_';
  readonly readConversation?: (options: RequestOptions) => Promise<BotConversation>;
  read(options: EventPageOptions): Promise<BotPage<BotEvent>>;
  open(options: StreamOptions): Promise<BotEventConnection>;
}

interface WindowState {
  projection: MessageProjection;
  minSeq: number;
  maxSeq: number;
}

class EventFeedClient {
  private snapshot: ConversationSnapshot = EMPTY_CONVERSATION;
  private listeners = new Set<() => void>();
  private eventListeners = new Set<(event: BotEvent) => void>();
  private projection = new MessageProjection();
  private seen = new Set<string>();
  private consumers = 0;
  private generation = 0;
  private abort: AbortController | null = null;
  private disposed = false;
  private inFlight = 0;
  private statusTime = -Infinity;
  private rawSubagentThreads = new Map<string, { status: string; agent_name?: string; time: number }>();
  private checkpoint: { id: string; time: number } | undefined;
  private historyInitialized = false;
  private networkSynced = false;
  private hydrated = false;
  private olderPage: string | null = null;
  private visitedOlderPages = new Set<string>();
  private olderRequest: AbortController | null = null;
  private newerLoading = false;
  private cacheMeta: CachedFeedMeta | null = null;
  private tailMinSeq: number | undefined;
  private windowState: WindowState | null = null;
  private pendingCacheEvents: BotEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheQueue: Promise<void> = Promise.resolve();
  private olderFetchInFlight: Promise<BotEvent[] | null> | null = null;
  private clearPreviewsAtCursor: string | null = null;

  constructor(
    private readonly options: BotClientOptions,
    private readonly feed: EventFeed,
  ) {}

  getSnapshot = (): ConversationSnapshot => this.snapshot;
  getServerSnapshot = (): ConversationSnapshot => EMPTY_CONVERSATION;

  subscribe = (listener: () => void): (() => void) => {
    this.assertActive();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Observe native events without retaining a second, unbounded event history in the SDK. */
  onEvent(listener: (event: BotEvent) => void): () => void {
    this.assertActive();
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  /** Each consumer releases its own lease. Releasing the last lease only closes the connection. */
  connect(): () => void {
    this.assertActive();
    this.consumers++;
    if (this.consumers === 1) this.restart();
    let released = false;
    return () => {
      if (released || this.disposed) return;
      released = true;
      if (--this.consumers === 0) {
        this.generation++;
        this.abort?.abort();
        this.abort = null;
        this.olderRequest?.abort();
        this.olderRequest = null;
        void this.flushCacheNow();
        this.update({ connection: 'idle', loadingOlderHistory: false, loadingNewerHistory: false });
      }
    };
  }

  retryConnection = (): void => {
    this.assertActive();
    if (this.consumers > 0) this.restart();
  };

  loadOlderHistory = async (): Promise<void> => {
    this.assertActive();
    if (this.olderRequest || !this.consumers) return;
    const activeMinSeq = this.windowState ? this.windowState.minSeq : this.tailMinSeq;
    const hasLocalOlder = Boolean(this.options.cache && this.cacheMeta && activeMinSeq !== undefined && activeMinSeq > this.cacheMeta.minSeq);
    if (!hasLocalOlder && !this.olderPage) return;

    const ctl = new AbortController();
    this.olderRequest = ctl;
    this.update({ loadingOlderHistory: true, olderHistoryError: null });
    try {
      if (hasLocalOlder && activeMinSeq !== undefined) {
        await this.flushCacheNow();
        if (ctl.signal.aborted) return;
        const local = await this.enqueueCacheOp(cache =>
          cache.readSlice(this.feed.feedKey, { beforeSeq: activeMinSeq, limit: HISTORY_PAGE_SIZE }),
        );
        if (ctl.signal.aborted) return;
        if (local?.slice && local.slice.events.length > 0) {
          this.cacheMeta = local.meta;
          this.applyOlderSlice(local.slice.events, local.slice.minSeq);
          return;
        }
      }

      if (!this.olderPage) {
        this.update({ hasOlderHistory: this.computeHasOlderHistory() });
        return;
      }

      const fetched = await this.fetchNextOlderPage(ctl.signal, true);
      if (ctl.signal.aborted || !fetched) return;

      if (this.windowState && this.options.cache && this.cacheMeta) {
        const local = await this.enqueueCacheOp(cache =>
          cache.readSlice(this.feed.feedKey, { beforeSeq: this.windowState!.minSeq, limit: HISTORY_PAGE_SIZE }),
        );
        if (!ctl.signal.aborted && local?.slice) {
          this.cacheMeta = local.meta;
          this.applyOlderSlice(local.slice.events, local.slice.minSeq);
        }
        return;
      }

      const events: BotEvent[] = [];
      for (const input of fetched) {
        const event = this.accept(input);
        if (event) events.push(event);
      }
      if (this.cacheMeta) this.tailMinSeq = this.cacheMeta.minSeq;
      const changed = this.projection.prepend(events.filter(event => this.projects(event)));
      this.update({
        hasOlderHistory: this.computeHasOlderHistory(),
        ...(!this.windowState && changed ? { messages: this.projection.snapshot() } : {}),
      });
      for (const event of events) for (const listener of this.eventListeners) listener(event);
    } catch (error) {
      if (!ctl.signal.aborted) this.update({ olderHistoryError: sdkError(error, 'listEvents') });
    } finally {
      if (this.olderRequest === ctl) {
        this.olderRequest = null;
        this.update({ loadingOlderHistory: false });
      }
    }
  };

  loadNewerHistory = async (): Promise<void> => {
    this.assertActive();
    if (!this.windowState || !this.options.cache || this.newerLoading || !this.consumers) return;
    this.newerLoading = true;
    this.update({ loadingNewerHistory: true });
    try {
      await this.flushCacheNow();
      if (this.disposed || !this.windowState) return;
      const currentWindow = this.windowState;
      const result = await this.enqueueCacheOp(cache =>
        cache.readSlice(this.feed.feedKey, { afterSeq: currentWindow.maxSeq, limit: 40 }),
      );
      if (this.disposed || this.windowState !== currentWindow || !result) return;
      this.cacheMeta = result.meta;
      if (!result.slice || result.slice.maxSeq >= result.meta.maxSeq) {
        await this.restoreTailWithFloor(currentWindow.minSeq);
        return;
      }
      for (const event of result.slice.events) {
        if (this.projects(event)) currentWindow.projection.apply(event);
      }
      currentWindow.projection.applyConnectorUpdates(result.meta.connectorCards);
      currentWindow.maxSeq = result.slice.maxSeq;
      this.update({
        messages: currentWindow.projection.snapshot(),
        hasNewerHistory: currentWindow.maxSeq < result.meta.maxSeq,
        hasOlderHistory: this.computeHasOlderHistory(),
      });
    } finally {
      this.newerLoading = false;
      if (!this.disposed) this.update({ loadingNewerHistory: false });
    }
  };

  jumpToMessage = async (messageId: string): Promise<boolean> => {
    this.assertActive();
    if (!messageId) return false;
    if (this.snapshot.messages.some(message => message.id === messageId)) return true;
    if (!this.options.cache) return false;

    await this.flushCacheNow();
    if (this.disposed) return false;
    if (this.snapshot.messages.some(message => message.id === messageId)) return true;

    const result = await this.enqueueCacheOp(cache =>
      cache.readSlice(this.feed.feedKey, { aroundMessageId: messageId, beforeCount: 25, afterCount: 45 }),
    );
    if (this.disposed || !result?.slice) return false;
    this.cacheMeta = result.meta;
    const maxMounted = Math.max(30, this.options.cacheOptions?.maxMountedMessages ?? DEFAULT_MAX_MOUNTED_MESSAGES);

    if (!this.windowState && this.tailMinSeq !== undefined) {
      const gapCount = this.tailMinSeq - result.slice.minSeq;
      if (gapCount > 0 && gapCount <= 90 && this.projection.snapshot().length + gapCount <= maxMounted) {
        const bridge = await this.enqueueCacheOp(cache =>
          cache.readSlice(this.feed.feedKey, { beforeSeq: this.tailMinSeq, limit: gapCount }),
        );
        if (this.disposed) return false;
        if (bridge?.slice) {
          this.cacheMeta = bridge.meta;
          this.applyOlderSlice(bridge.slice.events, bridge.slice.minSeq);
          if (this.snapshot.messages.some(message => message.id === messageId)) return true;
        }
      }
    }

    if (result.slice.maxSeq >= result.meta.maxSeq) {
      await this.restoreTailWithFloor(result.slice.minSeq);
      return this.snapshot.messages.some(message => message.id === messageId);
    }

    const winProj = new MessageProjection();
    winProj.seedAnswered(result.meta.answeredQuestionIds);
    for (const event of result.slice.events) {
      if (this.projects(event)) winProj.apply(event);
    }
    winProj.applyConnectorUpdates(result.meta.connectorCards);
    this.windowState = {
      projection: winProj,
      minSeq: result.slice.minSeq,
      maxSeq: result.slice.maxSeq,
    };
    this.update({
      messages: winProj.snapshot(),
      hasNewerHistory: result.slice.maxSeq < result.meta.maxSeq,
      hasOlderHistory: this.computeHasOlderHistory(),
    });
    return this.snapshot.messages.some(message => message.id === messageId);
  };

  jumpToLatest = (): void => {
    this.assertActive();
    if (!this.windowState) return;
    this.windowState = null;
    this.newerLoading = false;
    this.update({
      messages: this.projection.snapshot(),
      hasNewerHistory: false,
      loadingNewerHistory: false,
      hasOlderHistory: this.computeHasOlderHistory(),
    });
  };

  dispose(): void {
    if (this.disposed) return;
    this.generation++;
    this.abort?.abort();
    this.abort = null;
    this.olderRequest?.abort();
    this.olderRequest = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    void this.flushCacheNow();
    this.consumers = 0;
    this.windowState = null;
    this.update({ connection: 'idle' });
    this.disposed = true;
    this.listeners.clear();
    this.eventListeners.clear();
  }

  protected async write<T extends BotPage<BotEvent>>(operation: string, submit: () => Promise<T>, project = false): Promise<T> {
    this.assertActive();
    this.inFlight++;
    this.update({ sending: true, error: null });
    try {
      const page = await submit();
      if (!this.disposed && project) {
        for (const event of page.data) this.emit(event);
      }
      return page;
    } catch (cause) {
      const error = cause instanceof BotSdkError ? cause : new BotSdkError('The write outcome is unknown', {
        operation, outcome: 'unknown', cause,
      });
      this.update({ error });
      throw error;
    } finally {
      this.inFlight--;
      this.update({ sending: this.inFlight > 0 });
    }
  }

  private applyOlderSlice(sliceEvents: readonly BotEvent[], sliceMinSeq: number) {
    if (this.windowState) {
      const projected = sliceEvents.filter(event => event.type !== 'user.interrupt' && this.projects(event));
      const changed = this.windowState.projection.prepend(projected);
      if (this.cacheMeta) this.windowState.projection.applyConnectorUpdates(this.cacheMeta.connectorCards);
      this.windowState.minSeq = Math.min(this.windowState.minSeq, sliceMinSeq);
      this.update({
        hasOlderHistory: this.computeHasOlderHistory(),
        ...(changed ? { messages: this.windowState.projection.snapshot() } : {}),
      });
      return;
    }

    const events: BotEvent[] = [];
    for (const input of sliceEvents) {
      const event = this.accept(input);
      if (event) events.push(event);
    }
    this.tailMinSeq = this.tailMinSeq === undefined ? sliceMinSeq : Math.min(this.tailMinSeq, sliceMinSeq);
    const changed = this.projection.prepend(events.filter(event => this.projects(event)));
    if (this.cacheMeta) this.projection.applyConnectorUpdates(this.cacheMeta.connectorCards);
    this.update({
      hasOlderHistory: this.computeHasOlderHistory(),
      ...(changed ? { messages: this.projection.snapshot() } : {}),
    });
    for (const event of events) for (const listener of this.eventListeners) listener(event);
  }

  private async restoreTailWithFloor(desiredMinSeq: number) {
    const maxMounted = Math.max(30, this.options.cacheOptions?.maxMountedMessages ?? DEFAULT_MAX_MOUNTED_MESSAGES);
    if (this.options.cache && this.tailMinSeq !== undefined && desiredMinSeq < this.tailMinSeq) {
      const count = Math.min(this.tailMinSeq - desiredMinSeq, Math.max(0, maxMounted - this.projection.snapshot().length));
      if (count > 0) {
        const bridge = await this.enqueueCacheOp(cache =>
          cache.readSlice(this.feed.feedKey, { beforeSeq: this.tailMinSeq, limit: count }),
        );
        if (!this.disposed && bridge?.slice) {
          this.cacheMeta = bridge.meta;
          const accepted: BotEvent[] = [];
          for (const input of bridge.slice.events) {
            const ev = this.accept(input);
            if (ev) accepted.push(ev);
          }
          this.tailMinSeq = Math.min(this.tailMinSeq, bridge.slice.minSeq);
          this.projection.prepend(accepted.filter(ev => this.projects(ev)));
          if (this.cacheMeta) this.projection.applyConnectorUpdates(this.cacheMeta.connectorCards);
          for (const ev of accepted) for (const listener of this.eventListeners) listener(ev);
        }
      }
    }
    this.windowState = null;
    this.update({
      messages: this.projection.snapshot(),
      hasNewerHistory: false,
      hasOlderHistory: this.computeHasOlderHistory(),
    });
  }

  private computeHasOlderHistory(): boolean {
    if (this.windowState) {
      return Boolean((this.cacheMeta && this.windowState.minSeq > this.cacheMeta.minSeq) || this.olderPage);
    }
    return Boolean(
      (this.cacheMeta && this.tailMinSeq !== undefined && this.tailMinSeq > this.cacheMeta.minSeq) || this.olderPage,
    );
  }

  private enqueueCacheOp<T>(fn: (cache: BotEventCache) => Promise<T>): Promise<T | null> {
    const cache = this.options.cache;
    if (!cache) return Promise.resolve(null);
    const next = this.cacheQueue.then(() => fn(cache));
    this.cacheQueue = next.then(() => undefined, () => undefined);
    return next.catch(() => null);
  }

  private scheduleLiveCacheFlush(event: BotEvent) {
    if (!this.options.cache || !event.id || TRANSIENT_TYPES.has(event.type)) return;
    this.pendingCacheEvents.push(event);
    if (this.flushTimer || this.disposed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushCacheNow();
    }, LIVE_CACHE_FLUSH_MS);
  }

  private async flushCacheNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.options.cache || this.pendingCacheEvents.length === 0) return;
    const batch = this.pendingCacheEvents.splice(0, this.pendingCacheEvents.length);
    const saved = await this.enqueueCacheOp(cache =>
      cache.appendEvents(this.feed.feedKey, batch, {
        newestCursor: this.checkpoint?.id,
        newestTime: this.checkpoint?.time,
      }),
    );
    if (!this.disposed && saved) {
      this.cacheMeta = saved.meta;
      if (this.tailMinSeq === undefined && saved.meta.maxSeq >= saved.meta.minSeq) {
        this.tailMinSeq = saved.meta.minSeq;
      }
      this.update({
        anchors: saved.anchors,
        hasOlderHistory: this.computeHasOlderHistory(),
      });
    }
  }

  private async hydrateFromCache(signal: AbortSignal): Promise<void> {
    if (this.hydrated || !this.options.cache) return;
    this.hydrated = true;
    const cached = await this.enqueueCacheOp(cache => cache.hydrate(this.feed.feedKey, { tailLimit: 60 }));
    if (!cached || signal.aborted || this.disposed) return;
    this.cacheMeta = cached.meta;
    if (cached.meta.olderPage !== undefined) this.olderPage = cached.meta.olderPage;
    if (cached.tail.events.length > 0) {
      this.tailMinSeq = cached.tail.minSeq;
      this.projection.seedAnswered(cached.meta.answeredQuestionIds);
      for (const raw of cached.tail.events) {
        const event = this.accept(raw, undefined, false);
        if (!event) continue;
        if (this.projects(event)) this.projection.apply(event);
        this.applyCachedStatus(event);
      }
      this.projection.applyConnectorUpdates(cached.meta.connectorCards);
    }
    if (cached.meta.newestCursor) {
      this.checkpoint = { id: cached.meta.newestCursor, time: cached.meta.newestTime ?? NaN };
      this.historyInitialized = true;
    }
    this.update({
      messages: this.projection.snapshot(),
      anchors: cached.anchors,
      hasOlderHistory: this.computeHasOlderHistory(),
    });
  }

  private applyRawThreadStatus(event: BotEvent): Partial<ConversationSnapshot> | undefined {
    if (!this.feed.conversationId || this.feed.cursorPrefix) return undefined;
    const threadId = typeof event.session_thread_id === 'string' && event.session_thread_id ? event.session_thread_id : '';
    if (!threadId || threadId === PRIMARY_THREAD_ID) return undefined;
    if (event.thread_kind === 'advisor' || event.agent_name === 'advisor') return undefined;
    const threadStatus = event.type === 'session.thread_created'
      ? (typeof event.status === 'string' && event.status ? event.status : 'idle')
      : RAW_THREAD_STATUSES[event.type];
    if (!threadStatus) return undefined;
    if (event.type === 'session.thread_created' && !event.parent_thread_id) return undefined;
    const time = event.processed_at ? Date.parse(event.processed_at) : NaN;
    const previous = this.rawSubagentThreads.get(threadId);
    if (previous && Number.isFinite(time) && Number.isFinite(previous.time) && time < previous.time) return undefined;
    const agentName = typeof event.agent_name === 'string' && event.agent_name ? event.agent_name : previous?.agent_name;
    this.rawSubagentThreads.set(threadId, {
      status: threadStatus,
      ...(agentName ? { agent_name: agentName } : {}),
      time: Number.isFinite(time) ? time : (previous?.time ?? NaN),
    });
    const active: BotSubagentInfo[] = [];
    for (const [id, entry] of this.rawSubagentThreads) {
      if (!isBotSubagentRunning(entry.status)) continue;
      active.push(Object.freeze({ thread_id: id, status: entry.status, ...(entry.agent_name ? { agent_name: entry.agent_name } : {}) }));
    }
    const subagents = active.length ? Object.freeze(active) : EMPTY_SUBAGENTS;
    return { subagentStatus: summarizeSubagentStatus(subagents), subagents };
  }

  private applyCachedStatus(event: BotEvent) {
    if (this.feed.cursorPrefix === 'ge_' && typeof event.bot_id === 'string' && typeof event.conversation_id === 'string') {
      const existing = this.snapshot.botStatuses[event.bot_id];
      if (existing && !existing.conversationId) {
        this.update({
          botStatuses: Object.freeze({
            ...this.snapshot.botStatuses,
            [event.bot_id]: Object.freeze({ ...existing, conversationId: event.conversation_id }),
          }),
        });
      }
    }
    const statuses: Record<string, string> = {
      'session.status_running': 'running', 'session.status_rescheduled': 'rescheduling',
      'session.status_idle': 'idle', 'session.status_terminated': 'terminated',
    };
    const status = this.feed.conversationId ? statuses[event.type] : undefined;
    if (status) {
      const time = event.processed_at ? Date.parse(event.processed_at) : NaN;
      if (!Number.isFinite(time) || time >= this.statusTime) {
        if (Number.isFinite(time)) this.statusTime = time;
        if (status === 'terminated') this.rawSubagentThreads.clear();
        this.update({
          sessionStatus: status,
          stopReason: event.stop_reason,
          ...(status === 'terminated' ? { subagentStatus: 'idle', subagents: EMPTY_SUBAGENTS } : {}),
          ...(this.snapshot.conversation ? { conversation: { ...this.snapshot.conversation, status } } : {}),
        });
      }
    } else {
      const threadPatch = this.applyRawThreadStatus(event);
      if (threadPatch) this.update(threadPatch);
    }
  }

  private normalizeOlderEvent(input: BotEvent): BotEvent | undefined {
    if (TRANSIENT_TYPES.has(input.type)) return undefined;
    if (this.feed.cursorPrefix === 'be_' && (!CHAT_TYPES.has(input.type) ||
        (input.type === 'user.message' && typeof input.message_id !== 'string'))) return undefined;
    if (typeof input.id !== 'string' || !input.id) return undefined;
    return input;
  }

  private fetchNextOlderPage(signal: AbortSignal, throwOnError: boolean): Promise<BotEvent[] | null> {
    if (this.olderFetchInFlight) {
      return throwOnError ? this.olderFetchInFlight : this.olderFetchInFlight.catch(() => null);
    }
    const page = this.olderPage;
    if (!page) return Promise.resolve(null);
    const task = (async (): Promise<BotEvent[] | null> => {
      const result = await this.readEvents({ order: 'desc', page, signal });
      if (signal.aborted || this.disposed) return null;
      const next = result.next_page ?? null;
      if (next && (next === page || this.visitedOlderPages.has(next))) throw repeatedPage();
      this.visitedOlderPages.add(page);
      this.olderPage = next;
      const chronological = [...result.data].reverse();
      if (this.options.cache) {
        const durable = chronological.map(ev => this.normalizeOlderEvent(ev)).filter((ev): ev is BotEvent => Boolean(ev));
        const saved = await this.enqueueCacheOp(cache =>
          cache.prependEvents(this.feed.feedKey, durable, {
            olderPage: next,
            reachedBeginning: !next,
          }),
        );
        if (!this.disposed && saved) {
          this.cacheMeta = saved.meta;
          this.update({
            anchors: saved.anchors,
            hasOlderHistory: this.computeHasOlderHistory(),
          });
        }
      }
      return chronological;
    })();
    const inFlight = task.finally(() => {
      if (this.olderFetchInFlight === inFlight) this.olderFetchInFlight = null;
    });
    this.olderFetchInFlight = inFlight;
    return throwOnError ? inFlight : inFlight.catch(() => null);
  }

  private startBackfill(signal: AbortSignal) {
    if (!this.options.cache) return;
    const maxPages = this.options.cacheOptions?.maxBackfillPages ?? DEFAULT_MAX_BACKFILL_PAGES;
    if (maxPages <= 0 || !this.olderPage || this.cacheMeta?.reachedBeginning) return;
    const delayMs = Math.max(0, this.options.cacheOptions?.backfillDelayMs ?? DEFAULT_BACKFILL_DELAY_MS);
    void (async () => {
      for (let i = 0; i < maxPages; i++) {
        if (signal.aborted || this.disposed || !this.olderPage || this.cacheMeta?.reachedBeginning) return;
        if (delayMs > 0) await wait(delayMs, signal);
        if (signal.aborted || this.disposed || !this.olderPage || this.cacheMeta?.reachedBeginning) return;
        const page = await this.fetchNextOlderPage(signal, false);
        if (!page) return;
      }
    })();
  }

  private restart() {
    this.generation++;
    this.abort?.abort();
    const ctl = new AbortController();
    this.abort = ctl;
    void this.run(this.generation, ctl);
  }

  private async run(generation: number, lifetime: AbortController): Promise<void> {
    let attempt = 0;
    const active = () => !this.disposed && this.consumers > 0 && this.generation === generation;
    while (active()) {
      this.update({ connection: this.snapshot.history === 'idle' ? 'connecting' : 'reconnecting', error: null });
      const ctl = new AbortController();
      let connection: BotEventConnection | undefined;
      let closed = false;
      const close = async () => {
        if (!connection || closed) return;
        closed = true;
        try { await connection.close(); } catch { /* Preserve the original stream or history error. */ }
      };
      const abort = () => { ctl.abort(); void close(); };
      lifetime.signal.addEventListener('abort', abort, { once: true });
      if (lifetime.signal.aborted) ctl.abort();
      let error: BotSdkError | undefined;
      let caughtUp = false;
      let connectedAt = 0;
      try {
        await this.hydrateFromCache(ctl.signal);
        if (!active()) return;
        const initialGroup = this.feed.cursorPrefix === 'ge_' && !this.networkSynced;
        if (initialGroup) {
          // Resume immediately after the page watermark, including an empty group.
          this.update({ history: 'loading' });
          await this.syncHistory(ctl.signal);
          if (!active()) return;
          this.checkpoint ??= { id: 'ge_0', time: NaN };
        }
        connection = await this.feed.open({
          signal: ctl.signal, lastEventId: this.checkpoint?.id,
        });
        if (!active()) return;
        if (this.feed.readConversation) {
          const conversation = await this.feed.readConversation({ signal: ctl.signal });
          if (!active()) return;
          const terminated = conversation.status === 'terminated';
          const subagents = terminated ? EMPTY_SUBAGENTS : normalizeSubagents(conversation.subagents);
          const subagentPatch: Partial<ConversationSnapshot> = terminated
            ? { subagentStatus: 'idle', subagents: EMPTY_SUBAGENTS }
            : (conversation.subagent_status !== undefined || conversation.subagents !== undefined)
              ? { subagentStatus: summarizeSubagentStatus(subagents, conversation.subagent_status), subagents }
              : {};
          if (terminated) {
            this.rawSubagentThreads.clear();
          } else if (conversation.subagent_status !== undefined || conversation.subagents !== undefined) {
            this.rawSubagentThreads.clear();
            for (const item of subagents) {
              this.rawSubagentThreads.set(item.thread_id, {
                status: item.status,
                ...(item.agent_name ? { agent_name: item.agent_name } : {}),
                time: NaN,
              });
            }
          }
          this.update({ conversation, sessionStatus: conversation.status ?? null, ...subagentPatch, history: 'loading' });
        } else if (!initialGroup) {
          this.update({ history: 'loading' });
        }
        if (!initialGroup) await this.syncHistory(ctl.signal);
        if (!active()) return;
        this.clearPreviewsAtCursor = null;
        const clearedStalePreviews = this.projection.clearPreviews();
        caughtUp = true;
        this.networkSynced = true;
        connectedAt = Date.now();
        this.update({
          history: 'ready',
          connection: 'connected',
          error: null,
          ...(!this.windowState && clearedStalePreviews ? { messages: this.projection.snapshot() } : {}),
        });
        this.startBackfill(ctl.signal);
        await connection.consume((event, id) => { if (active()) this.emit(event, id, 'stream'); });
      } catch (cause) {
        if (!active()) return;
        error = sdkError(cause, 'stream', true);
      } finally {
        lifetime.signal.removeEventListener('abort', abort);
        ctl.abort();
        await this.flushCacheNow();
        await close();
      }
      if (!active()) return;
      if (error && !error.retryable) {
        this.update({ connection: 'failed', ...(caughtUp ? {} : { history: 'failed' }), error });
        return;
      }
      this.update({ connection: 'reconnecting', ...(caughtUp ? {} : { history: 'failed' }), error: error ?? null });
      if (connectedAt && Date.now() - connectedAt >= 10_000) attempt = 0;
      const min = this.options.reconnect?.minDelayMs ?? 500;
      const max = this.options.reconnect?.maxDelayMs ?? 15_000;
      const jitter = this.options.reconnect?.jitter ?? 0.3;
      const delay = Math.min(max, min * 2 ** Math.min(attempt++, 20)) * (1 + (Math.random() * 2 - 1) * jitter);
      await wait(Math.max(0, delay), lifetime.signal);
    }
  }

  private readEvents(options: EventPageOptions) {
    return this.feed.read({ limit: HISTORY_PAGE_SIZE, ...options });
  }

  private async syncHistory(signal: AbortSignal) {
    if (!this.historyInitialized || !this.checkpoint) {
      const result = await this.readEvents({ order: 'desc', signal });
      if (signal.aborted) return;
      if (!this.historyInitialized || this.seen.size === 0) {
        this.olderPage = result.next_page ?? null;
        this.update({ hasOlderHistory: this.computeHasOlderHistory() });
      }
      const chronological = [...result.data].reverse();
      const accepted: BotEvent[] = [];
      for (const event of chronological) {
        const emitted = this.emit(event, undefined, 'sync');
        if (emitted) accepted.push(emitted);
      }
      if (this.options.cache) {
        const saved = await this.enqueueCacheOp(cache =>
          cache.appendEvents(this.feed.feedKey, accepted, {
            newestCursor: this.checkpoint?.id,
            newestTime: this.checkpoint?.time,
            olderPage: this.olderPage,
            reachedBeginning: !this.olderPage,
          }),
        );
        if (!signal.aborted && !this.disposed && saved) {
          this.cacheMeta = saved.meta;
          if (this.tailMinSeq === undefined && saved.meta.maxSeq >= saved.meta.minSeq) {
            this.tailMinSeq = saved.meta.minSeq;
          }
          this.update({
            anchors: saved.anchors,
            hasOlderHistory: this.computeHasOlderHistory(),
          });
        }
      }
      this.historyInitialized = true;
      return;
    }

    const after = this.checkpoint.id;
    const visited = new Set<string>();
    const pages: BotEvent[][] = [];
    let page: string | undefined;
    do {
      const result = await this.readEvents({ order: 'asc', ...(page ? { page } : { after }), signal });
      if (signal.aborted) return;
      pages.push(result.data);
      page = result.next_page ?? undefined;
      if (page && visited.has(page)) throw repeatedPage();
      if (page) visited.add(page);
      if (this.options.cache && page && pages.length >= MAX_INCREMENTAL_PAGES) {
        await this.resetAfterLargeGap(signal);
        return;
      }
    } while (page);

    const accepted: BotEvent[] = [];
    for (const batch of pages) {
      for (const event of batch) {
        const emitted = this.emit(event, undefined, 'sync');
        if (emitted) accepted.push(emitted);
      }
    }
    if (this.options.cache && accepted.length > 0) {
      const saved = await this.enqueueCacheOp(cache =>
        cache.appendEvents(this.feed.feedKey, accepted, {
          newestCursor: this.checkpoint?.id,
          newestTime: this.checkpoint?.time,
        }),
      );
      if (!signal.aborted && !this.disposed && saved) {
        this.cacheMeta = saved.meta;
        if (this.tailMinSeq === undefined && saved.meta.maxSeq >= saved.meta.minSeq) {
          this.tailMinSeq = saved.meta.minSeq;
        }
        this.update({
          anchors: saved.anchors,
          hasOlderHistory: this.computeHasOlderHistory(),
        });
      }
    }
  }

  private async resetAfterLargeGap(signal: AbortSignal) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingCacheEvents.length = 0;
    await this.enqueueCacheOp(cache => cache.resetFeed(this.feed.feedKey));
    if (signal.aborted || this.disposed) return;
    this.cacheMeta = null;
    this.tailMinSeq = undefined;
    this.windowState = null;
    this.olderPage = null;
    this.visitedOlderPages.clear();
    this.projection = new MessageProjection();
    this.clearPreviewsAtCursor = null;
    this.seen.clear();
    this.checkpoint = undefined;
    this.historyInitialized = false;
    this.update({
      messages: Object.freeze([]),
      anchors: Object.freeze([]),
      hasNewerHistory: false,
      hasOlderHistory: false,
    });
    await this.syncHistory(signal);
  }

  private hasReachedBeCursor(targetId: string): boolean {
    if (this.seen.has(targetId)) return true;
    const seq = parseBeSeq(targetId);
    const currentSeq = this.checkpoint ? parseBeSeq(this.checkpoint.id) : undefined;
    return seq !== undefined && currentSeq !== undefined && currentSeq >= seq;
  }

  protected clearActivePreviews(): void {
    this.clearPreviewsAtCursor = null;
    const cleared = this.projection.clearPreviews();
    if (!this.windowState && cleared) {
      this.update({ messages: this.projection.snapshot() });
    }
  }

  private accept(input: BotEvent, sseId?: string, advance = false): BotEvent | undefined {
    const transient = TRANSIENT_TYPES.has(input.type);
    const prefix = this.feed.cursorPrefix;
    if (prefix === 'be_' && input.type !== 'bot.message_preview' && (!CHAT_TYPES.has(input.type) ||
        (input.type === 'user.message' && typeof input.message_id !== 'string'))) return;
    const id = input.id ?? (!transient ? sseId : undefined);
    if (!transient && id) {
      const time = advance && input.processed_at ? Date.parse(input.processed_at) : NaN;
      if (advance && prefix && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length))) {
        if (!this.checkpoint || !this.checkpoint.id.startsWith(prefix) ||
            BigInt(id.slice(prefix.length)) > BigInt(this.checkpoint.id.slice(prefix.length))) {
          this.checkpoint = { id, time };
        }
      } else if (prefix !== 'ge_' && Number.isFinite(time) && (!this.checkpoint || time > this.checkpoint.time ||
          (time === this.checkpoint.time && id > this.checkpoint.id))) this.checkpoint = { id, time };
      if (this.seen.has(id)) return;
      this.seen.add(id);
    }
    return id && !input.id ? { ...input, id } : input;
  }

  private liveConnectorTarget(event: BotEvent) {
    const { botId, conversationId, groupId } = this.feed;
    if (botId && conversationId) {
      const feed = this.feed.cursorPrefix !== 'be_' ? 'raw' as const : groupId ? 'bot' as const : undefined;
      return { botId, conversationId, groupId, ...(feed && { feed }) };
    }
    if (groupId && event.group_id === groupId && typeof event.bot_id === 'string' &&
        typeof event.conversation_id === 'string') {
      return { botId: event.bot_id, conversationId: event.conversation_id, groupId };
    }
  }

  private emit(input: BotEvent, sseId?: string, source: 'history' | 'sync' | 'stream' = 'history'): BotEvent | undefined {
    if (this.feed.cursorPrefix === 'be_' && input.type === 'user.interrupt') {
      this.clearPreviewsAtCursor = null;
      const changed = this.projection.apply(input);
      if (!this.windowState && changed) {
        this.update({ messages: this.projection.snapshot() });
      }
      return;
    }
    if (this.feed.cursorPrefix === 'be_' && input.type === 'bot.session_status') {
      if (typeof input.status !== 'string') return;
      const conversation = input.conversation as BotConversation | undefined;
      const current = conversation?.id === this.feed.conversationId ? conversation : this.snapshot.conversation;
      let cleared = false;
      if (input.status === 'terminated') {
        this.clearPreviewsAtCursor = null;
        cleared = this.projection.clearPreviews();
      } else if (input.status === 'idle') {
        const rawLastReplyId =
          (conversation as Record<string, unknown> | undefined)?.lastReplyEventId ??
          (conversation as Record<string, unknown> | undefined)?.last_reply_event_id ??
          (input as Record<string, unknown>).lastReplyEventId ??
          (input as Record<string, unknown>).last_reply_event_id;
        const lastReplyId = typeof rawLastReplyId === 'string' && rawLastReplyId ? rawLastReplyId : null;
        if (!lastReplyId || this.hasReachedBeCursor(lastReplyId)) {
          this.clearPreviewsAtCursor = null;
          cleared = this.projection.clearPreviews();
        } else {
          this.clearPreviewsAtCursor = this.projection.hasPreviews() ? lastReplyId : null;
        }
      } else if (input.status === 'running' || input.status === 'rescheduling') {
        this.clearPreviewsAtCursor = null;
      }
      this.update({
        sessionStatus: input.status,
        stopReason: input.stop_reason ?? undefined,
        ...(input.status === 'terminated' ? { subagentStatus: 'idle', subagents: EMPTY_SUBAGENTS } : {}),
        ...(!this.windowState && cleared ? { messages: this.projection.snapshot() } : {}),
        conversation: current && { ...current, status: input.status },
      });
      return;
    }
    if (this.feed.cursorPrefix === 'be_' && input.type === 'bot.subagent_status') {
      if (typeof input.status !== 'string' && !Array.isArray(input.subagents)) return;
      const subagents = normalizeSubagents(input.subagents);
      const subagentStatus = summarizeSubagentStatus(subagents, input.status);
      this.update({ subagentStatus, subagents });
      return;
    }
    if (this.feed.cursorPrefix === 'ge_' && input.type === 'bot.session_status') {
      if (typeof input.bot_id !== 'string' || !input.bot_id || typeof input.status !== 'string') return;
      if (typeof input.group_id === 'string' && this.feed.groupId && input.group_id !== this.feed.groupId) return;
      const botId = input.bot_id;
      const conversation = input.conversation as BotConversation | undefined;
      const previous = this.snapshot.botStatuses[botId];
      const conversationId =
        typeof input.conversation_id === 'string' && input.conversation_id ? input.conversation_id :
        typeof conversation?.id === 'string' && conversation.id ? conversation.id :
        previous?.conversationId ?? this.groupConversationId(botId);
      const preserveSubagents = previous?.subagentStatus !== undefined
        ? (input.status === 'terminated'
            ? { subagentStatus: 'idle', activeSubagentCount: 0, subagents: EMPTY_SUBAGENTS }
            : {
                subagentStatus: previous.subagentStatus,
                ...(previous.activeSubagentCount !== undefined ? { activeSubagentCount: previous.activeSubagentCount } : {}),
                ...(previous.subagents !== undefined ? { subagents: previous.subagents } : {}),
              })
        : {};
      const next: BotGroupSessionStatus = Object.freeze({
        botId,
        status: input.status,
        stopReason: input.stop_reason ?? undefined,
        ...(conversationId ? { conversationId } : {}),
        ...preserveSubagents,
      });
      this.update({ botStatuses: Object.freeze({ ...this.snapshot.botStatuses, [botId]: next }) });
      return;
    }
    if (this.feed.cursorPrefix === 'ge_' && input.type === 'bot.subagent_status') {
      if (typeof input.bot_id !== 'string' || !input.bot_id) return;
      if (typeof input.status !== 'string' && !Array.isArray(input.subagents)) return;
      if (typeof input.group_id === 'string' && this.feed.groupId && input.group_id !== this.feed.groupId) return;
      const botId = input.bot_id;
      const previous = this.snapshot.botStatuses[botId];
      const conversationId =
        typeof input.conversation_id === 'string' && input.conversation_id ? input.conversation_id :
        previous?.conversationId ?? this.groupConversationId(botId);
      const subagents = normalizeSubagents(input.subagents);
      const subagentStatus = summarizeSubagentStatus(subagents, input.status);
      const activeSubagentCount = typeof input.active_count === 'number' && Number.isFinite(input.active_count)
        ? Math.max(0, Math.floor(input.active_count))
        : subagents.filter(item => isBotSubagentRunning(item.status)).length;
      const next: BotGroupSessionStatus = Object.freeze({
        botId,
        status: previous?.status ?? 'idle',
        ...(previous?.stopReason !== undefined ? { stopReason: previous.stopReason } : {}),
        ...(conversationId ? { conversationId } : {}),
        subagentStatus,
        activeSubagentCount,
        subagents,
      });
      this.update({ botStatuses: Object.freeze({ ...this.snapshot.botStatuses, [botId]: next }) });
      return;
    }
    const event = this.accept(input, sseId, source !== 'history');
    if (!event) return;
    const changed = this.projects(event) && this.projection.apply(event,
      source === 'stream' && event.type === 'bot.connector' ? this.liveConnectorTarget(event) : undefined);
    let clearedDeferredPreviews = false;
    if (this.clearPreviewsAtCursor && this.hasReachedBeCursor(this.clearPreviewsAtCursor)) {
      this.clearPreviewsAtCursor = null;
      clearedDeferredPreviews = this.projection.clearPreviews();
    }
    let windowChanged = false;
    if (this.windowState) {
      if (event.type === 'user.message' && typeof event.question_id === 'string' && event.question_id) {
        this.windowState.projection.seedAnswered([event.question_id]);
        windowChanged = true;
      } else if (event.type === 'bot.connector' && typeof event.card_id === 'string') {
        windowChanged = this.windowState.projection.applyConnectorUpdates([event]);
      }
    }
    const patch: Partial<ConversationSnapshot> = this.windowState
      ? (windowChanged ? { messages: this.windowState.projection.snapshot() } : {})
      : ((changed || clearedDeferredPreviews) ? { messages: this.projection.snapshot() } : {});

    if (this.options.cache && source !== 'sync') {
      const liveAnchor = extractUserAnchor(event);
      if (liveAnchor) {
        const nextAnchors = this.snapshot.anchors.some(item => item.id === liveAnchor.id)
          ? this.snapshot.anchors.map(item => item.id === liveAnchor.id ? liveAnchor : item)
          : [...this.snapshot.anchors, liveAnchor];
        Object.assign(patch, { anchors: Object.freeze(nextAnchors) });
      }
      this.scheduleLiveCacheFlush(event);
    }

    if (this.feed.cursorPrefix === 'ge_' && typeof event.bot_id === 'string' && typeof event.conversation_id === 'string') {
      const existing = this.snapshot.botStatuses[event.bot_id];
      if (existing && !existing.conversationId) {
        Object.assign(patch, {
          botStatuses: Object.freeze({
            ...this.snapshot.botStatuses,
            [event.bot_id]: Object.freeze({ ...existing, conversationId: event.conversation_id }),
          }),
        });
      }
    }
    const statuses: Record<string, string> = {
      'session.status_running': 'running', 'session.status_rescheduled': 'rescheduling',
      'session.status_idle': 'idle', 'session.status_terminated': 'terminated',
    };
    const status = this.feed.conversationId ? statuses[event.type] : undefined;
    if (status) {
      const time = event.processed_at ? Date.parse(event.processed_at) : NaN;
      if (!Number.isFinite(time) || time >= this.statusTime) {
        if (Number.isFinite(time)) this.statusTime = time;
        if (status === 'terminated') this.rawSubagentThreads.clear();
        Object.assign(patch, {
          sessionStatus: status, stopReason: event.stop_reason,
          ...(status === 'terminated' ? { subagentStatus: 'idle', subagents: EMPTY_SUBAGENTS } : {}),
          ...(this.snapshot.conversation ? { conversation: { ...this.snapshot.conversation, status } } : {}),
        });
      }
    } else {
      const threadPatch = this.applyRawThreadStatus(event);
      if (threadPatch) Object.assign(patch, threadPatch);
    }
    if (this.feed.conversationId && event.type === 'session.error') {
      const detail = event.error as { message?: string } | undefined;
      Object.assign(patch, { error: new BotSdkError(detail?.message || 'The Bot reported an execution error', { operation: 'execution' }) });
    }
    if (Object.keys(patch).length) this.update(patch);
    for (const listener of this.eventListeners) listener(event);
    return event;
  }

  private projects(event: BotEvent) {
    return this.feed.cursorPrefix !== 'ge_' || CHAT_TYPES.has(event.type) || event.type === 'bot.message_preview';
  }

  private update(patch: Partial<ConversationSnapshot>) {
    if (this.disposed) return;
    const merged = { ...this.snapshot, ...patch };
    const suggestions = patch.suggestions ?? computeSnapshotSuggestions(merged);
    this.snapshot = Object.freeze({ ...merged, suggestions });
    for (const listener of this.listeners) listener();
  }

  protected groupConversationId(botId: string): string | undefined {
    const fromStatus = this.snapshot.botStatuses[botId]?.conversationId;
    if (fromStatus) return fromStatus;
    const messages = this.projection.snapshot();
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.botId === botId && message.conversationId && (!this.feed.groupId || message.groupId === this.feed.groupId)) {
        return message.conversationId;
      }
    }
    return undefined;
  }

  protected rememberGroupConversation(botId: string, conversationId: string) {
    const existing = this.snapshot.botStatuses[botId];
    if (existing && !existing.conversationId) {
      this.update({
        botStatuses: Object.freeze({
          ...this.snapshot.botStatuses,
          [botId]: Object.freeze({ ...existing, conversationId }),
        }),
      });
    }
  }

  protected assertActive() {
    if (this.disposed) throw new BotSdkError('This Bot client has been disposed', { operation: 'client' });
  }
}

/** Controllers share state within the same client, Bot, conversation and event view. */
export class BotConversationClient extends EventFeedClient {
  readonly peekMediaPreview?: (id: string) => CachedMediaPreview | undefined;
  readonly loadMediaPreview?: (id: string, options?: RequestOptions) => Promise<CachedMediaPreview | null>;

  constructor(
    readonly botId: string,
    readonly conversationId: string,
    private readonly clientOptions: BotClientOptions,
    private readonly botFeed = false,
    readonly groupId?: string,
    mediaPreviews?: BotMediaPreviewLoader,
    private readonly onArchived?: (archivedId: string) => Promise<void> | void,
  ) {
    const { transport } = clientOptions;
    const scope = groupId === undefined ? {} : { groupId };
    super(clientOptions, {
      feedKey: JSON.stringify(['conv', botFeed ? 'bot' : 'raw', botId, conversationId, groupId ?? null]),
      botId, conversationId, ...scope,
      ...(botFeed ? { cursorPrefix: 'be_' } : {
        readConversation: options => transport.getConversation(botId, conversationId, { ...options, ...scope }),
      }),
      read: options => (botFeed ? transport.listBotEvents : transport.listEvents).call(transport, botId, conversationId, { ...options, ...scope }),
      open: options => (botFeed ? transport.openBotStream : transport.openEventStream).call(transport, botId, conversationId, { ...options, ...scope }),
    });
    if (mediaPreviews && transport.getFileDownloadUrl) {
      this.peekMediaPreview = id => mediaPreviews.peek(id);
      this.loadMediaPreview = (id, options) => loadSignedMediaPreview(transport, mediaPreviews, id, options);
    }
  }

  sendMessage = async (input: string | BotMessageInput, options?: RequestOptions): Promise<void> => {
    const message = typeof input === 'string' ? { text: input } : input;
    await this.write('sendMessage', () =>
      this.clientOptions.transport.sendMessage(this.botId, this.conversationId, message, this.scoped(options)), this.botFeed);
    if (!message.question_id) this.jumpToLatest();
  };

  interrupt = async (options?: RequestOptions): Promise<void> => {
    await this.write('interrupt', () =>
      this.clientOptions.transport.interrupt(this.botId, this.conversationId, this.scoped(options)), !this.botFeed);
    if (this.botFeed) this.clearActivePreviews();
  };

  archive = async (options?: RequestOptions): Promise<BotArchivedConversation> => {
    this.assertActive();
    const { transport } = this.clientOptions;
    if (!transport.archiveConversation) {
      throw new BotSdkError('This transport does not support conversation archiving', {
        operation: 'archiveConversation', outcome: 'rejected',
      });
    }
    const result = await transport.archiveConversation(this.botId, this.conversationId, this.scoped(options));
    await this.onArchived?.(result.id);
    return result;
  };

  openDesktop = async (options?: RequestOptions) => {
    this.assertActive();
    const { transport } = this.clientOptions;
    if (!transport.openDesktop) {
      throw new BotSdkError('This transport does not support conversation desktops', { operation: 'openDesktop' });
    }
    return transport.openDesktop(this.botId, this.conversationId, this.scoped(options));
  };

  getFileDownloadUrl = (id: string, options?: BotFileDownloadUrlOptions) =>
    this.clientOptions.transport.getFileDownloadUrl?.(id, options);
  downloadFile = (id: string) => this.clientOptions.transport.downloadConversationFile?.(
    this.botId, this.conversationId, id, ...this.actionScope());
  connectorAuthorization = (card: BotConnectorCard) => card.actionId &&
    this.clientOptions.transport.getConnectorCardAction?.(this.botId, this.conversationId, card.id, card.actionId, ...this.actionScope());
  finishConnector = (card: BotConnectorCard, cancel = false, options?: Pick<BotConnectorFinishOptions, 'verificationCode'>) => card.actionId &&
    this.clientOptions.transport.finishConnectorCardAction?.(this.botId, this.conversationId, card.id, card.actionId, cancel,
      ...this.actionScope(options?.verificationCode ? { verificationCode: options.verificationCode } : undefined));
  submitConnectorSecrets = (card: BotConnectorCard, secrets: Readonly<Record<string, string>>) => card.actionId &&
    this.clientOptions.transport.submitConnectorCardSecrets?.(this.botId, this.conversationId, card.id, card.actionId, secrets, ...this.actionScope());

  private scoped(options?: RequestOptions): ConversationRequestOptions | undefined {
    return this.groupId === undefined ? options : { ...options, groupId: this.groupId };
  }

  private actionScope<T extends object>(extra?: T): [] | [ConversationRequestOptions & Partial<T>] {
    if (this.groupId === undefined) return extra ? [{ ...extra }] : [];
    return [{ ...extra, groupId: this.groupId } as ConversationRequestOptions & Partial<T>];
  }
}

export class BotGroupClient extends EventFeedClient {
  readonly getFileDownloadUrl?: (id: string, options?: BotFileDownloadUrlOptions) => Promise<BotFileDownloadUrl>;
  readonly peekMediaPreview?: (id: string) => CachedMediaPreview | undefined;
  readonly loadMediaPreview?: (id: string, options?: RequestOptions) => Promise<CachedMediaPreview | null>;
  readonly downloadFile?: (message: BotMessage, id: string) => Promise<Blob>;
  readonly connectorAuthorization?: (message: BotMessage, card: BotConnectorCard) => ReturnType<NonNullable<BotTransport['getConnectorCardAction']>> | undefined;
  readonly finishConnector?: (message: BotMessage, card: BotConnectorCard, cancel?: boolean, options?: Pick<BotConnectorFinishOptions, 'verificationCode'>) => ReturnType<NonNullable<BotTransport['finishConnectorCardAction']>> | undefined;
  readonly submitConnectorSecrets?: (message: BotMessage, card: BotConnectorCard, secrets: Readonly<Record<string, string>>) => ReturnType<NonNullable<BotTransport['submitConnectorCardSecrets']>> | undefined;
  private conversations = new Map<string, string>();

  constructor(readonly groupId: string, private readonly clientOptions: BotClientOptions, mediaPreviews?: BotMediaPreviewLoader) {
    const { transport } = clientOptions;
    super(clientOptions, {
      feedKey: JSON.stringify(['group', groupId]),
      groupId,
      cursorPrefix: 'ge_',
      read: opts => transport.listGroupEvents?.(groupId, opts) ?? unsupportedGroup('listGroupEvents'),
      open: opts => transport.openGroupStream?.(groupId, opts) ?? unsupportedGroup('openGroupStream'),
    });
    const { getFileDownloadUrl, downloadConversationFile, getConnectorCardAction, finishConnectorCardAction, submitConnectorCardSecrets } = transport;
    if (getFileDownloadUrl) {
      this.getFileDownloadUrl = (id, opts) => getFileDownloadUrl.call(transport, id, opts);
      if (mediaPreviews) {
        this.peekMediaPreview = id => mediaPreviews.peek(id);
        this.loadMediaPreview = (id, opts) => loadSignedMediaPreview(transport, mediaPreviews, id, opts);
      }
    }
    if (downloadConversationFile) this.downloadFile = (message, id) => {
      const { botId, conversationId } = this.messageScope(message);
      return downloadConversationFile.call(transport, botId, conversationId, id, { groupId });
    };
    if (getConnectorCardAction) this.connectorAuthorization = (message, card) => {
      const { botId, conversationId } = this.messageScope(message);
      if (card.actionId) return getConnectorCardAction.call(transport, botId, conversationId, card.id, card.actionId, { groupId });
    };
    if (finishConnectorCardAction) this.finishConnector = (message, card, cancel = false, options) => {
      const { botId, conversationId } = this.messageScope(message);
      if (card.actionId) return finishConnectorCardAction.call(transport, botId, conversationId, card.id, card.actionId, cancel, {
        groupId, ...(options?.verificationCode ? { verificationCode: options.verificationCode } : {}),
      });
    };
    if (submitConnectorCardSecrets) this.submitConnectorSecrets = (message, card, secrets) => {
      const { botId, conversationId } = this.messageScope(message);
      if (card.actionId) return submitConnectorCardSecrets.call(transport, botId, conversationId, card.id, card.actionId, secrets, { groupId });
    };
    this.transport = transport;
  }

  private readonly transport: BotTransport;

  sendMessage = async (input: string | BotGroupMessageInput, options?: BotGroupSendOptions): Promise<BotGroupDelivery> => {
    const message = typeof input === 'string' ? { text: input } : input;
    const receipt = await this.write('sendGroupMessage', () => this.transport.sendGroupMessage?.(this.groupId, message, options) ??
      unsupportedGroup('sendGroupMessage'));
    const targetBotId = message.to_bot_id ?? receipt.data.find(event => typeof event.bot_id === 'string')?.bot_id;
    if (targetBotId && receipt.conversation_id) {
      this.conversations.set(targetBotId, receipt.conversation_id);
      this.rememberGroupConversation(targetBotId, receipt.conversation_id);
    }
    this.jumpToLatest();
    return receipt;
  };

  interrupt = async (botId: string, options?: RequestOptions): Promise<void> => {
    const conversationId = this.groupConversationId(botId);
    if (!conversationId) {
      throw new BotSdkError('The Bot has no active conversation in this group', {
        operation: 'interrupt', outcome: 'rejected',
      });
    }
    await this.write('interrupt', () =>
      this.transport.interrupt(botId, conversationId, { ...options, groupId: this.groupId }));
  };

  answerQuestion = async (
    message: BotMessage,
    question_id: string,
    text: string,
    detail?: BotQuestionAnswerOptions,
  ): Promise<void> => {
    const { botId, conversationId } = this.messageScope(message);
    const input: BotMessageInput = {
      question_id,
      text,
      ...(detail?.answers ? { question_answers: detail.answers } : {}),
      ...(detail?.skipped ? { question_skipped: true } : {}),
    };
    await this.write('sendMessage', () =>
      this.transport.sendMessage(botId, conversationId, input, { groupId: this.groupId }));
  };

  archiveDefaultConversation = async (options?: RequestOptions): Promise<BotArchivedGroupConversations> => {
    this.assertActive();
    const result = await (this.transport.archiveGroupDefaultConversations?.(this.groupId, options) ??
      unsupportedGroup('archiveGroupDefaultConversations'));
    this.conversations.clear();
    await this.clientOptions.cache?.resetFeed(JSON.stringify(['group', this.groupId])).catch(() => {});
    return result;
  };

  protected override groupConversationId(botId: string): string | undefined {
    return super.groupConversationId(botId) ?? this.conversations.get(botId);
  }

  private messageScope(message: BotMessage) {
    if (message.groupId !== this.groupId || !message.botId || !message.conversationId) {
      throw new BotSdkError('The message has no conversation in this group', { operation: 'groupMessage', outcome: 'rejected' });
    }
    return { botId: message.botId, conversationId: message.conversationId };
  }
}

function unsupportedGroup(operation: string): never {
  throw new BotSdkError('The transport does not support this group operation', { operation, outcome: 'rejected' });
}

function repeatedPage() {
  return new BotSdkError('The Bot API repeated a history page', { operation: 'listEvents' });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function loadSignedMediaPreview(
  transport: BotTransport,
  mediaPreviews: BotMediaPreviewLoader,
  fileId: string,
  options?: RequestOptions,
): Promise<CachedMediaPreview | null> {
  return mediaPreviews.load(
    fileId,
    async signal => {
      const signed = await transport.getFileDownloadUrl!(fileId, {
        disposition: 'inline',
        variant: 'thumbnail',
        signal,
      });
      const blob = await (transport.fetchSignedFile
        ? transport.fetchSignedFile(signed.url, { signal })
        : fetchSignedOssFile(signed.url, undefined, signal));
      return {
        blob,
        mimeType: signed.mime_type || blob.type,
        sourceMimeType: signed.source_mime_type,
        filename: signed.filename,
      };
    },
    options,
  );
}

export class BotClient {
  readonly mediaPreviews?: BotMediaPreviewLoader;
  private conversations = new Map<string, BotConversationClient>();
  private groups = new Map<string, BotGroupClient>();
  private defaultConversations = new Map<string, Promise<string>>();
  private disposed = false;

  constructor(private readonly options: BotClientOptions) {
    if (options.mediaCache !== false) {
      this.mediaPreviews = createBotMediaPreviewLoader({
        cache: options.mediaCache ?? createMemoryBotMediaCache(),
      });
    }
  }

  ensureSuperunAuthorization(options: import('./superun-auth.js').SuperunAuthorizationOptions) {
    this.assertActive();
    const transport = this.options.transport;
    return transport.ensureSuperunAuthorization?.(options) ??
      Promise.resolve({ status: 'authorization_required' as const, reason: 'unsupported' });
  }

  bot(botId: string) {
    this.assertActive();
    const transport = this.options.transport;
    const check = () => this.assertActive();
    const archive = async (id: string, options?: ConversationRequestOptions): Promise<BotArchivedConversation> => {
      check();
      if (!transport.archiveConversation) {
        throw new BotSdkError('This transport does not support conversation archiving', {
          operation: 'archiveConversation', outcome: 'rejected',
        });
      }
      const result = await transport.archiveConversation(botId, id, options);
      await this.clearArchivedConversationCache(botId, result.id, options?.groupId);
      return result;
    };
    return {
      prepare: (options?: RequestOptions) => { check(); return transport.prepare(botId, options); },
      listConversations: (options?: PageOptions) => { check(); return transport.listConversations(botId, options); },
      createConversation: (options?: BotConversationCreateOptions) => { check(); return transport.createConversation(botId, options); },
      getConversation: (id: string, options?: ConversationRequestOptions) => { check(); return transport.getConversation(botId, id, options); },
      archiveConversation: archive,
      archiveDefaultConversation: (options?: ConversationRequestOptions) => archive('default_conversation', options),
      listEvents: (id: string, options?: EventPageOptions) => { check(); return transport.listEvents(botId, id, options); },
      conversation: (id: string, groupId?: string) => this.conversation(botId, id, groupId),
      botConversation: (id: string, groupId?: string) => this.botConversation(botId, id, groupId),
    };
  }

  /** Reuse the first conversation in server order, or create one for an empty history. */
  resolveDefaultConversation(botId: string): Promise<string> {
    this.assertActive();
    let pending = this.defaultConversations.get(botId);
    if (!pending) {
      pending = this.findDefaultConversation(botId).catch((error: unknown) => {
        if (!(error instanceof BotSdkError) || error.outcome !== 'unknown') this.defaultConversations.delete(botId);
        throw error;
      });
      this.defaultConversations.set(botId, pending);
    }
    return pending;
  }

  private async findDefaultConversation(botId: string): Promise<string> {
    const bot = this.bot(botId);
    let page: string | undefined;
    let fallbackId: string | undefined;
    let sawExplicitFlags = false;
    do {
      const result = await bot.listConversations({ page });
      for (const conversation of result.data) {
        if (typeof conversation.is_default === 'boolean' || typeof conversation.workbench === 'boolean') {
          sawExplicitFlags = true;
        }
        if (conversation.is_default === true) return conversation.id;
        if (!fallbackId && conversation.workbench !== true && conversation.is_default !== false) {
          fallbackId = conversation.id;
        }
      }
      if (fallbackId && !sawExplicitFlags) return fallbackId;
      page = result.next_page ?? undefined;
    } while (page);
    if (fallbackId) return fallbackId;
    this.assertActive();
    try {
      return (await bot.createConversation({ isDefault: true })).id;
    } catch (error) {
      if (error instanceof BotSdkError) throw error;
      throw new BotSdkError('The result of creating the conversation is unknown', {
        operation: 'createConversation', outcome: 'unknown', cause: error,
      });
    }
  }

  conversation(botId: string, conversationId: string, groupId?: string): BotConversationClient {
    return this.conversationFeed(botId, conversationId, false, groupId);
  }

  botConversation(botId: string, conversationId: string, groupId?: string): BotConversationClient {
    return this.conversationFeed(botId, conversationId, true, groupId);
  }

  private conversationFeed(botId: string, conversationId: string, botFeed: boolean, groupId?: string): BotConversationClient {
    this.assertActive();
    const key = JSON.stringify([botId, conversationId, botFeed, groupId]);
    let controller = this.conversations.get(key);
    if (!controller) {
      controller = new BotConversationClient(
        botId,
        conversationId,
        this.options,
        botFeed,
        groupId,
        this.mediaPreviews,
        archivedId => this.clearArchivedConversationCache(botId, archivedId, groupId),
      );
      this.conversations.set(key, controller);
    }
    return controller;
  }

  group(groupId: string): BotGroupClient {
    this.assertActive();
    let controller = this.groups.get(groupId);
    if (!controller) {
      controller = new BotGroupClient(groupId, this.options, this.mediaPreviews);
      this.groups.set(groupId, controller);
    }
    return controller;
  }

  /** Call when the authenticated account changes or the owning application is finished. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mediaPreviews?.dispose();
    for (const conversation of this.conversations.values()) conversation.dispose();
    for (const group of this.groups.values()) group.dispose();
    this.conversations.clear();
    this.groups.clear();
    this.defaultConversations.clear();
  }

  private async clearArchivedConversationCache(botId: string, archivedId: string, groupId?: string): Promise<void> {
    this.defaultConversations.delete(botId);
    if (!this.options.cache || !archivedId) return;
    await Promise.all([
      this.options.cache.resetFeed(JSON.stringify(['conv', 'bot', botId, archivedId, groupId ?? null])).catch(() => {}),
      this.options.cache.resetFeed(JSON.stringify(['conv', 'raw', botId, archivedId, groupId ?? null])).catch(() => {}),
    ]);
  }

  private assertActive() {
    if (this.disposed) throw new BotSdkError('This Bot client has been disposed', { operation: 'client' });
  }
}

export function createBotClient(options: BotClientOptions): BotClient {
  return new BotClient(options);
}

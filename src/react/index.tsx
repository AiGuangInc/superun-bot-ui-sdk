import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';
import { createBotAttachmentQueue } from '../core/attachments.js';
import type {
  BotAttachmentAddOptions, BotAttachmentPrepareOptions, BotAttachmentQueueOptions,
  BotAttachmentUploader, BotDraftAttachment,
} from '../core/attachments.js';
import { createIndexedDbBotCache } from '../core/cache.js';
import type { BotClientCacheOptions, BotEventCache, BotIndexedDbCacheOptions } from '../core/cache.js';
import { createIndexedDbBotMediaCache } from '../core/media-cache.js';
import { BotSdkError, sdkError } from '../core/errors.js';
import { createBotClient, EMPTY_CONVERSATION } from '../core/client.js';
import type { BotClient, BotConversationClient, BotGroupClient, ConversationSnapshot } from '../core/client.js';
import { createBotIdentityTransport } from '../core/http.js';
import type { BotIdentityTransportOptions } from '../core/http.js';
import { projectBotThreads } from '../core/threads.js';
import type { BotSuperunAuth } from '../core/superun-auth.js';
import type { BotConnectorCard, BotConversation, BotEventListener, BotMessage, BotMessageInput, BotProfile, RequestOptions } from '../core/types.js';

const Context = createContext<{ client: BotClient; botId?: string; profiles: ReadonlyMap<string, BotProfile> } | null>(null);
const EMPTY_PROFILES: readonly BotProfile[] = [];

/** Read the existing Bot list through the host's authenticated backend. */
export type ListBotsForTemplate = (
  query: { templateId: string; pageNumber: 1; pageSize: 1; withSimpleConfig: true },
  options?: RequestOptions,
) => Promise<{ items: readonly BotProfile[] }>;

export type BotProviderCacheOptions = Omit<BotIndexedDbCacheOptions, 'namespace'> & BotClientCacheOptions & {
  namespace?: string;
};
export type BotProviderCacheProp = boolean | BotEventCache | BotProviderCacheOptions;

function isEventCache(value: unknown): value is BotEventCache {
  return Boolean(value && typeof value === 'object' && typeof (value as BotEventCache).hydrate === 'function');
}

type BotTarget =
  | { botId: string; templateId?: never; listBots?: never }
  | { botId?: never; templateId: string; listBots: ListBotsForTemplate }
  | { botId?: never; templateId?: never; listBots?: never };
type ProviderChildren = BotTarget & { superunAuth?: BotSuperunAuth; children: ReactNode; botProfiles?: readonly BotProfile[] };
type ClientProviderProps = ProviderChildren & { client: BotClient };
export type BotProviderProps = ProviderChildren & (
  | { client: BotClient; baseUrl?: never; identity?: never; getTemporaryToken?: never; cache?: never }
  | (Omit<BotIdentityTransportOptions, 'fetch' | 'ossFetch'> & { client?: never; cache?: BotProviderCacheProp })
);

const SuperunContext = createContext<BotSuperunAuth | undefined>(undefined);

export function BotProvider({ superunAuth, ...props }: BotProviderProps) {
  return <SuperunContext.Provider value={superunAuth}>
    {props.client ? <ClientProvider {...props} /> : <IdentityProvider {...props} />}
  </SuperunContext.Provider>;
}

// Keep strict-mode remounts and multiple views of the same live card on the same attempt.
// Entries disappear with their projection. Historical cards have no liveTarget.
const attempts = new WeakMap<BotConnectorCard, {
  result: Promise<boolean>; controller: AbortController; views: number;
}>();

// A successful grant can arrive while the Bot is replying. Check the original action once
// at idle so its persisted card also reflects the mounted credential. Never restart OAuth.
async function confirmAtIdle(
  client: BotClient, target: NonNullable<BotConnectorCard['liveTarget']>,
  card: BotConnectorCard, message: BotMessage, signal: AbortSignal,
) {
  const { botId, conversationId, groupId } = target;
  const feed = groupId ? client.group(groupId) : client.botConversation(botId, conversationId);
  const idle = () => {
    const snapshot = feed.getSnapshot();
    return (groupId ? snapshot.botStatuses[botId]?.status : snapshot.sessionStatus) === 'idle';
  };
  signal.throwIfAborted();
  if (!idle()) await new Promise<void>(resolve => {
    const stop = feed.subscribe(() => { if (idle()) done(); });
    function done() {
      stop();
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
  signal.throwIfAborted();
  const result = groupId ? await client.group(groupId).finishConnector?.(message, card)
    : await client.botConversation(botId, conversationId).finishConnector(card);
  return !!result && result.status === 'connected';
}

export function useSuperunAuthorization(card: BotConnectorCard, awaiting: boolean, message: BotMessage) {
  const client = useContext(Context)?.client;
  const config = useContext(SuperunContext);
  const supabase = config?.mode === 'silent' ? config.supabase : undefined;
  const projectSessionId = config?.projectSessionId;
  const { liveTarget, actionId, id, key } = card;
  const [automaticAction, setAutomaticAction] = useState<string>();
  const applying = card.status === 'applying' && automaticAction === actionId;
  const eligible = (awaiting || applying) && Boolean(liveTarget && actionId && client && supabase &&
    /^bot-superun-app-[0-9a-f]{20}-mcp$/.test(key));
  const [manual, setManual] = useState<BotConnectorCard>();
  useEffect(() => {
    if (!eligible || !client || !liveTarget || !actionId || !supabase) return;
    if (awaiting) setAutomaticAction(actionId);
    let active = true;
    let attempt = attempts.get(card);
    if (!attempt) {
      const controller = new AbortController();
      const { botId, groupId, conversationId } = liveTarget;
      const result = Promise.resolve().then(async () => {
        if (applying) return confirmAtIdle(client, liveTarget, card, message, controller.signal);
        const value = await client.ensureSuperunAuthorization({
          botId, groupId, supabase, projectSessionId, connectorKey: key, signal: controller.signal,
          card: { conversationId, cardId: id, actionId, expiresAt: card.expiresAt },
        });
        return value.status === 'connected' || value.status === 'applying';
      }).catch(() => false);
      attempt = { result, controller, views: 0 };
      attempts.set(card, attempt);
    }
    attempt.views++;
    void attempt.result.then(ok => {
      if (active && !ok) {
        setManual(card);
        setAutomaticAction(undefined);
      }
    });
    return () => {
      active = false;
      attempt.views--;
      // Let StrictMode reattach first. A disabled provider or dismissed card must stop pending consent.
      queueMicrotask(() => { if (!attempt.views) attempt.controller.abort(); });
    };
  }, [actionId, applying, awaiting, card, client, eligible, id, key, liveTarget, message, projectSessionId, supabase]);
  return eligible && manual !== card;
}

/** The caller owns a supplied client. Hooks own their individual connection leases. */
function ClientProvider(props: ClientProviderProps) {
  if (props.templateId !== undefined) return <TemplateProvider {...props} />;
  return <BotContext {...props} />;
}

function BotContext({ client, botId, selected, botProfiles = EMPTY_PROFILES, children }: {
  client: BotClient; botId?: string; selected?: BotProfile; botProfiles?: readonly BotProfile[]; children: ReactNode;
}) {
  const value = useMemo(() => {
    const profiles = new Map<string, BotProfile>();
    if (selected) profiles.set(selected.botId, selected);
    for (const profile of botProfiles) {
      const merged = { ...profiles.get(profile.botId), ...profile };
      // An explicit host image (including null to clear it) overrides the template's detail image.
      if (profile.avatar !== undefined && profile.config?.avatar === undefined && merged.config) {
        merged.config = { ...merged.config, avatar: profile.avatar };
      }
      profiles.set(profile.botId, merged);
    }
    return { client, botId, profiles };
  }, [client, botId, selected, botProfiles]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

function TemplateProvider({ client, templateId, listBots, botProfiles, children }: Extract<ClientProviderProps, { templateId: string }>) {
  const scope = useMemo(() => ({ client, templateId, listBots }), [client, templateId, listBots]);
  const [result, setResult] = useState<{ scope: typeof scope; bot?: BotProfile; error?: boolean }>();

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      try {
        const { items } = await scope.listBots({
          templateId: scope.templateId, pageNumber: 1, pageSize: 1, withSimpleConfig: true,
        }, { signal: request.signal });
        if (!request.signal.aborted) setResult({ scope, bot: items[0] });
      } catch {
        if (!request.signal.aborted) setResult({ scope, error: true });
      }
    }
    void load();
    return () => request.abort();
  }, [scope]);

  if (result?.scope !== scope) return <p role="status">Loading Bot…</p>;
  if (result.error) return <p role="alert">Could not load the Bot for this template.</p>;
  if (!result.bot?.botId) return <p role="alert">This template has no Bot.</p>;
  return <BotContext client={client} botId={result.bot.botId} selected={result.bot} botProfiles={botProfiles}>{children}</BotContext>;
}

function IdentityProvider({
  baseUrl, identity, getTemporaryToken, cache, ...target
}: ProviderChildren & Omit<BotIdentityTransportOptions, 'fetch' | 'ossFetch'> & { cache?: BotProviderCacheProp }) {
  const { externalId, applicationId } = identity;
  const customCache = isEventCache(cache) ? cache : undefined;
  const cfg: BotProviderCacheOptions | undefined = cache && typeof cache === 'object' && !isEventCache(cache) ? cache : undefined;
  const cacheEnabled = Boolean(cache);
  const namespace = cfg?.namespace;
  const dbName = cfg?.dbName;
  const maxFeeds = cfg?.maxFeeds;
  const indexedDBFactory = cfg?.indexedDB;
  const maxBackfillPages = cfg?.maxBackfillPages;
  const backfillDelayMs = cfg?.backfillDelayMs;
  const maxMountedMessages = cfg?.maxMountedMessages;
  const options = useMemo(() => ({
    baseUrl,
    identity: { externalId, applicationId },
    getTemporaryToken,
    cacheEnabled,
    customCache,
    namespace,
    dbName,
    maxFeeds,
    indexedDBFactory,
    maxBackfillPages,
    backfillDelayMs,
    maxMountedMessages,
  }), [
    baseUrl, externalId, applicationId, getTemporaryToken,
    cacheEnabled, customCache, namespace, dbName, maxFeeds, indexedDBFactory,
    maxBackfillPages, backfillDelayMs, maxMountedMessages,
  ]);
  const [runtime, setRuntime] = useState<{ options: typeof options; client: BotClient }>();

  useEffect(() => {
    const cacheNamespace = options.namespace || `${options.baseUrl}\u0000${options.identity.applicationId ?? ''}\u0000${options.identity.externalId}`;
    const ownedCache = options.cacheEnabled && !options.customCache
      ? createIndexedDbBotCache({
          namespace: cacheNamespace,
          ...(options.dbName !== undefined ? { dbName: options.dbName } : {}),
          ...(options.maxFeeds !== undefined ? { maxFeeds: options.maxFeeds } : {}),
          ...(options.indexedDBFactory !== undefined ? { indexedDB: options.indexedDBFactory } : {}),
        })
      : undefined;
    const ownedMediaCache = createIndexedDbBotMediaCache({
      namespace: cacheNamespace,
      ...(options.indexedDBFactory !== undefined ? { indexedDB: options.indexedDBFactory } : {}),
    });
    const activeCache = options.customCache ?? ownedCache;
    const client = createBotClient({
      transport: createBotIdentityTransport(options),
      mediaCache: ownedMediaCache,
      ...(activeCache ? {
        cache: activeCache,
        cacheOptions: {
          ...(options.maxBackfillPages !== undefined ? { maxBackfillPages: options.maxBackfillPages } : {}),
          ...(options.backfillDelayMs !== undefined ? { backfillDelayMs: options.backfillDelayMs } : {}),
          ...(options.maxMountedMessages !== undefined ? { maxMountedMessages: options.maxMountedMessages } : {}),
        },
      } : {}),
    });
    setRuntime({ options, client });
    return () => {
      client.dispose();
      ownedCache?.close?.();
      ownedMediaCache.close?.();
    };
  }, [options]);

  if (runtime?.options !== options) return null;
  return <ClientProvider client={runtime.client} {...target} />;
}

function useProviderContext() {
  const context = useContext(Context);
  if (!context) throw new Error('Bot hooks require a BotProvider');
  return context;
}

function useBotContext() {
  const { client, botId } = useProviderContext();
  if (!botId) throw new Error('Bot conversation hooks require a botId or templateId');
  return { client, botId };
}

export function useBotProfiles() {
  const { botId, profiles } = useProviderContext();
  return { botId, profiles };
}

const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_CONVERSATION;
const noopLoad = async () => {};
const noopJump = async () => false;
const noop = () => {};

function useEventFeed(feed: BotGroupClient | BotConversationClient | null, onEvent?: BotEventListener) {
  const snapshot = useSyncExternalStore(
    feed?.subscribe ?? noopSubscribe,
    feed?.getSnapshot ?? emptySnapshot,
    feed?.getServerSnapshot ?? emptySnapshot,
  );
  useEffect(() => onEvent && feed ? feed.onEvent(onEvent) : undefined, [feed, onEvent]);
  useEffect(() => feed?.connect(), [feed]);
  return snapshot;
}

export function useBotGroup(groupId: string, { onEvent }: { onEvent?: BotEventListener } = {}) {
  const { client } = useProviderContext();
  const group = useMemo(() => client.group(groupId), [client, groupId]);
  const snapshot = useEventFeed(group, onEvent);
  const threads = useMemo(() => projectBotThreads(snapshot.messages), [snapshot.messages]);
  const {
    messages, suggestions, anchors, botStatuses, history, hasOlderHistory, loadingOlderHistory, olderHistoryError,
    hasNewerHistory, loadingNewerHistory, sending, connection, error,
  } = snapshot;
  return {
    messages, suggestions, anchors, threads, botStatuses, history, hasOlderHistory, loadingOlderHistory, olderHistoryError,
    hasNewerHistory, loadingNewerHistory, sending, connection, error,
    sendMessage: group.sendMessage, interrupt: group.interrupt, answerQuestion: group.answerQuestion,
    getFileDownloadUrl: group.getFileDownloadUrl,
    peekMediaPreview: group.peekMediaPreview,
    loadMediaPreview: group.loadMediaPreview,
    downloadFile: group.downloadFile, connectorAuthorization: group.connectorAuthorization,
    finishConnector: group.finishConnector, submitConnectorSecrets: group.submitConnectorSecrets,
    retryConnection: group.retryConnection,
    loadOlderHistory: group.loadOlderHistory, loadNewerHistory: group.loadNewerHistory,
    jumpToMessage: group.jumpToMessage, jumpToLatest: group.jumpToLatest,
  };
}

export interface UseBotConversationOptions {
  conversationId?: string | null;
  onEvent?: BotEventListener;
}

export function useBotEvents(options?: UseBotConversationOptions) {
  return useConversationFeed(true, options);
}

export function useConversationEvents(options?: UseBotConversationOptions) {
  return useConversationFeed(false, options);
}

export const useBotConversation = useBotEvents;

function useConversationFeed(botFeed: boolean, { conversationId, onEvent }: UseBotConversationOptions = {}) {
  const { client, botId } = useBotContext();
  const automatic = conversationId === undefined;
  const scope = useMemo(() => ({ client, botId, automatic }), [client, botId, automatic]);
  const [resolved, setResolved] = useState<{ scope: typeof scope; id?: string; error?: BotSdkError }>();
  const [attempt, setAttempt] = useState(0);
  const selection = resolved?.scope === scope ? resolved : undefined;
  useEffect(() => {
    if (!automatic) return;
    let active = true;
    void client.resolveDefaultConversation(botId).then(
      id => { if (active) setResolved({ scope, id }); },
      error => { if (active) setResolved({ scope, error: sdkError(error, 'listConversations') }); },
    );
    return () => { active = false; };
  }, [client, botId, automatic, scope, attempt]);

  const selectedId = automatic ? selection?.id : conversationId;
  const conversation = useMemo(() => selectedId ? (botFeed ? client.botConversation(botId, selectedId) : client.conversation(botId, selectedId)) : null,
    [client, botId, selectedId, botFeed]);
  const snapshot = useEventFeed(conversation, onEvent);
  const sendMessage = useCallback(async (message: string | BotMessageInput, options?: RequestOptions) => {
    if (!conversation) throw new BotSdkError('Select or create a conversation first', { operation: 'sendMessage' });
    await conversation.sendMessage(message, options);
  }, [conversation]);
  const interrupt = useCallback(async () => {
    if (!conversation) return;
    await conversation.interrupt();
  }, [conversation]);
  const retryConnection = useCallback(() => {
    if (conversation) return conversation.retryConnection();
    if (selection?.error && selection.error.outcome !== 'unknown') {
      setResolved(undefined);
      setAttempt(previous => previous + 1);
    }
  }, [conversation, selection]);
  const state: ConversationSnapshot = automatic && !conversation
    ? { ...EMPTY_CONVERSATION, history: selection?.error ? 'failed' : 'loading', error: selection?.error ?? null }
    : snapshot;
  return {
    ...state, sendMessage, interrupt, retryConnection,
    loadOlderHistory: conversation?.loadOlderHistory ?? noopLoad,
    loadNewerHistory: conversation?.loadNewerHistory ?? noopLoad,
    jumpToMessage: conversation?.jumpToMessage ?? noopJump,
    jumpToLatest: conversation?.jumpToLatest ?? noop,
    openDesktop: conversation?.openDesktop,
    getFileDownloadUrl: conversation?.getFileDownloadUrl,
    peekMediaPreview: conversation?.peekMediaPreview,
    loadMediaPreview: conversation?.loadMediaPreview,
    downloadFile: conversation?.downloadFile,
    connectorAuthorization: conversation?.connectorAuthorization,
    finishConnector: conversation?.finishConnector,
    submitConnectorSecrets: conversation?.submitConnectorSecrets,
  };
}

export function useBotConversations() {
  const { client, botId } = useBotContext();
  const bot = useMemo(() => client.bot(botId), [client, botId]);
  const scope = useMemo(() => ({ active: false, request: null as AbortController | null }), [bot]);
  const [state, setState] = useState<{
    owner: typeof bot; data: BotConversation[]; nextPage: string | null; loading: boolean; error: unknown;
  }>({ owner: bot, data: [], nextPage: null, loading: true, error: null });

  const load = useCallback(async (page?: string) => {
    if (!scope.active) return;
    scope.request?.abort();
    const ctl = new AbortController();
    scope.request = ctl;
    setState(previous => ({ ...(previous.owner === bot ? previous : { data: [], nextPage: null }), owner: bot, loading: true, error: null }));
    try {
      const result = await bot.listConversations({ page, signal: ctl.signal });
      if (!scope.active || ctl.signal.aborted) return;
      setState(previous => ({
        owner: bot,
        data: page ? [...new Map([...previous.data, ...result.data].map(item => [item.id, item])).values()] : result.data,
        nextPage: result.next_page ?? null, loading: false, error: null,
      }));
    } catch (error) {
      if (scope.active && !ctl.signal.aborted) {
        setState(previous => ({ ...previous, loading: false, error }));
      }
    }
  }, [bot, scope]);

  useEffect(() => {
    scope.active = true;
    setState({ owner: bot, data: [], nextPage: null, loading: true, error: null });
    void load();
    return () => { scope.active = false; scope.request?.abort(); };
  }, [bot, scope, load]);

  const createConversation = useCallback(async () => {
    if (!scope.active) throw new BotSdkError('The Bot selection changed', { operation: 'createConversation' });
    const result = await bot.createConversation();
    if (!scope.active) throw new BotSdkError('The Bot selection changed after creating the conversation', { operation: 'createConversation' });
    setState(previous => ({
      ...previous, data: [result, ...previous.data.filter(item => item.id !== result.id)],
    }));
    return result;
  }, [bot, scope]);

  const visible = state.owner === bot ? state : { data: [], nextPage: null, loading: true, error: null };
  return {
    data: visible.data, nextPage: visible.nextPage, loading: visible.loading, error: visible.error,
    reload: () => load(),
    loadMore: () => visible.nextPage ? load(visible.nextPage) : Promise.resolve(),
    createConversation,
  };
}

export interface UseBotAttachmentsOptions<TMeta = unknown> extends Omit<BotAttachmentQueueOptions<TMeta>, 'upload'> {
  /** Upload handler; the latest reference is always called without resetting queued files. */
  upload: BotAttachmentUploader<TMeta>;
  /** Change this key to dispose and reset the queue when switching conversation or owner scope. */
  scopeKey?: string;
}

export type BotAttachmentUIItem = { id: string; name: string; size?: number } & (
  | { status: 'ready'; attachment: NonNullable<BotDraftAttachment['attachment']> }
  | { status: 'uploading'; attachment?: never }
  | { status: 'failed'; error?: string; attachment?: never }
);

/**
 * React binding for `createBotAttachmentQueue`: starts uploading every selected file immediately
 * and exposes `prepareForSend()` + `waiting` so a Send button can stay clickable while uploading,
 * transition into a loading state on click, and transmit once every attachment finishes.
 */
export function useBotAttachments<TMeta = unknown>(options: UseBotAttachmentsOptions<TMeta>) {
  const latest = useRef(options);
  latest.current = options;
  const scopeKey = options.scopeKey;
  const createPreviewUrl = options.createPreviewUrl;
  const revokePreviewUrl = options.revokePreviewUrl;
  const createId = options.createId;

  const queue = useMemo(
    () => createBotAttachmentQueue<TMeta>({
      upload: (file, context) => latest.current.upload(file, context),
      maxCount: () => {
        const value = latest.current.maxCount;
        return typeof value === 'function' ? value() : value;
      },
      validate: (files, current) => (latest.current.validate ? latest.current.validate(files, current) : true),
      createPreviewUrl,
      revokePreviewUrl,
      createId,
    }),
    [scopeKey, createPreviewUrl, revokePreviewUrl, createId],
  );

  // Clear in-flight uploads and preview URLs on unmount/scope change without permanently poisoning
  // the memoized instance across React StrictMode's simulated unmount/remount cycle.
  useEffect(() => () => queue.clear(), [queue]);

  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getServerSnapshot);

  const composerAttachments = useMemo<BotAttachmentUIItem[]>(
    () => snapshot.items.map(item => item.status === 'ready' && item.attachment
      ? { id: item.id, name: item.name, size: item.size, status: 'ready', attachment: item.attachment }
      : item.status === 'failed'
        ? { id: item.id, name: item.name, size: item.size, status: 'failed' }
        : { id: item.id, name: item.name, size: item.size, status: 'uploading' }),
    [snapshot.items],
  );

  const add = useCallback(
    (files: readonly File[] | FileList, addOptions?: BotAttachmentAddOptions<TMeta>) => queue.add(files, addOptions),
    [queue],
  );
  const remove = useCallback((id: string) => queue.remove(id), [queue]);
  const retry = useCallback((id: string, uploadScope?: string) => queue.retry(id, uploadScope), [queue]);
  const prepareForSend = useCallback(
    (prepareOptions?: BotAttachmentPrepareOptions) => queue.prepareForSend(prepareOptions),
    [queue],
  );
  const markSent = useCallback((ids: readonly string[]) => queue.markSent(ids), [queue]);
  const clear = useCallback(() => queue.clear(), [queue]);
  const getSnapshot = useCallback(() => queue.getSnapshot(), [queue]);

  return {
    items: snapshot.items,
    uploading: snapshot.uploading,
    waiting: snapshot.waiting,
    hasFailed: snapshot.hasFailed,
    readyCount: snapshot.readyCount,
    composerAttachments,
    add,
    remove,
    retry,
    prepareForSend,
    markSent,
    clear,
    getSnapshot,
  };
}

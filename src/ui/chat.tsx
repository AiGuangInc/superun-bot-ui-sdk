import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBrowserLayoutEffect } from './use-browser-layout-effect.js';
import type { CSSProperties, ReactNode } from 'react';
import type {
  BotActivityState, BotAvatarConfig, BotGroupMemberItem, BotMessage, BotMessageAnchor, BotProfile,
  BotSubagentInfo, BotThread,
} from '../core/types.js';
import { isBotSessionRunning, isBotSubagentRunning } from '../core/client.js';
import type { ConversationSnapshot } from '../core/client.js';
import type { BotAttachmentPrepareResult } from '../core/attachments.js';
import type { BotSdkError } from '../core/errors.js';
import { extractMessageAnchor } from '../core/projection.js';
import { projectBotGroupMember } from '../core/threads.js';
import { useBotEvents, useBotProfiles } from '../react/index.js';
import { downloadChatFile, openConnectorAuthorization } from './actions.js';
import { BotAnchorContext, BotAnchors } from './anchors.js';
import { BotAvatar, ConversationAvatar, profileAvatar } from './avatar.js';
import { prepareChatDraft, readyChatDraft } from './draft.js';
import { BotComposer, ChatFileHandler } from './composer.js';
import type { BotComposerProps } from './composer.js';
import { BotFileDropOverlay, useBotFileDropZone } from './file-drop.js';
import { BotMessageView } from './message.js';
import { Icon } from './icons.js';
import { uiLabels } from './types.js';
import type { BotComposerAttachment, BotMessageRenderers, BotUILabels } from './types.js';

export interface BotRunningMember {
  botId: string;
  canStop?: boolean;
  activity?: BotActivityState;
  subagentCount?: number;
}

export interface BotMessageListProps extends BotMessageRenderers {
  messages: readonly BotMessage[];
  threads?: readonly BotThread[];
  focusBotId?: string;
  botProfile?: BotProfile;
  botProfiles?: ReadonlyMap<string, BotProfile>;
  memberBotIds?: readonly string[];
  runningBots?: readonly BotRunningMember[];
  onStopBot?: (botId: string) => void | Promise<void>;
  stopDisabled?: boolean;
  onReply?: (message: BotMessage) => void;
  history?: ConversationSnapshot['history'];
  running?: boolean;
  subagentRunning?: boolean;
  subagentCount?: number;
  subagents?: readonly BotSubagentInfo[];
  onStopSubagents?: () => void | Promise<void>;
  labels?: Partial<BotUILabels>;
  emptyState?: ReactNode;
  onLoadOlderHistory?: () => void;
  loadingOlderHistory?: boolean;
  olderHistoryError?: ReactNode;
  hasNewerHistory?: boolean;
  loadingNewerHistory?: boolean;
  onLoadNewerHistory?: () => void;
  onJumpToLatest?: () => void;
  showAnchors?: boolean;
  anchors?: readonly BotMessageAnchor[];
  onSelectAnchor?: (anchorId: string) => boolean | Promise<boolean> | void | Promise<void>;
  children?: ReactNode;
}

const EMPTY_ANCHORS: readonly BotMessageAnchor[] = Object.freeze([]);

function projectViewAnchors(
  source: readonly BotMessageAnchor[] | undefined,
  messages: readonly BotMessage[],
  threads?: readonly BotThread[],
  focusBotId?: string,
): readonly BotMessageAnchor[] {
  const raw = source ?? messages.map(extractMessageAnchor).filter((item): item is BotMessageAnchor => Boolean(item));
  if (raw.length === 0) return EMPTY_ANCHORS;
  if (focusBotId !== undefined) {
    return raw.filter(anchor => (anchor.toBotId ?? anchor.botId) === focusBotId);
  }
  if (threads) {
    const visualIds: string[] = [];
    for (const thread of threads) {
      if (thread.root?.role === 'user') visualIds.push(thread.root.id);
      for (const reply of thread.replies) {
        if (reply.role === 'user') visualIds.push(reply.id);
      }
    }
    if (visualIds.length === 0) return raw;
    const mountedSet = new Set(visualIds);
    const byId = new Map(raw.map(anchor => [anchor.id, anchor]));
    let firstIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < raw.length; i++) {
      if (mountedSet.has(raw[i]!.id)) {
        if (firstIdx === -1) firstIdx = i;
        lastIdx = i;
      }
    }
    if (firstIdx === -1) return raw;
    const before = raw.slice(0, firstIdx).filter(anchor => !mountedSet.has(anchor.id));
    const middle = visualIds.map(id => byId.get(id)).filter((item): item is BotMessageAnchor => Boolean(item));
    const after = raw.slice(lastIdx + 1).filter(anchor => !mountedSet.has(anchor.id));
    return [...before, ...middle, ...after];
  }
  return raw;
}

function MessageList({
  messages, threads, focusBotId, botProfile, botProfiles, memberBotIds, runningBots, onStopBot, stopDisabled = false,
  onReply, history = 'ready', running = false, subagentRunning = false, subagentCount, subagents, onStopSubagents,
  labels, emptyState,
  onLoadOlderHistory, loadingOlderHistory, olderHistoryError,
  hasNewerHistory = false, loadingNewerHistory = false, onLoadNewerHistory, onJumpToLatest,
  showAnchors = false, anchors, onSelectAnchor, children, ...renderers
}: BotMessageListProps) {
  const copy = uiLabels(labels);
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const jumping = useRef(false);
  const pendingJumpId = useRef<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedNode = useRef<HTMLElement | null>(null);
  const spyFrame = useRef<number | null>(null);
  const latestGroupMessageId = useRef<string | undefined>(undefined);
  const scrollTop = useRef(0);
  const prependAnchor = useRef<{ firstId?: string; node: HTMLElement; top: number } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [slotCount, setSlotCount] = useState(0);
  const [activeAnchorId, setActiveAnchorId] = useState<string>();
  const [loadingAnchorId, setLoadingAnchorId] = useState<string>();
  const anchorsActive = showAnchors || slotCount > 0;
  const registerAnchorSlot = useCallback(() => {
    setSlotCount(count => count + 1);
    return () => setSlotCount(count => Math.max(0, count - 1));
  }, []);
  const loading = history === 'loading' || history === 'idle';
  const resolvedProfile = botProfile ?? (focusBotId ? botProfiles?.get(focusBotId) : undefined);
  const memberItems = useMemo(() => focusBotId !== undefined ? projectBotGroupMember(messages, focusBotId) : undefined, [messages, focusBotId]);
  const visibleAnchors = useMemo(
    () => anchorsActive ? projectViewAnchors(anchors, messages, threads, focusBotId) : EMPTY_ANCHORS,
    [anchorsActive, anchors, messages, threads, focusBotId],
  );
  const firstId = memberItems ? memberItems[0]?.id : messages[0]?.id;
  const last = memberItems ? lastDirectMessage(memberItems) : messages[messages.length - 1];
  latestGroupMessageId.current = threads && !memberItems ? last?.id : undefined;
  const streamingText = last?.role === 'assistant' && !last.complete && last.parts.some(part => part.type === 'text' && part.text);

  const flashNode = useCallback((node: HTMLElement) => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightedNode.current?.removeAttribute('data-anchor-highlight');
    highlightedNode.current = node;
    node.setAttribute('data-anchor-highlight', 'true');
    highlightTimer.current = setTimeout(() => {
      node.removeAttribute('data-anchor-highlight');
      if (highlightedNode.current === node) highlightedNode.current = null;
      highlightTimer.current = null;
    }, 1300);
  }, []);

  const syncActiveAnchor = useCallback(() => {
    if (!anchorsActive || visibleAnchors.length < 2) return;
    const viewport = scroll.current;
    const list = content.current;
    if (!viewport || !list) return;
    const threshold = viewport.getBoundingClientRect().top + 96;
    let firstMounted: string | undefined;
    let matched: string | undefined;
    for (const anchor of visibleAnchors) {
      const el = findTimelineMessage(list, anchor.id);
      if (!el) continue;
      firstMounted ??= anchor.id;
      if (el.getBoundingClientRect().top <= threshold) matched = anchor.id;
    }
    const nextId = matched ?? firstMounted ?? visibleAnchors[visibleAnchors.length - 1]?.id;
    if (nextId) setActiveAnchorId(prev => prev === nextId ? prev : nextId);
  }, [anchorsActive, visibleAnchors]);

  const scheduleSpy = useCallback(() => {
    if (!anchorsActive || visibleAnchors.length < 2) return;
    if (spyFrame.current !== null) return;
    spyFrame.current = requestAnimationFrame(() => {
      spyFrame.current = null;
      syncActiveAnchor();
    });
  }, [anchorsActive, visibleAnchors.length, syncActiveAnchor]);

  useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    if (spyFrame.current !== null) cancelAnimationFrame(spyFrame.current);
    highlightedNode.current?.removeAttribute('data-anchor-highlight');
  }, []);

  const jumpToMountedNode = useCallback((node: HTMLElement, anchorId: string) => {
    const viewport = scroll.current;
    if (!viewport) return;
    jumping.current = true;
    following.current = false;
    setShowLatest(true);
    const offset = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 22;
    viewport.scrollTop = Math.max(0, viewport.scrollTop + offset);
    scrollTop.current = viewport.scrollTop;
    setActiveAnchorId(anchorId);
    flashNode(node);
    requestAnimationFrame(() => { jumping.current = false; });
  }, [flashNode]);

  useBrowserLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    if (pendingJumpId.current) {
      const targetId = pendingJumpId.current;
      const targetNode = findTimelineMessage(content.current, targetId);
      if (targetNode) {
        prependAnchor.current = null;
        pendingJumpId.current = null;
        jumpToMountedNode(targetNode, targetId);
        return;
      }
    }
    const anchor = prependAnchor.current;
    if (anchor && firstId !== anchor.firstId) {
      const node = anchor.node.isConnected ? anchor.node : findTimelineMessage(content.current, anchor.node.dataset.messageId);
      if (node) viewport.scrollTop += node.getBoundingClientRect().top - anchor.top;
      prependAnchor.current = null;
    } else if (!loadingOlderHistory) {
      prependAnchor.current = null;
    }
    if (following.current && !hasNewerHistory) {
      scrollToLatest(viewport, findTimelineMessage(content.current, latestGroupMessageId.current));
    }
    scrollTop.current = viewport.scrollTop;
    syncActiveAnchor();
  }, [messages, focusBotId, firstId, running, subagentRunning, runningBots, history, loadingOlderHistory, hasNewerHistory, jumpToMountedNode, syncActiveAnchor]);

  useBrowserLayoutEffect(() => {
    const node = content.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const viewport = scroll.current;
      if (viewport && following.current && !hasNewerHistory) {
        scrollToLatest(viewport, findTimelineMessage(content.current, latestGroupMessageId.current));
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasNewerHistory]);

  const loadOlderHistory = () => {
    if (!onLoadOlderHistory || loadingOlderHistory) return;
    const viewport = scroll.current;
    const top = viewport?.getBoundingClientRect().top;
    if (top !== undefined && content.current) {
      const node = Array.from(content.current.querySelectorAll<HTMLElement>('[data-message-id]'))
        .find(message => message.getBoundingClientRect().bottom > top);
      if (node) prependAnchor.current = { firstId, node, top: node.getBoundingClientRect().top };
    }
    following.current = false;
    onLoadOlderHistory();
  };

  const handleSelectAnchor = async (anchorId: string) => {
    const existing = findTimelineMessage(content.current, anchorId);
    if (existing) {
      pendingJumpId.current = null;
      jumpToMountedNode(existing, anchorId);
      return;
    }
    if (!onSelectAnchor) return;
    following.current = false;
    setShowLatest(true);
    pendingJumpId.current = anchorId;
    setLoadingAnchorId(anchorId);
    try {
      const found = await onSelectAnchor(anchorId);
      if (found === false && pendingJumpId.current === anchorId) {
        pendingJumpId.current = null;
      }
    } finally {
      setLoadingAnchorId(current => current === anchorId ? undefined : current);
    }
  };

  const botName = (id: string) => botProfiles?.get(id)?.name || id;
  const renderMessage = (message: BotMessage) => {
    const senderId = message.role === 'assistant' ? message.senderBotId ?? message.botId : undefined;
    const senderProfile = threads && !memberItems ? (senderId ? botProfiles?.get(senderId) : undefined) : resolvedProfile;
    return <BotMessageView key={message.renderKey ?? message.id} message={message} labels={copy} senderProfile={senderProfile}
      senderName={threads && !memberItems && senderId ? botName(senderId) : undefined}
      recipientName={threads && !memberItems && message.toBotId ? botName(message.toBotId) : undefined}
      onReply={onReply} {...renderers} />;
  };
  const renderMemberItem = (item: BotGroupMemberItem) => {
    if (item.type === 'message') return renderMessage(item.message);
    const peerProfile = botProfiles?.get(item.peerBotId);
    const peerName = botName(item.peerBotId);
    const prefix = item.direction === 'outgoing' ? copy.sentToBot : copy.receivedFromBot;
    return <div key={item.id} className="bot-peer-message" data-message-id={item.id} data-peer-direction={item.direction}
      role="note" aria-label={`${prefix} ${peerName}`}>
      <span className="bot-peer-pill">
        <span>{prefix}</span>
        <BotAvatar className="bot-peer-avatar" appearance={profileAvatar(peerProfile)} />
        <span className="bot-peer-name">{peerName}</span>
      </span>
    </div>;
  };
  const selectAnchorRef = useRef(handleSelectAnchor);
  selectAnchorRef.current = handleSelectAnchor;
  const triggerSelectAnchor = useCallback((id: string) => {
    void selectAnchorRef.current(id);
  }, []);
  const anchorContext = useMemo(() => ({
    anchors: visibleAnchors,
    activeAnchorId,
    loadingAnchorId,
    onSelectAnchor: triggerSelectAnchor,
    labels: copy,
    register: registerAnchorSlot,
  }), [visibleAnchors, activeAnchorId, loadingAnchorId, triggerSelectAnchor, copy, registerAnchorSlot]);

  const empty = memberItems ? memberItems.length === 0 : messages.length === 0;
  return <div className="bot-timeline">
    <BotAnchorContext.Provider value={anchorContext}>
      {children}
    </BotAnchorContext.Provider>
    {showAnchors && slotCount === 0 && visibleAnchors.length >= 2 && <BotAnchors
      anchors={visibleAnchors}
      activeAnchorId={activeAnchorId}
      loadingAnchorId={loadingAnchorId}
      onSelectAnchor={triggerSelectAnchor}
      labels={copy}
    />}
    <div className="bot-scroll" ref={scroll} role="log" tabIndex={0} aria-label={copy.messages} aria-live="off" aria-busy={loading || loadingOlderHistory || loadingNewerHistory} onScroll={() => {
      const node = scroll.current;
      if (!node) return;
      const goingUp = node.scrollTop < scrollTop.current;
      const goingDown = node.scrollTop > scrollTop.current;
      scrollTop.current = node.scrollTop;
      scheduleSpy();
      if (jumping.current) return;
      if (hasNewerHistory) {
        following.current = false;
        setShowLatest(true);
        if (goingDown && onLoadNewerHistory && !loadingNewerHistory && node.scrollHeight - node.scrollTop - node.clientHeight < 64) {
          onLoadNewerHistory();
        }
      } else {
        const latest = findTimelineMessage(content.current, latestGroupMessageId.current);
        const bounds = node.getBoundingClientRect();
        const latestBottom = latest?.getBoundingClientRect().bottom;
        following.current = latestBottom === undefined
          ? node.scrollHeight - node.scrollTop - node.clientHeight < 64
          : latestBottom >= bounds.top && latestBottom <= bounds.bottom + 64;
        setShowLatest(!following.current);
      }
      if (goingUp && node.scrollTop < 64 && !olderHistoryError) loadOlderHistory();
    }}>
      <div className="bot-message-list" ref={content}>
        {(onLoadOlderHistory || loadingOlderHistory) && <div className="bot-older-history">
          {olderHistoryError && <span role="alert">{olderHistoryError}</span>}
          {loadingOlderHistory ? <span role="status">{copy.loading}</span> : <button className="bot-quiet-button" type="button" onClick={loadOlderHistory}>{copy.olderHistory}</button>}
        </div>}
        {loading && empty && <div className="bot-loading" role="status"><span className="bot-progress-dot" />{copy.loading}</div>}
        {!loading && history !== 'failed' && empty && (emptyState ?? <div className="bot-empty">
          <ConversationAvatar className="bot-empty-avatar" appearance={profileAvatar(resolvedProfile)}
            memberBotIds={focusBotId !== undefined ? undefined : memberBotIds} profiles={botProfiles} />
          <h2>{copy.emptyTitle}</h2><p>{copy.emptyDescription}</p>
        </div>)}
        {memberItems ? memberItems.map(renderMemberItem) : threads ? threads.map(thread => <div key={thread.id} className="bot-thread">
          {thread.root && renderMessage(thread.root)}
          {thread.replies.length > 0 && <div className="bot-thread-replies">
            {!thread.root && <p className="bot-thread-pending">{copy.missingThreadRoot}</p>}
            {thread.replies.map(renderMessage)}
          </div>}
        </div>) : messages.map(renderMessage)}
        {hasNewerHistory && (onLoadNewerHistory || loadingNewerHistory) && <div className="bot-newer-history">
          {loadingNewerHistory ? <span role="status">{copy.loading}</span> : <button className="bot-quiet-button" type="button" onClick={onLoadNewerHistory}>{copy.newerHistory}</button>}
        </div>}
        {!hasNewerHistory && running && !streamingText && (
          <div className="bot-thinking" data-activity="session" role="status">
            <span className="bot-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
            {copy.thinking}
          </div>
        )}
        {!hasNewerHistory && !running && subagentRunning && (() => {
          const count = subagentCount ?? subagents?.length ?? 0;
          return <div className="bot-subagent-status" data-activity="subagent" role="status">
            <span className="bot-subagent-dot" aria-hidden="true" />
            <span>{count > 1 ? copy.subagentRunningCount(count) : copy.subagentRunning}</span>
            {onStopSubagents && <button type="button" className="bot-quiet-button"
              disabled={stopDisabled} onClick={() => void onStopSubagents()}>{copy.stopSubagents}</button>}
          </div>;
        })()}
        {!hasNewerHistory && runningBots && runningBots.length > 0 && <div className="bot-group-thinking" role="status">
          {runningBots.map(bot => {
            const name = botName(bot.botId);
            const activity = bot.activity ?? 'session';
            const isSubagent = activity === 'subagent';
            const label = isSubagent
              ? ((bot.subagentCount ?? 0) > 1 ? copy.subagentWorkingCount(bot.subagentCount!) : copy.subagentWorking)
              : copy.thinking;
            return <div key={bot.botId} className="bot-group-thinking-item" data-activity={activity}>
              <BotAvatar className="bot-peer-avatar" appearance={profileAvatar(botProfiles?.get(bot.botId))} />
              <strong className="bot-peer-name">{name}</strong>
              {isSubagent
                ? <span className="bot-subagent-dot" aria-hidden="true" />
                : <span className="bot-thinking-dots" aria-hidden="true"><i /><i /><i /></span>}
              <span>{label}</span>
              {bot.canStop && onStopBot && <button type="button" className="bot-quiet-button"
                aria-label={`${copy.stop} ${name}`} disabled={stopDisabled}
                onClick={() => void onStopBot(bot.botId)}>{copy.stop}</button>}
            </div>;
          })}
        </div>}
      </div>
    </div>
    {(showLatest || hasNewerHistory) && <button className="bot-latest bot-icon-button" type="button" aria-label={copy.latest} title={copy.latest} onClick={() => {
      pendingJumpId.current = null;
      following.current = true;
      setShowLatest(false);
      if (hasNewerHistory && onJumpToLatest) {
        onJumpToLatest();
        return;
      }
      if (scroll.current) scrollToLatest(scroll.current, findTimelineMessage(content.current, latestGroupMessageId.current));
    }}><Icon name="down" /></button>}
  </div>;
}

export const BotMessageList = Object.assign(MessageList, { Anchors: BotAnchors });

function lastDirectMessage(items: readonly BotGroupMemberItem[]) {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.type === 'message') return item.message;
  }
  return undefined;
}

function findTimelineMessage(content: HTMLElement | null, id: string | undefined) {
  if (id === undefined || !content) return undefined;
  return Array.from(content.querySelectorAll<HTMLElement>('[data-message-id]')).find(message => message.dataset.messageId === id);
}

function scrollToLatest(viewport: HTMLElement, message?: HTMLElement) {
  if (message) {
    const bounds = viewport.getBoundingClientRect();
    const bottom = message.getBoundingClientRect().bottom;
    if (bottom > bounds.bottom || bottom < bounds.top) viewport.scrollTop += bottom - bounds.bottom;
  } else {
    viewport.scrollTop = viewport.scrollHeight;
  }
}

export interface BotChatViewProps extends BotMessageListProps {
  title?: ReactNode;
  headerAvatar?: BotAvatarConfig;
  description?: ReactNode;
  headerActions?: ReactNode;
  composer: ReactNode;
  onDropFiles?: (files: File[]) => void;
  dropDisabled?: boolean;
  connection?: ConversationSnapshot['connection'];
  error?: ReactNode;
  onRetry?: () => void;
  theme?: 'light' | 'dark';
  className?: string;
  style?: CSSProperties;
}

/** Controlled UI: no Provider, API calls, session creation, upload, or auth assumptions. */
function ChatView({ title, headerAvatar, description, headerActions, composer, onDropFiles, dropDisabled = false, connection, error, onRetry, theme = 'light', className = '', style, ...messageProps }: BotChatViewProps) {
  const copy = uiLabels(messageProps.labels);
  const resolvedProfile = messageProps.botProfile ?? (messageProps.focusBotId ? messageProps.botProfiles?.get(messageProps.focusBotId) : undefined);
  const fileDropZone = useBotFileDropZone({
    disabled: dropDisabled,
    onDropFiles,
  });
  return <section
    className={`bot-ui bot-chat ${className}`}
    data-bot-theme={theme}
    data-dragging={fileDropZone.isDragging ? 'true' : undefined}
    style={style}
    {...(onDropFiles ? fileDropZone.dropZoneProps : undefined)}
  >
    <BotFileDropOverlay active={fileDropZone.isDragging} label={copy.dropFiles} />
    {(title || headerActions) && <header className="bot-chat-header"><div className="bot-chat-heading">
      <ConversationAvatar className="bot-header-avatar" appearance={headerAvatar ?? profileAvatar(resolvedProfile)}
        memberBotIds={messageProps.focusBotId !== undefined ? undefined : messageProps.memberBotIds} profiles={messageProps.botProfiles} />
      <div>{title && <h1>{title}</h1>}{description && <p>{description}</p>}</div></div><div className="bot-header-actions">{headerActions}</div></header>}
    <BotMessageList {...messageProps} />
    <div className="bot-chat-footer"><div className="bot-content-width">
      {connection === 'reconnecting' && <p className="bot-connection" role="status"><span className="bot-progress-dot" />{copy.reconnecting}</p>}
      {(error || connection === 'failed') && <div className="bot-notice" role="alert"><Icon name="alert" /><div>{error || copy.connectionFailed}</div>{onRetry && <button type="button" className="bot-quiet-button" onClick={onRetry}>{copy.retry}</button>}</div>}
      <ChatFileHandler.Provider value={dropDisabled ? undefined : onDropFiles}>{composer}</ChatFileHandler.Provider>
    </div></div>
  </section>;
}

export const BotChatView = Object.assign(ChatView, { Anchors: BotAnchors });

export interface BotChatProps extends Omit<
  BotChatViewProps,
  | 'messages' | 'threads' | 'focusBotId' | 'memberBotIds' | 'runningBots' | 'onStopBot' | 'stopDisabled'
  | 'history' | 'running' | 'subagentRunning' | 'subagentCount' | 'subagents' | 'onStopSubagents'
  | 'connection' | 'error' | 'onRetry' | 'composer'
  | 'anchors' | 'onSelectAnchor' | 'hasNewerHistory' | 'loadingNewerHistory' | 'onLoadNewerHistory' | 'onJumpToLatest'
> {
  conversationId?: string | null;
  attachments?: readonly BotComposerAttachment[];
  onAttach?: () => void;
  onDropFiles?: (files: File[]) => void;
  onRemoveAttachment?: (id: string) => void;
  /**
   * Optional async preparation hook (typically `attachments.prepareForSend` from `useBotAttachments`).
   * When provided, Send stays clickable while attachments are uploading, enters a loading state,
   * and transmits the message together with all attachments once uploads succeed.
   */
  onPrepareAttachments?: () => Promise<BotAttachmentPrepareResult>;
  onAttachmentsSent?: (ids: readonly string[]) => void;
  composerFooter?: ReactNode;
  submitOnEnter?: boolean;
  showSuggestions?: boolean;
  formatError?: (error: BotSdkError) => ReactNode;
}

/** Convenience binding only. The existing hook remains the sole runtime-state owner. */
function Chat({ conversationId, attachments = [], onAttach, onDropFiles, onRemoveAttachment, onPrepareAttachments, onAttachmentsSent, composerFooter, submitOnEnter, showSuggestions = true, formatError, ...viewProps }: BotChatProps) {
  const chat = useBotEvents({ conversationId });
  const { botId, profiles } = useBotProfiles();
  const profile = viewProps.botProfile ?? (botId ? profiles.get(botId) : undefined);
  const copy = uiLabels(viewProps.labels);
  // Draft ownership follows the hook's stable command, which changes with client/Bot/conversation.
  const [draft, setDraft] = useState({ owner: chat.sendMessage, text: '' });
  const [dismissedTurnId, setDismissedTurnId] = useState<string | undefined>();
  const owner = useRef({ command: chat.sendMessage, version: 0 });
  if (owner.current.command !== chat.sendMessage) owner.current = { command: chat.sendMessage, version: owner.current.version + 1 };
  const text = draft.owner === chat.sendMessage ? draft.text : '';
  const running = isBotSessionRunning(chat.sessionStatus, chat.stopReason);
  const subagentRunning = isBotSubagentRunning(chat.subagentStatus);
  const latestTurnId = chat.messages[chat.messages.length - 1]?.id;
  const visibleSuggestions = showSuggestions && latestTurnId && dismissedTurnId !== latestTurnId
    ? chat.suggestions
    : undefined;
  const stopConversation = async () => { try { await chat.interrupt(); } catch { /* Reported by the SDK snapshot. */ } };
  const composerProps: BotComposerProps = {
    value: text, onValueChange: value => setDraft({ owner: chat.sendMessage, text: value }),
    suggestions: visibleSuggestions,
    onDismissSuggestions: latestTurnId ? () => setDismissedTurnId(latestTurnId) : undefined,
    async onSelectSuggestion(suggestion) {
      if (suggestion.action === 'send') {
        try {
          await chat.sendMessage({ text: suggestion.text });
        } catch { return; }
        return;
      }
      setDraft({ owner: chat.sendMessage, text: suggestion.text });
      if (suggestion.action === 'upload') onAttach?.();
    },
    async onSubmit() {
      const submit = chat.sendMessage;
      const clearText = () => setDraft(previous =>
        previous.owner === submit && previous.text === text ? { owner: submit, text: '' } : previous);
      const prepared = onPrepareAttachments
        ? await prepareChatDraft(text, onDropFiles, onPrepareAttachments, clearText)
        : readyChatDraft(text, attachments);
      if (!prepared || owner.current.command !== submit || (!prepared.text.trim() && !prepared.attachments.length)) return;
      try {
        await submit({ text: prepared.text, attachments: prepared.attachments });
      } catch { return; } // The SDK snapshot reports the failure; preserve the current draft.
      if (owner.current.command !== submit) return;
      if (prepared.text) clearText();
      onAttachmentsSent?.(prepared.ids);
    },
    onStop: stopConversation,
    onAttach, onRemoveAttachment, attachments, allowSubmitWhileUploading: Boolean(onPrepareAttachments),
    running, sending: chat.sending,
    disabled: chat.history !== 'ready', labels: copy, footer: composerFooter, submitOnEnter,
  };
  const isWriteFailure = chat.error?.operation === 'sendMessage' || chat.error?.operation === 'interrupt' || chat.error?.outcome === 'unknown';
  const history = conversationId === null || conversationId === '' ? 'ready' : chat.history;
  const onDownloadFile: BotMessageRenderers['onDownloadFile'] = (chat.getFileDownloadUrl || chat.downloadFile)
    ? (id, filename) => downloadChatFile(
        chat.downloadFile ? () => chat.downloadFile?.(id) : undefined,
        filename,
        chat.getFileDownloadUrl ? () => chat.getFileDownloadUrl?.(id, { disposition: 'attachment' }) : undefined,
      )
    : undefined;
  const onOpenMediaUrl: BotMessageRenderers['onOpenMediaUrl'] = chat.getFileDownloadUrl
    ? async (id, opts) => chat.getFileDownloadUrl?.(id, { ...opts, disposition: 'inline' })
    : undefined;
  const onAuthorizeConnector: BotMessageRenderers['onAuthorizeConnector'] = chat.connectorAuthorization &&
    (card => openConnectorAuthorization(() => chat.connectorAuthorization?.(card)));
  const onFinishConnector: BotMessageRenderers['onFinishConnector'] = chat.finishConnector && (async (card, cancel, _message, options) => {
    const result = await chat.finishConnector?.(card, cancel, options);
    if (!result) throw new Error('Authorization is unavailable');
    return result;
  });
  const onLoadConnectorAction: BotMessageRenderers['onLoadConnectorAction'] = chat.connectorAuthorization &&
    (async card => (await chat.connectorAuthorization?.(card)) || undefined);
  const onSubmitConnectorSecrets: BotMessageRenderers['onSubmitConnectorSecrets'] = chat.submitConnectorSecrets &&
    (async (card, secrets) => {
      const result = await chat.submitConnectorSecrets?.(card, secrets);
      if (!result) throw new Error('Authorization is unavailable');
      return result;
    });
  return <BotChatView key={owner.current.version} title={profile?.name} headerAvatar={profileAvatar(profile)}
    botProfile={profile} botProfiles={profiles} onDownloadFile={onDownloadFile}
    peekMediaPreview={chat.peekMediaPreview} onLoadMediaPreview={chat.loadMediaPreview} onOpenMediaUrl={onOpenMediaUrl}
    onAuthorizeConnector={onAuthorizeConnector} onFinishConnector={onFinishConnector}
    onLoadConnectorAction={onLoadConnectorAction} onSubmitConnectorSecrets={onSubmitConnectorSecrets}
    onAnswerQuestion={(question_id, text, _message, detail) =>
      chat.sendMessage({
        question_id,
        text,
        ...(detail?.answers ? { question_answers: detail.answers } : {}),
        ...(detail?.skipped ? { question_skipped: true } : {}),
      })}
    {...viewProps} messages={chat.messages} anchors={chat.anchors} onSelectAnchor={chat.jumpToMessage}
    history={history} running={running} subagentRunning={subagentRunning} subagents={chat.subagents}
    onStopSubagents={subagentRunning ? stopConversation : undefined} stopDisabled={chat.sending}
    onLoadOlderHistory={chat.hasOlderHistory ? chat.loadOlderHistory : undefined} loadingOlderHistory={chat.loadingOlderHistory}
    olderHistoryError={chat.olderHistoryError ? (formatError?.(chat.olderHistoryError) ?? copy.requestFailed) : undefined}
    hasNewerHistory={chat.hasNewerHistory} loadingNewerHistory={chat.loadingNewerHistory}
    onLoadNewerHistory={chat.hasNewerHistory ? chat.loadNewerHistory : undefined} onJumpToLatest={chat.jumpToLatest}
    connection={chat.connection} error={chat.error ? (formatError ? formatError(chat.error) : chat.error.outcome === 'unknown' ? copy.requestUnknown : copy.requestFailed) : undefined}
    onRetry={isWriteFailure ? undefined : chat.retryConnection}
    onDropFiles={onDropFiles}
    dropDisabled={chat.history !== 'ready' || chat.sending}
    composer={<BotComposer {...composerProps} />} />;
}

export const BotChat = Object.assign(Chat, { Anchors: BotAnchors });

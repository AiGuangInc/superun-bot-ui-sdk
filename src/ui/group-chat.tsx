import { useRef, useState } from 'react';
import { getBotActivityState, isBotSessionRunning, isBotSubagentRunning } from '../core/client.js';
import type { BotMessage } from '../core/types.js';
import { useBotGroup, useBotProfiles } from '../react/index.js';
import { downloadChatFile, openConnectorAuthorization } from './actions.js';
import { BotAnchors } from './anchors.js';
import { profileAvatar } from './avatar.js';
import { BotChatView } from './chat.js';
import type { BotChatProps, BotRunningMember } from './chat.js';
import { BotComposer } from './composer.js';
import type { BotMessageRenderers } from './types.js';
import { uiLabels } from './types.js';

export interface BotGroupChatProps extends Omit<BotChatProps, 'conversationId' | 'botProfile' | 'onReply' | 'onAttach' | 'onDropFiles'> {
  groupId: string;
  memberBotIds?: readonly string[];
  onAttach?: (toBotId?: string) => void;
  onDropFiles?: (files: File[], toBotId?: string) => void;
}

export interface BotGroupMemberChatProps extends Omit<BotChatProps, 'conversationId' | 'onReply' | 'onAttach' | 'onDropFiles'> {
  groupId: string;
  botId: string;
  onAttach?: (toBotId: string) => void;
  onDropFiles?: (files: File[], toBotId: string) => void;
}

function GroupChatBinding({ groupId, ...props }: BotGroupChatProps) {
  const group = useBotGroup(groupId);
  const owner = useRef({ send: group.sendMessage, version: 0 });
  if (owner.current.send !== group.sendMessage) {
    owner.current = { send: group.sendMessage, version: owner.current.version + 1 };
  }
  return <GroupChat key={owner.current.version} groupId={groupId} group={group} {...props} />;
}

function GroupMemberChatBinding({ groupId, botId, ...props }: BotGroupMemberChatProps) {
  const group = useBotGroup(groupId);
  const owner = useRef({ send: group.sendMessage, botId, version: 0 });
  if (owner.current.send !== group.sendMessage || owner.current.botId !== botId) {
    owner.current = { send: group.sendMessage, botId, version: owner.current.version + 1 };
  }
  return <GroupMemberChat key={owner.current.version} groupId={groupId} group={group} botId={botId} {...props} />;
}

export const BotGroupChat = Object.assign(GroupChatBinding, { Anchors: BotAnchors });
export const BotGroupMemberChat = Object.assign(GroupMemberChatBinding, { Anchors: BotAnchors });

function groupMessageActions(group: ReturnType<typeof useBotGroup>): Pick<
  BotMessageRenderers,
  | 'onDownloadFile' | 'peekMediaPreview' | 'onLoadMediaPreview' | 'onOpenMediaUrl' | 'onAuthorizeConnector' | 'onFinishConnector'
  | 'onLoadConnectorAction' | 'onSubmitConnectorSecrets' | 'onAnswerQuestion'
> {
  return {
    onDownloadFile: (group.getFileDownloadUrl || group.downloadFile)
      ? (id, filename, message) => downloadChatFile(
          group.downloadFile && message ? () => group.downloadFile?.(message, id) : undefined,
          filename,
          group.getFileDownloadUrl ? () => group.getFileDownloadUrl?.(id, { disposition: 'attachment' }) : undefined,
        )
      : undefined,
    peekMediaPreview: group.peekMediaPreview,
    onLoadMediaPreview: group.loadMediaPreview,
    onOpenMediaUrl: group.getFileDownloadUrl
      ? async (id, opts) => group.getFileDownloadUrl?.(id, { ...opts, disposition: 'inline' })
      : undefined,
    onAuthorizeConnector: group.connectorAuthorization && ((card, message) =>
      openConnectorAuthorization(() => message ? group.connectorAuthorization?.(message, card) : undefined)),
    onFinishConnector: group.finishConnector && (async (card, cancel, message, options) => {
      const result = message ? await group.finishConnector?.(message, card, cancel, options) : undefined;
      if (!result) throw new Error('Authorization is unavailable');
      return result;
    }),
    onLoadConnectorAction: group.connectorAuthorization && (async (card, message) =>
      message ? (await group.connectorAuthorization?.(message, card)) || undefined : undefined),
    onSubmitConnectorSecrets: group.submitConnectorSecrets && (async (card, secrets, message) => {
      const result = message ? await group.submitConnectorSecrets?.(message, card, secrets) : undefined;
      if (!result) throw new Error('Authorization is unavailable');
      return result;
    }),
    onAnswerQuestion: (id, answer, message, detail) =>
      message ? group.answerQuestion(message, id, answer, detail) : Promise.reject(new Error('Question is unavailable')),
  };
}

function isGroupWriteFailure(error: ReturnType<typeof useBotGroup>['error']) {
  return Boolean(error && (['sendGroupMessage', 'sendMessage', 'interrupt'].includes(error.operation) || error.outcome === 'unknown'));
}

function hasBotConversation(messages: readonly BotMessage[], groupId: string, botId: string) {
  return messages.some(message => message.groupId === groupId && message.botId === botId && Boolean(message.conversationId));
}

function GroupChat({
  groupId, group, memberBotIds, attachments = [], onAttach, onDropFiles, onRemoveAttachment, onPrepareAttachments, onAttachmentsSent,
  composerFooter, submitOnEnter, showSuggestions = true, formatError, ...viewProps
}: BotGroupChatProps & { group: ReturnType<typeof useBotGroup> }) {
  const { profiles } = useBotProfiles();
  const botProfiles = viewProps.botProfiles ?? profiles;
  const labels = uiLabels(viewProps.labels);
  const [draft, setDraft] = useState('');
  const [reply, setReply] = useState<BotMessage>();
  const [recipient, setRecipient] = useState('');
  const [dismissedTurnId, setDismissedTurnId] = useState<string | undefined>();
  const toBotId = memberBotIds?.includes(recipient) ? recipient : undefined;
  const composerContainer = useRef<HTMLDivElement>(null);
  const latestTurnId = group.messages[group.messages.length - 1]?.id;
  const visibleSuggestions = showSuggestions && !toBotId && !reply && latestTurnId && dismissedTurnId !== latestTurnId
    ? group.suggestions
    : undefined;
  const targetName = (id: string) => botProfiles.get(id)?.name || id;
  const replySender = reply?.senderBotId ?? reply?.botId;
  const replyText = reply?.parts.find(part => part.type === 'text')?.text;
  const replyLabel = reply?.role === 'user' ? labels.you : replySender ? targetName(replySender) : labels.assistant;
  const writeFailure = isGroupWriteFailure(group.error);
  const orderedIds = [...new Set([...(memberBotIds ?? []), ...Object.keys(group.botStatuses)])];
  const runningBots: BotRunningMember[] = orderedIds.flatMap(id => {
    const state = group.botStatuses[id];
    const activity = getBotActivityState(state?.status, state?.stopReason, state?.subagentStatus);
    if (activity === 'idle') return [];
    const subagentCount = state?.activeSubagentCount ?? state?.subagents?.length;
    return [{
      botId: id,
      canStop: Boolean(state?.conversationId || hasBotConversation(group.messages, groupId, id)),
      activity,
      ...(subagentCount !== undefined ? { subagentCount } : {}),
    }];
  });
  const selectedStatus = toBotId ? group.botStatuses[toBotId] : undefined;
  const selectedRunning = isBotSessionRunning(selectedStatus?.status, selectedStatus?.stopReason);
  const selectedCanStop = Boolean(toBotId && (selectedStatus?.conversationId || hasBotConversation(group.messages, groupId, toBotId)));
  const stopBot = async (targetBotId: string) => {
    try { await group.interrupt(targetBotId); } catch { /* Reported by the SDK snapshot. */ }
  };

  return <BotChatView
    {...groupMessageActions(group)}
    {...viewProps}
    botProfiles={botProfiles} memberBotIds={memberBotIds} messages={group.messages} threads={group.threads} history={group.history}
    anchors={group.anchors} onSelectAnchor={group.jumpToMessage}
    runningBots={runningBots} onStopBot={stopBot} stopDisabled={group.sending}
    onReply={message => {
      setReply(message);
      composerContainer.current?.querySelector('textarea')?.focus();
    }}
    onLoadOlderHistory={group.hasOlderHistory ? group.loadOlderHistory : undefined} loadingOlderHistory={group.loadingOlderHistory}
    olderHistoryError={group.olderHistoryError ? (formatError?.(group.olderHistoryError) ?? labels.requestFailed) : undefined}
    hasNewerHistory={group.hasNewerHistory} loadingNewerHistory={group.loadingNewerHistory}
    onLoadNewerHistory={group.hasNewerHistory ? group.loadNewerHistory : undefined} onJumpToLatest={group.jumpToLatest}
    connection={group.connection}
    error={group.error ? (formatError?.(group.error) ?? (group.error.outcome === 'unknown' ? labels.requestUnknown : labels.requestFailed)) : undefined}
    onRetry={writeFailure ? undefined : group.retryConnection}
    onDropFiles={onDropFiles ? files => onDropFiles(files, toBotId) : undefined}
    dropDisabled={group.history !== 'ready' || group.sending}
    composer={<div ref={composerContainer}>
      {(reply || !!memberBotIds?.length) && <div className="bot-group-composer-context">
        {reply && <div className="bot-reply-context">
          <span><strong>{labels.replyingTo(replyLabel)}</strong>{replyText && <span>{replyText}</span>}</span>
          <button type="button" className="bot-quiet-button" onClick={() => setReply(undefined)}>{labels.cancelReply}</button>
        </div>}
        {!!memberBotIds?.length && <label className="bot-group-recipient">
          <span>{labels.recipient}</span>
          <select value={toBotId ?? ''} onChange={event => setRecipient(event.target.value)} disabled={group.sending}>
            <option value="">{labels.groupLeader}</option>
            {memberBotIds.map(id => <option key={id} value={id}>{targetName(id)}</option>)}
          </select>
        </label>}
      </div>}
      <BotComposer value={draft} onValueChange={setDraft} labels={labels} footer={composerFooter} submitOnEnter={submitOnEnter}
        suggestions={visibleSuggestions}
        onDismissSuggestions={latestTurnId ? () => setDismissedTurnId(latestTurnId) : undefined}
        onSelectSuggestion={async suggestion => {
          if (suggestion.action === 'send') {
            try {
              await group.sendMessage({ text: suggestion.text });
            } catch { return; }
            return;
          }
          setDraft(suggestion.text);
          if (suggestion.action === 'upload') onAttach?.(toBotId);
        }}
        onAttach={onAttach && (() => onAttach(toBotId))} onRemoveAttachment={onRemoveAttachment}
        attachments={attachments} allowSubmitWhileUploading={Boolean(onPrepareAttachments)} running={selectedRunning}
        onStop={selectedCanStop && toBotId ? () => stopBot(toBotId) : undefined}
        sending={group.sending} disabled={group.history !== 'ready'}
        onSubmit={async () => {
          let sentIds: readonly string[];
          let sentAttachments;
          if (onPrepareAttachments) {
            const prepared = await onPrepareAttachments();
            if (prepared.status !== 'ready' || !composerContainer.current) return;
            sentIds = prepared.ids;
            sentAttachments = prepared.attachments;
          } else {
            const sent = attachments.filter(file => file.status === 'ready');
            sentIds = sent.map(file => file.id);
            sentAttachments = sent.map(file => file.attachment);
          }
          if (!draft.trim() && !sentAttachments.length) return;
          try {
            await group.sendMessage({
              text: draft,
              attachments: sentAttachments,
              ...(reply?.messageId && { reply_to_message_id: reply.messageId }),
              ...(toBotId && { to_bot_id: toBotId }),
            });
          } catch { return; }
          if (!composerContainer.current) return;
          setDraft(current => current === draft ? '' : current);
          setReply(current => current === reply ? undefined : current);
          onAttachmentsSent?.(sentIds);
        }} />
    </div>}
  />;
}

function GroupMemberChat({
  groupId, group, botId, attachments = [], onAttach, onDropFiles, onRemoveAttachment, onPrepareAttachments, onAttachmentsSent,
  composerFooter, submitOnEnter, formatError, title, headerAvatar, botProfile, ...viewProps
}: BotGroupMemberChatProps & { group: ReturnType<typeof useBotGroup> }) {
  const { profiles } = useBotProfiles();
  const botProfiles = viewProps.botProfiles ?? profiles;
  const profile = botProfile ?? (botId ? botProfiles.get(botId) : undefined);
  const labels = uiLabels(viewProps.labels);
  const [draft, setDraft] = useState('');
  const composerContainer = useRef<HTMLDivElement>(null);
  const writeFailure = isGroupWriteFailure(group.error);
  const botStatus = botId ? group.botStatuses[botId] : undefined;
  const running = isBotSessionRunning(botStatus?.status, botStatus?.stopReason);
  const subagentRunning = isBotSubagentRunning(botStatus?.subagentStatus);
  const canStop = Boolean(botId && (botStatus?.conversationId || hasBotConversation(group.messages, groupId, botId)));
  const stopMember = async () => { try { await group.interrupt(botId); } catch { /* Reported by the SDK snapshot. */ } };

  return <BotChatView
    {...groupMessageActions(group)}
    {...viewProps}
    title={title ?? profile?.name}
    headerAvatar={headerAvatar ?? profileAvatar(profile)}
    botProfile={profile}
    botProfiles={botProfiles}
    focusBotId={botId}
    messages={group.messages}
    anchors={group.anchors}
    onSelectAnchor={group.jumpToMessage}
    history={group.history}
    running={running}
    subagentRunning={subagentRunning}
    subagentCount={botStatus?.activeSubagentCount}
    subagents={botStatus?.subagents}
    onStopSubagents={canStop && subagentRunning ? stopMember : undefined}
    stopDisabled={group.sending}
    onLoadOlderHistory={group.hasOlderHistory ? group.loadOlderHistory : undefined}
    loadingOlderHistory={group.loadingOlderHistory}
    olderHistoryError={group.olderHistoryError ? (formatError?.(group.olderHistoryError) ?? labels.requestFailed) : undefined}
    hasNewerHistory={group.hasNewerHistory}
    loadingNewerHistory={group.loadingNewerHistory}
    onLoadNewerHistory={group.hasNewerHistory ? group.loadNewerHistory : undefined}
    onJumpToLatest={group.jumpToLatest}
    connection={group.connection}
    error={group.error ? (formatError?.(group.error) ?? (group.error.outcome === 'unknown' ? labels.requestUnknown : labels.requestFailed)) : undefined}
    onRetry={writeFailure ? undefined : group.retryConnection}
    onDropFiles={onDropFiles ? files => onDropFiles(files, botId) : undefined}
    dropDisabled={group.history !== 'ready' || group.sending || !botId}
    composer={<div ref={composerContainer}>
      <BotComposer value={draft} onValueChange={setDraft} labels={labels} footer={composerFooter} submitOnEnter={submitOnEnter}
        onAttach={onAttach && (() => onAttach(botId))} onRemoveAttachment={onRemoveAttachment}
        attachments={attachments} allowSubmitWhileUploading={Boolean(onPrepareAttachments)} running={running}
        onStop={canStop ? stopMember : undefined}
        sending={group.sending} disabled={group.history !== 'ready' || !botId}
        onSubmit={async () => {
          let sentIds: readonly string[];
          let sentAttachments;
          if (onPrepareAttachments) {
            const prepared = await onPrepareAttachments();
            if (prepared.status !== 'ready' || !composerContainer.current) return;
            sentIds = prepared.ids;
            sentAttachments = prepared.attachments;
          } else {
            const sent = attachments.filter(file => file.status === 'ready');
            sentIds = sent.map(file => file.id);
            sentAttachments = sent.map(file => file.attachment);
          }
          if (!draft.trim() && !sentAttachments.length) return;
          try {
            await group.sendMessage({
              text: draft,
              attachments: sentAttachments,
              to_bot_id: botId,
            });
          } catch { return; }
          if (!composerContainer.current) return;
          setDraft(current => current === draft ? '' : current);
          onAttachmentsSent?.(sentIds);
        }} />
    </div>}
  />;
}

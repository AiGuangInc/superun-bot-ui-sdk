import type {
  BotContent, BotEvent, BotMessage, BotMessageAnchor, BotMessagePart,
  BotQuestionItem, BotSuggestion, BotSuggestionAction,
} from './types.js';

const MAX_ANCHOR_PREVIEW = 140;
const MAX_SUGGESTIONS = 3;
const MAX_SUGGESTION_LABEL = 80;
const MAX_SUGGESTION_TEXT = 500;
export const EMPTY_SUGGESTIONS: readonly BotSuggestion[] = Object.freeze([]);

function collapsePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_ANCHOR_PREVIEW);
}

export function extractUserAnchor(event: BotEvent): BotMessageAnchor | undefined {
  if (event.type !== 'user.message') return undefined;
  const id = typeof event.message_id === 'string' ? event.message_id : event.id;
  if (!id) return undefined;
  const texts: string[] = [];
  let hasAttachment = false;
  let attachmentName: string | undefined;
  for (const item of event.content ?? []) {
    if (item.type === 'text' || (item.type === undefined && typeof item.text === 'string')) {
      if (item.text) texts.push(item.text);
    } else if (item.type === 'image' || item.type === 'document') {
      hasAttachment = true;
      if (!attachmentName && typeof item.title === 'string' && item.title.trim()) attachmentName = item.title.trim();
    }
  }
  return Object.freeze({
    id,
    preview: collapsePreview(texts.join(' ')),
    ...(attachmentName ? { attachmentName } : {}),
    ...(hasAttachment ? { hasAttachment: true } : {}),
    ...(typeof event.bot_id === 'string' ? { botId: event.bot_id } : {}),
    ...(typeof event.to_bot_id === 'string' ? { toBotId: event.to_bot_id } : {}),
    ...(typeof event.reply_to_message_id === 'string' ? { replyToMessageId: event.reply_to_message_id } : {}),
    ...(typeof event.processed_at === 'string' ? { createdAt: event.processed_at } : {}),
  });
}

export function extractMessageAnchor(message: BotMessage): BotMessageAnchor | undefined {
  if (message.role !== 'user') return undefined;
  const texts: string[] = [];
  let hasAttachment = false;
  let attachmentName: string | undefined;
  for (const part of message.parts) {
    if (part.type === 'text' && part.text) texts.push(part.text);
    else if (part.type === 'image' || part.type === 'document') {
      hasAttachment = true;
      if (!attachmentName && part.name?.trim()) attachmentName = part.name.trim();
    }
  }
  return Object.freeze({
    id: message.id,
    preview: collapsePreview(texts.join(' ')),
    ...(attachmentName ? { attachmentName } : {}),
    ...(hasAttachment ? { hasAttachment: true } : {}),
    ...(message.botId ? { botId: message.botId } : {}),
    ...(message.toBotId ? { toBotId: message.toBotId } : {}),
    ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
  });
}

/** Client view only. Durable messages replace their live partials using the native ID. */
export class MessageProjection {
  private messages = new Map<string, BotMessage>();
  private answered = new Set<string>();
  private skipped = new Set<string>();
  private cardRevisions = new Map<string, bigint>();
  private results = new Map<string, BotEvent>();
  private previewKeys = new Map<string, string>();

  snapshot(): readonly BotMessage[] { return [...this.messages.values()]; }

  isStreaming(id: string): boolean { return this.messages.get(id)?.complete === false; }

  hasPreviews(): boolean { return this.previewKeys.size > 0; }

  clearPreviews(): boolean {
    if (this.previewKeys.size === 0) return false;
    let changed = false;
    for (const msgId of this.previewKeys.values()) {
      changed = this.messages.delete(msgId) || changed;
    }
    this.previewKeys.clear();
    return changed;
  }

  seedAnswered(questionIds: readonly string[]): void {
    for (const id of questionIds) {
      this.answered.add(id);
      const question = this.messages.get(id);
      if (question) {
        this.messages.set(id, {
          ...question,
          parts: question.parts.map(part => part.type === 'question' ? { ...part, answered: true } : part),
        });
      }
    }
  }

  applyConnectorUpdates(cards: readonly BotEvent[]): boolean {
    let changed = false;
    for (const card of cards) {
      if (typeof card.card_id === 'string' && this.messages.has(card.card_id)) {
        changed = this.apply(card) || changed;
      }
    }
    return changed;
  }

  prepend(events: readonly BotEvent[]): boolean {
    const previousIds = new Set(this.messages.keys());
    const savedPreviews = this.previewKeys;
    this.previewKeys = new Map();
    let changed = false;
    try {
      for (const event of events) {
        if (event.type !== 'user.interrupt') changed = this.apply(event) || changed;
      }
    } finally {
      this.previewKeys = savedPreviews;
    }
    if (!changed) return false;
    const older: [string, BotMessage][] = [];
    const existing: [string, BotMessage][] = [];
    for (const entry of this.messages) (previousIds.has(entry[0]) ? existing : older).push(entry);
    this.messages = new Map([...older, ...existing]);
    return true;
  }

  apply(event: BotEvent, liveTarget?: import('./types.js').BotConnectorCard['liveTarget']): boolean {
    if (event.type === 'user.interrupt') {
      let changed = this.clearPreviews();
      for (const [id, message] of this.messages) {
        if (message.complete) continue;
        this.messages.set(id, { ...message, complete: true, parts: message.parts.map(part =>
          part.type === 'tool' && part.state === 'input-available' ? { ...part, state: 'interrupted' } : part,
        ) });
        changed = true;
      }
      return changed;
    }
    if (event.type === 'bot.message_preview') {
      const previewId = typeof event.preview_id === 'string' ? event.preview_id : '';
      if (!previewId) return false;
      const msgId = `preview:${previewId}`;
      if (event.status === 'aborted') {
        this.previewKeys.delete(previewId);
        return this.messages.delete(msgId);
      }
      const deltaText = typeof event.delta === 'string' ? event.delta : '';
      if ((event.status !== undefined && event.status !== 'streaming') || !deltaText) return false;
      const previous = this.messages.get(msgId);
      const prevText = (previous?.parts ?? []).filter(p => p.type === 'text').map(p => p.text).join('');
      this.previewKeys.set(previewId, msgId);
      this.messages.set(msgId, {
        id: msgId,
        renderKey: msgId,
        role: 'assistant',
        complete: false,
        ...(previous?.botId ? { botId: previous.botId } : {}),
        ...(previous?.conversationId ? { conversationId: previous.conversationId } : {}),
        ...(previous?.groupId ? { groupId: previous.groupId } : {}),
        ...messageScope(event),
        ...(typeof event.sender_bot_id === 'string' ? { senderBotId: event.sender_bot_id } : previous?.senderBotId ? { senderBotId: previous.senderBotId } : {}),
        ...(typeof event.reply_to_message_id === 'string' ? { replyToMessageId: event.reply_to_message_id } : previous?.replyToMessageId ? { replyToMessageId: previous.replyToMessageId } : {}),
        parts: [{ type: 'text', text: prevText + deltaText }],
        ...(event.session_thread_id ? { threadId: event.session_thread_id } : previous?.threadId ? { threadId: previous.threadId } : {}),
      });
      return true;
    }
    if (event.type === 'event_start') {
      const started = event.event as BotEvent | undefined;
      if (started?.id && started.type === 'agent.message' && !this.messages.has(started.id)) {
        this.messages.set(started.id, this.message(started, false));
        return true;
      }
    }
    if (event.type === 'event_delta') {
      const id = typeof event.event_id === 'string' ? event.event_id : '';
      const delta = event.delta as { content?: { text?: string } } | undefined;
      const previous = this.messages.get(id);
      if (!id || previous?.complete || !delta?.content?.text) return false;
      const text = (previous?.parts ?? []).filter(p => p.type === 'text').map(p => p.text).join('');
      this.messages.set(id, {
        id, role: 'assistant', complete: false,
        parts: [{ type: 'text', text: text + delta.content.text }],
        ...(previous?.threadId ? { threadId: previous.threadId } : {}),
      });
      return true;
    }
    if (event.type === 'bot.connector' && typeof event.card_id === 'string' &&
        typeof event.connector_key === 'string' && typeof event.status === 'string' && event.id && /^(be|ge)_\d+$/.test(event.id)) {
      const revision = BigInt(event.id.slice(3));
      if ((this.cardRevisions.get(event.card_id) ?? -1n) >= revision) return false;
      this.cardRevisions.set(event.card_id, revision);
      this.messages.set(event.card_id, {
        id: event.card_id, role: 'assistant', complete: true,
        ...messageScope(event),
        parts: [{ type: 'connector', card: {
          id: event.card_id, key: event.connector_key, status: event.status,
          ...(liveTarget && { liveTarget }),
          ...(typeof event.action_id === 'string' && { actionId: event.action_id }),
          ...(typeof event.expires_at === 'string' && { expiresAt: event.expires_at }),
        } }],
      });
      return true;
    }
    if (event.type === 'bot.question' && typeof event.question_id === 'string' && typeof event.question === 'string') {
      const questionId = event.question_id;
      const options = Array.isArray(event.options) ? event.options.filter((item): item is string => typeof item === 'string') : [];
      const multiSelect = Boolean(event.multi_select ?? event.multiSelect);
      const allowOther = Boolean(event.allow_other ?? event.allowOther);
      const rawQuestions = Array.isArray(event.questions) ? event.questions : [];
      const parsedQuestions = rawQuestions.flatMap((entry): BotQuestionItem[] => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
        const record = entry as Record<string, unknown>;
        if (typeof record.question !== 'string' || !record.question.trim()) return [];
        const itemOptions = Array.isArray(record.options)
          ? record.options.filter((item): item is string => typeof item === 'string')
          : [];
        return [{
          question: record.question,
          options: itemOptions,
          multiSelect: Boolean(record.multi_select ?? record.multiSelect),
          allowOther: Boolean(record.allow_other ?? record.allowOther),
        }];
      });
      const questions: BotQuestionItem[] = parsedQuestions.length > 0
        ? parsedQuestions
        : [{ question: event.question, options, multiSelect, allowOther }];
      this.messages.set(questionId, {
        id: questionId, role: 'assistant', complete: true,
        ...messageScope(event),
        parts: [{
          type: 'question',
          questionId,
          question: event.question,
          options,
          ...(multiSelect ? { multiSelect: true } : {}),
          ...(allowOther ? { allowOther: true } : {}),
          questions,
          answered: this.answered.has(questionId),
          ...(this.skipped.has(questionId) ? { skipped: true } : {}),
        }],
      });
      return true;
    }
    if (event.id && ['user.message', 'bot.message', 'agent.message'].includes(event.type)) {
      const message = this.message(event, true);
      if (event.type === 'bot.message' && !event.to_bot_id && !this.messages.has(message.id) && this.previewKeys.size > 0) {
        let targetPreviewId: string | undefined;
        let targetMsgId: string | undefined;
        if (typeof event.preview_id === 'string' && this.previewKeys.has(event.preview_id)) {
          targetPreviewId = event.preview_id;
          targetMsgId = this.previewKeys.get(event.preview_id);
        } else {
          const oldest = this.previewKeys.entries().next().value;
          if (oldest) {
            [targetPreviewId, targetMsgId] = oldest;
          }
        }
        if (targetPreviewId !== undefined && targetMsgId !== undefined) {
          this.previewKeys.delete(targetPreviewId);
          const replaced = new Map<string, BotMessage>();
          let inserted = false;
          for (const [k, v] of this.messages) {
            if (k === targetMsgId) {
              replaced.set(message.id, { ...message, renderKey: v.renderKey ?? targetMsgId });
              inserted = true;
            } else {
              replaced.set(k, v);
            }
          }
          if (!inserted) replaced.set(message.id, { ...message, renderKey: targetMsgId });
          this.messages = replaced;
        } else {
          this.messages.set(message.id, message);
        }
      } else {
        this.messages.set(message.id, message);
      }
      if (event.type === 'user.message' && message.questionId) {
        this.answered.add(message.questionId);
        if (message.questionSkipped) this.skipped.add(message.questionId);
        const question = this.messages.get(message.questionId);
        if (question) this.messages.set(question.id, {
          ...question,
          parts: question.parts.map(part => part.type === 'question'
            ? { ...part, answered: true, ...(message.questionSkipped ? { skipped: true } : {}) }
            : part),
        });
      }
      return true;
    }
    if (event.id && ['agent.tool_use', 'agent.mcp_tool_use', 'agent.custom_tool_use'].includes(event.type)) {
      const result = this.results.get(event.id);
      const part: BotMessagePart = {
        type: 'tool', toolCallId: event.id, name: event.name ?? 'tool', input: event.input,
        state: result ? 'output-available' : 'input-available',
        ...(result ? { output: result.content ?? result.output ?? result.result, isError: !!result.is_error } : {}),
      };
      this.messages.set(event.id, {
        id: event.id, role: 'assistant', parts: [part], complete: !!result,
        ...(event.session_thread_id ? { threadId: event.session_thread_id } : {}),
      });
      return true;
    }
    if (['agent.tool_result', 'agent.mcp_tool_result', 'user.custom_tool_result', 'user.tool_result'].includes(event.type)) {
      const id = event.custom_tool_use_id ?? event.mcp_tool_use_id ?? event.tool_use_id;
      if (!id) return false;
      this.results.set(id, event);
      const previous = this.messages.get(id);
      if (!previous) return false;
      this.messages.set(id, { ...previous, complete: true, parts: previous.parts.map(part => part.type !== 'tool' ? part : {
        ...part, state: 'output-available', output: event.content ?? event.output ?? event.result, isError: !!event.is_error,
      }) });
      return true;
    }
    return false;
  }

  private message(event: BotEvent, complete: boolean): BotMessage {
    const suggestions = event.type === 'bot.message' && !event.to_bot_id
      ? parseMessageSuggestions(event.suggestions)
      : undefined;
    return {
      id: typeof event.message_id === 'string' ? event.message_id : event.id!,
      role: event.type === 'user.message' ? 'user' : 'assistant', complete,
      ...messageScope(event),
      ...(typeof event.message_id === 'string' ? { messageId: event.message_id } : {}),
      ...(typeof event.sender_bot_id === 'string' ? { senderBotId: event.sender_bot_id } : {}),
      ...(typeof event.to_bot_id === 'string' ? { toBotId: event.to_bot_id } : {}),
      ...(typeof event.author === 'string' ? { author: event.author } : {}),
      ...(typeof event.question_id === 'string' ? { questionId: event.question_id } : {}),
      ...(parseQuestionAnswers(event.question_answers) ? { questionAnswers: parseQuestionAnswers(event.question_answers) } : {}),
      ...(event.question_skipped === true ? { questionSkipped: true } : {}),
      ...(typeof event.reply_to_message_id === 'string' ? { replyToMessageId: event.reply_to_message_id } : {}),
      ...(suggestions ? { suggestions } : {}),
      parts: (event.content ?? []).flatMap(contentParts),
      ...(event.session_thread_id ? { threadId: event.session_thread_id } : {}),
    };
  }
}

export function parseMessageSuggestions(value: unknown): readonly BotSuggestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const seen = new Set<string>();
  const results: BotSuggestion[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    const rawAction = typeof record.action === 'string' ? record.action.trim().toLowerCase() : 'send';
    const action: BotSuggestionAction | undefined =
      rawAction === 'send' || rawAction === 'prefill' || rawAction === 'upload' ? rawAction : undefined;
    const rawText = typeof record.text === 'string' ? record.text.trim() : '';
    const text = rawText || (action === 'send' ? label : '');
    if (
      !label ||
      label.length > MAX_SUGGESTION_LABEL ||
      !action ||
      !text ||
      text.length > MAX_SUGGESTION_TEXT ||
      seen.has(label)
    ) {
      continue;
    }
    seen.add(label);
    results.push(Object.freeze({ label, action, text }));
    if (results.length >= MAX_SUGGESTIONS) break;
  }
  return results.length > 0 ? Object.freeze(results) : undefined;
}

export function extractLatestSuggestions(
  messages: readonly BotMessage[],
  options?: { botId?: string; userFacingOnly?: boolean },
): readonly BotSuggestion[] {
  const userFacingOnly = options?.userFacingOnly !== false;
  let found: readonly BotSuggestion[] | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (userFacingOnly && message.role === 'assistant' && message.toBotId) continue;
    if (options?.botId) {
      const ownerId = message.role === 'user' ? (message.toBotId ?? message.botId) : (message.senderBotId ?? message.botId);
      if (ownerId && ownerId !== options.botId) continue;
    }
    if (message.role !== 'assistant') break;
    if (!message.complete) return EMPTY_SUGGESTIONS;
    if (message.parts.some(part => part.type === 'question' && !part.answered)) return EMPTY_SUGGESTIONS;
    if (!found && message.suggestions?.length) {
      found = message.suggestions;
    }
  }
  return found ?? EMPTY_SUGGESTIONS;
}

function messageScope(event: BotEvent) {
  return {
    ...(typeof event.bot_id === 'string' ? { botId: event.bot_id } : {}),
    ...(typeof event.conversation_id === 'string' ? { conversationId: event.conversation_id } : {}),
    ...(typeof event.group_id === 'string' ? { groupId: event.group_id } : {}),
  };
}

function parseQuestionAnswers(value: unknown): readonly (readonly string[])[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed: string[][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry)) return undefined;
    const answers = entry.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (answers.length === 0) return undefined;
    parsed.push(answers);
  }
  return parsed;
}

function contentParts(content: BotContent): BotMessagePart[] {
  if (content.type === 'text' || (content.type === undefined && typeof content.text === 'string')) {
    return [{ type: 'text', text: content.text ?? '' }];
  }
  if (content.type === 'image' || content.type === 'document') return [{
    type: content.type, name: content.title, mediaType: content.source?.media_type, source: content.source,
  }];
  return [];
}

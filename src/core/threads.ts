import type { BotGroupMemberItem, BotMessage, BotThread } from './types.js';

/** Project the loaded group timeline. Older history can resolve missing parents. */
export function projectBotThreads(messages: readonly BotMessage[]): readonly BotThread[] {
  const byId = new Map(messages.map(message => [message.id, message]));
  const roots = new Map<string, string>();
  const threads = new Map<string, { id: string; root?: BotMessage; replies: BotMessage[] }>();

  for (const message of messages) {
    const ancestors = new Set<string>();
    let id = message.id;
    for (;;) {
      const known = roots.get(id);
      if (known !== undefined) { id = known; break; }
      const parent = byId.get(id)?.replyToMessageId;
      if (!parent || ancestors.has(id)) break;
      ancestors.add(id);
      id = parent;
    }
    roots.set(message.id, id);
    for (const ancestor of ancestors) roots.set(ancestor, id);
    let thread = threads.get(id);
    if (!thread) {
      thread = { id, root: byId.get(id), replies: [] };
      threads.set(id, thread);
    }
    if (message.id !== id) thread.replies.push(message);
  }
  return [...threads.values()];
}

/** Project a group timeline from a single member Bot's perspective. */
export function projectBotGroupMember(messages: readonly BotMessage[], botId: string): readonly BotGroupMemberItem[] {
  if (!botId) return [];
  const items: BotGroupMemberItem[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      if ((message.toBotId ?? message.botId) === botId) items.push({ type: 'message', id: message.id, message });
      continue;
    }
    const senderId = message.senderBotId ?? message.botId;
    if (!message.toBotId) {
      if (senderId === botId) items.push({ type: 'message', id: message.id, message });
    } else if (senderId === botId && message.toBotId !== botId) {
      items.push({ type: 'peer', id: message.id, direction: 'outgoing', peerBotId: message.toBotId, message });
    } else if (message.toBotId === botId && senderId && senderId !== botId) {
      items.push({ type: 'peer', id: message.id, direction: 'incoming', peerBotId: senderId, message });
    }
  }
  return items;
}

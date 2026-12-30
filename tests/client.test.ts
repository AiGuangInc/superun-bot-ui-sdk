import { describe, expect, it, vi } from 'vitest';
import {
  BotSdkError, createBotClient, createMemoryBotCache, getBotActivityState, isBotSubagentRunning, projectBotGroupMember, projectBotThreads,
} from '../src/core/index.js';
import type { BotConversation, BotEvent, BotProfile } from '../src/core/index.js';
import { MessageProjection } from '../src/core/projection.js';
import { deferred, liveStream, stubTransport } from './fixtures.js';

it('subscribes from ge_0 when an empty group gets its first message', async () => {
  const live = liveStream();
  const openGroupStream = vi.fn(async () => live.connection);
  const groupId = 'empty-group';
  const client = createBotClient({ transport: stubTransport({
    listGroupEvents: vi.fn(async () => ({ data: [] })),
    openGroupStream,
  }) });
  const group = client.group(groupId);
  const release = group.connect();
  try {
    await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
    expect(openGroupStream).toHaveBeenCalledWith(groupId, expect.objectContaining({ lastEventId: 'ge_0' }));
    live.emit({ type: 'user.message', group_id: groupId, message_id: 'first', id: 'ge_1' });
    expect(group.getSnapshot().messages.map(message => message.id)).toEqual(['first']);
  } finally {
    release();
    client.dispose();
  }
});

it('builds cross-Bot threads as older parents load and reconnects using the group cursor', async () => {
  const first = liveStream(), next = liveStream();
  const group_id = 'group-a';
  const root: BotEvent = { id: 'ge_8', type: 'user.message', message_id: 'root', bot_id: 'leader', conversation_id: 'leader-session', group_id };
  const delegated: BotEvent = { id: 'ge_9', type: 'bot.message', message_id: 'delegate', reply_to_message_id: 'root',
    sender_bot_id: 'leader', to_bot_id: 'worker', bot_id: 'worker', conversation_id: 'worker-session', group_id };
  const result: BotEvent = { id: 'ge_10', type: 'bot.message', message_id: 'result', reply_to_message_id: 'delegate',
    sender_bot_id: 'worker', to_bot_id: 'leader', bot_id: 'leader', conversation_id: 'leader-session', group_id };
  const unknown: BotEvent = { id: 'ge_12', type: 'future.group.event' };
  const sent: BotEvent = { ...root, id: 'ge_11', message_id: 'sent', reply_to_message_id: 'result' };
  const list = vi.fn().mockResolvedValueOnce({ data: [result, delegated], next_page: 'ge_9' })
    .mockResolvedValueOnce({ data: [root] }).mockResolvedValueOnce({ data: [] });
  const open = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(next.connection);
  const send = vi.fn().mockResolvedValue({ data: [{ ...sent, id: 'be_4' }], message_id: 'sent', conversation_id: 'leader-session', delivery_status: 'accepted' });
  const transport = stubTransport({ listGroupEvents: list, openGroupStream: open, sendGroupMessage: send });
  const client = createBotClient({ transport, reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 } });
  const group = client.group(group_id);
  const release = group.connect();
  const observer = vi.fn();
  group.onEvent(observer);
  try {
    const threads = () => projectBotThreads(group.getSnapshot().messages);
    await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
    expect(client.group(group_id)).toBe(group);
    expect(open).toHaveBeenLastCalledWith(group_id, expect.objectContaining({ lastEventId: 'ge_10' }));
    expect(threads()).toMatchObject([{ id: 'root', root: undefined, replies: [{ id: 'delegate', senderBotId: 'leader' }, { id: 'result', senderBotId: 'worker' }] }]);
    await group.loadOlderHistory();
    expect(threads()).toMatchObject([{ id: 'root', root: { id: 'root' }, replies: [{ id: 'delegate' }, { id: 'result' }] }]);
    const input = { text: 'Follow up', reply_to_message_id: 'result' };
    await expect(group.sendMessage(input, { idempotencyKey: 'request' })).resolves.toMatchObject({ message_id: 'sent' });
    expect(send).toHaveBeenCalledOnce();
    expect(group.getSnapshot().messages.map(message => message.id)).toEqual(['root', 'delegate', 'result']);
    first.emit(sent);
    first.emit(sent);
    first.emit(unknown);
    expect(observer.mock.calls.filter(([event]) => event === sent)).toHaveLength(1);
    expect(observer).toHaveBeenLastCalledWith(unknown);
    first.end();
    await vi.waitFor(() => expect(next.connection.consume).toHaveBeenCalledOnce());
    expect(open).toHaveBeenLastCalledWith(group_id, expect.objectContaining({ lastEventId: 'ge_12' }));
    expect(list).toHaveBeenLastCalledWith(group_id, expect.objectContaining({ order: 'asc', after: 'ge_12' }));
    expect(threads()[0]?.replies.map(message => message.id)).toEqual(['delegate', 'result', 'sent']);
    expect(transport.createConversation).not.toHaveBeenCalled();
  } finally {
    release();
    client.dispose();
  }
});

it('scopes group file, connector and question operations to their originating Bot conversation', async () => {
  const transport = stubTransport({
    getFileDownloadUrl: vi.fn(async () => ({
      url: 'https://bucket.oss-cn-beijing.aliyuncs.com/file',
      expires_at: '2026-12-01T14:00:00Z',
      filename: 'file.txt',
      mime_type: 'text/plain',
      size_bytes: 4,
    })),
    downloadConversationFile: vi.fn(async () => new Blob()),
    getConnectorCardAction: vi.fn(async () => ({ authorizationUrl: 'https://example.invalid' })),
    finishConnectorCardAction: vi.fn(async () => ({ status: 'connected' })),
  });
  const client = createBotClient({ transport });
  const group = client.group('group-a');
  const message = { id: 'anchor', role: 'assistant' as const, parts: [], complete: true, botId: 'worker',
    senderBotId: 'leader', conversationId: 'worker-session', groupId: 'group-a' };
  const card = { id: 'card', key: 'connector', actionId: 'action', status: 'pending' };
  await group.getFileDownloadUrl?.('file', { disposition: 'attachment' });
  await group.downloadFile?.(message, 'file');
  await group.connectorAuthorization?.(message, card);
  await group.finishConnector?.(message, card, true);
  await group.answerQuestion(message, 'question', 'answer');
  const scope = { groupId: 'group-a' };
  expect(transport.getFileDownloadUrl).toHaveBeenCalledWith('file', { disposition: 'attachment' });
  expect(transport.downloadConversationFile).toHaveBeenCalledWith('worker', 'worker-session', 'file', scope);
  expect(transport.getConnectorCardAction).toHaveBeenCalledWith('worker', 'worker-session', 'card', 'action', scope);
  expect(transport.finishConnectorCardAction).toHaveBeenCalledWith('worker', 'worker-session', 'card', 'action', true, scope);
  expect(transport.sendMessage).toHaveBeenCalledWith('worker', 'worker-session', { question_id: 'question', text: 'answer' }, scope);
  await expect(client.group('other').answerQuestion(message, 'question', 'answer')).rejects.toMatchObject({ outcome: 'rejected' });
  client.dispose();
});

it('updates chat status from SSE and resumes from the last message without fetching conversation detail', async () => {
  const first = liveStream(), second = liveStream();
  const streams = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
  const transport = stubTransport({ openBotStream: streams });
  const client = createBotClient({ transport, reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 } });
  const session = client.botConversation('bot-a', 'session-a');
  const release = session.connect();
  try {
    await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
    first.emit({ type: 'bot.session_status', status: 'idle', conversation: { id: 'session-a' } });
    await session.sendMessage({ text: 'Hello' });
    first.emit({ type: 'bot.session_status', status: 'running' });
    first.emit({ type: 'bot.message', message_id: 'msg_1', content: [{ type: 'text', text: 'Done' }] }, 'be_1');
    expect(session.getSnapshot()).toMatchObject({ sessionStatus: 'running', messages: [{ id: 'msg_1' }] });
    first.end();
    await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
    expect(streams).toHaveBeenLastCalledWith('bot-a', 'session-a', expect.objectContaining({ lastEventId: 'be_1' }));
    second.emit({ type: 'bot.session_status', status: 'idle', stop_reason: { type: 'end_turn' } });
    expect(session.getSnapshot()).toMatchObject({ sessionStatus: 'idle', stopReason: { type: 'end_turn' } });
    expect(transport.getConversation).not.toHaveBeenCalled();
  } finally {
    release(); client.dispose();
  }
});

describe('native Bot session behavior', () => {
  it('opens the live stream before the latest page and prepends older history on demand', async () => {
    const order: string[] = [];
    const live = liveStream();
    const transport = stubTransport({
      openEventStream: vi.fn(async () => { order.push('stream'); return live.connection; }),
      listEvents: vi.fn(async (_bot, _id, options) => {
        order.push(options?.page ?? 'first-page');
        expect(options).toMatchObject({ order: 'desc', limit: 30 });
        return options?.page
          ? { data: [{ id: 'user', type: 'user.message', content: [{ type: 'text', text: 'Hello' }] }] }
          : { data: [{ id: 'answer', type: 'agent.message', content: [{ type: 'text', text: 'Recovered' }] }], next_page: 'opaque-page' };
      }),
    });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'opaque/conversation');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().history).toBe('ready'));
    expect(order).toEqual(['stream', 'first-page']);
    expect(session.getSnapshot().hasOlderHistory).toBe(true);
    expect(session.getSnapshot().messages.map(message => message.id)).toEqual(['answer']);
    await session.loadOlderHistory();
    expect(order).toEqual(['stream', 'first-page', 'opaque-page']);
    expect(session.getSnapshot().messages.map(message => message.id)).toEqual(['user', 'answer']);
    expect(session.getSnapshot().hasOlderHistory).toBe(false);
    live.emit({ id: 'answer', type: 'agent.message', content: [{ type: 'text', text: 'Recovered' }] });
    expect(session.getSnapshot().messages).toHaveLength(2);
    release(); client.dispose();
  });

  it('recovers a missing final message after disconnect, replacing deltas instead of doubling text', async () => {
    const first = liveStream(), second = liveStream();
    let opens = 0;
    const transport = stubTransport({
      openEventStream: vi.fn(async () => (++opens === 1 ? first : second).connection),
      listEvents: vi.fn(async (_bot, _id, options) => {
        if (opens === 1) return {
          data: [{ id: 'question', type: 'user.message', processed_at: '2026-11-18T00:00:00Z' }],
          next_page: 'older-history',
        };
        expect(options).toMatchObject({ after: 'question', order: 'asc' });
        return { data: [{ id: 'answer', type: 'agent.message', content: [{ type: 'text', text: '你好，完整回答' }] }] };
      }),
    });
    const client = createBotClient({ transport, reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 } });
    const session = client.conversation('bot-a', 'session-a');
    const release = session.connect();
    await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalled());
    first.emit({ type: 'event_start', event: { id: 'answer', type: 'agent.message' } });
    first.emit({ type: 'event_delta', event_id: 'answer', delta: { content: { text: '你好' } } });
    expect(session.getSnapshot().messages[1]?.complete).toBe(false);
    first.fail(new TypeError('connection reset'));
    await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalled());
    second.emit({ type: 'event_delta', event_id: 'answer', delta: { content: { text: '，完整回答' } } });
    expect(session.getSnapshot().messages).toMatchObject([
      { id: 'question' }, { id: 'answer', complete: true, parts: [{ text: '你好，完整回答' }] },
    ]);
    expect(session.getSnapshot().hasOlderHistory).toBe(true);
    release(); client.dispose();
  });

  it('shares a connection, keeps server execution distinct from disconnection, and interrupts explicitly', async () => {
    const live = liveStream();
    const transport = stubTransport({ openEventStream: vi.fn(async () => live.connection) });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'session-a');
    expect(client.bot('bot-a').conversation('session-a')).toBe(session);
    const releaseA = session.connect(), releaseB = session.connect();
    await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalled());
    live.emit({ id: 'running', type: 'session.status_running' });
    releaseA();
    expect(session.getSnapshot().connection).toBe('connected');
    releaseB();
    expect(session.getSnapshot().connection).toBe('idle');
    expect(session.getSnapshot().sessionStatus).toBe('running');
    expect(transport.interrupt).not.toHaveBeenCalled();
    await session.interrupt();
    expect(transport.interrupt).toHaveBeenCalledOnce();
    expect(transport.openEventStream).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('retains requires_action and links out-of-order native tool results to their calls', async () => {
    const live = liveStream();
    const client = createBotClient({ transport: stubTransport({ openEventStream: async () => live.connection }) });
    const session = client.conversation('bot-a', 'session-a');
    const release = session.connect();
    await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalled());
    live.emit({ id: 'result', type: 'user.custom_tool_result', custom_tool_use_id: 'tool-a', result: { approved: true } });
    live.emit({ id: 'tool-a', type: 'agent.custom_tool_use', name: 'confirmation', input: { question: 'Continue?' }, session_thread_id: 'opaque-thread' });
    live.emit({ id: 'waiting', type: 'session.status_idle', stop_reason: { type: 'requires_action' } });
    expect(session.getSnapshot()).toMatchObject({
      sessionStatus: 'idle', stopReason: { type: 'requires_action' },
      messages: [{ threadId: 'opaque-thread', parts: [{ type: 'tool', state: 'output-available', output: { approved: true } }] }],
    });
    release(); client.dispose();
  });

  it('does not repeat a write with an unknown delivery outcome or fabricate its user message', async () => {
    const transport = stubTransport({ sendMessage: vi.fn(async () => { throw new TypeError('response lost'); }) });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'session-a');
    await expect(session.sendMessage('Hello')).rejects.toMatchObject({ outcome: 'unknown', retryable: false });
    expect(transport.sendMessage).toHaveBeenCalledOnce();
    expect(session.getSnapshot().messages).toEqual([]);
    expect(session.getSnapshot().sending).toBe(false);
    client.dispose();
  });

  it('restores interrupted partials and tools, then accepts the authoritative tool result', async () => {
    const live = liveStream();
    const call = { id: 'tool-a', type: 'agent.tool_use', name: 'bash', input: { command: 'sleep 30' } };
    const client = createBotClient({ transport: stubTransport({
      openEventStream: async () => live.connection,
      listEvents: async () => ({ data: [
        { id: 'interrupted', type: 'user.interrupt' },
        { type: 'event_delta', event_id: 'partial', delta: { content: { text: 'Partial' } } },
        { type: 'event_start', event: { id: 'partial', type: 'agent.message' } },
        call,
      ] }),
    }) });
    const session = client.conversation('bot-a', 'session-a');
    const release = session.connect();
    await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalled());
    live.emit(call);
    live.emit({ type: 'event_delta', event_id: 'partial', delta: { content: { text: ' late' } } });
    expect(session.getSnapshot().messages).toMatchObject([
      { complete: true, parts: [{ state: 'interrupted' }] },
      { complete: true, parts: [{ text: 'Partial' }] },
    ]);
    live.emit({ id: 'result-a', type: 'agent.tool_result', tool_use_id: 'tool-a', content: [{ text: 'done' }] });
    expect(session.getSnapshot().messages[0]?.parts).toMatchObject([
      { state: 'output-available', output: [{ text: 'done' }] },
    ]);
    release(); client.dispose();
  });

  it('reports a forbidden history read as failed without a retry loop', async () => {
    const live = liveStream();
    const transport = stubTransport({
      openEventStream: vi.fn(async () => live.connection),
      listEvents: vi.fn(async () => { throw new BotSdkError('Forbidden', { operation: 'listEvents', status: 403 }); }),
    });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'session-a');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().connection).toBe('failed'));
    expect(session.getSnapshot().history).toBe('failed');
    expect(transport.listEvents).toHaveBeenCalledOnce();
    expect(live.connection.close).toHaveBeenCalledOnce();
    release(); client.dispose();
  });

  it('reports a repeated older cursor without losing the current chat', async () => {
    const transport = stubTransport({ listEvents: vi.fn(async () => ({ data: [], next_page: 'repeated' })) });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'session-a');
    const release = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().connection).toBe('connected'));
    await session.loadOlderHistory();
    expect(session.getSnapshot().history).toBe('ready');
    expect(session.getSnapshot().olderHistoryError).toMatchObject({ operation: 'listEvents' });
    expect(transport.listEvents).toHaveBeenCalledTimes(2);
    release(); client.dispose();
  });

  it('ignores a late history response after disposal', async () => {
    const history = deferred<{ data: BotEvent[] }>();
    const transport = stubTransport({ listEvents: vi.fn(() => history.promise) });
    const client = createBotClient({ transport });
    const session = client.conversation('bot-a', 'session-a');
    session.connect();
    await vi.waitFor(() => expect(transport.listEvents).toHaveBeenCalled());
    client.dispose();
    history.resolve({ data: [{ id: 'late', type: 'agent.message', content: [{ type: 'text', text: 'Wrong account' }] }] });
    await Promise.resolve();
    expect(session.getSnapshot().messages).toEqual([]);
    expect(() => client.bot('bot-b')).toThrow('disposed');
  });

  it('projects a single group member timeline while omitting unrelated Bot-to-Bot traffic', () => {
    const timeline = [
      { id: 'u-leader', role: 'user' as const, parts: [], complete: true, botId: 'leader' },
      { id: 'u-worker', role: 'user' as const, parts: [], complete: true, botId: 'worker', toBotId: 'worker' },
      { id: 'b-out', role: 'assistant' as const, parts: [], complete: true, senderBotId: 'leader', toBotId: 'worker', botId: 'worker' },
      { id: 'b-other-bots', role: 'assistant' as const, parts: [], complete: true, senderBotId: 'worker', toBotId: 'ops', botId: 'ops' },
      { id: 'b-in', role: 'assistant' as const, parts: [], complete: true, senderBotId: 'worker', toBotId: 'leader', botId: 'leader' },
      { id: 'b-reply', role: 'assistant' as const, parts: [], complete: true, senderBotId: 'leader', botId: 'leader' },
      { id: 'b-worker-reply', role: 'assistant' as const, parts: [], complete: true, senderBotId: 'worker', botId: 'worker' },
    ];
    expect(projectBotGroupMember(timeline, 'leader')).toMatchObject([
      { type: 'message', id: 'u-leader' },
      { type: 'peer', id: 'b-out', direction: 'outgoing', peerBotId: 'worker' },
      { type: 'peer', id: 'b-in', direction: 'incoming', peerBotId: 'worker' },
      { type: 'message', id: 'b-reply' },
    ]);
    expect(projectBotGroupMember(timeline, 'ops')).toMatchObject([
      { type: 'peer', id: 'b-other-bots', direction: 'incoming', peerBotId: 'worker' },
    ]);
  });

  it('tracks per-Bot group session statuses without advancing ge_ cursor and interrupts scoped to the group', async () => {
    const first = liveStream(), second = liveStream();
    const openGroupStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const interrupt = vi.fn(async () => ({ data: [] }));
    const sendGroupMessage = vi.fn(async () => ({
      data: [], message_id: 'm1', conversation_id: 'worker-session', delivery_status: 'accepted' as const,
    }));
    const transport = stubTransport({
      listGroupEvents: vi.fn(async () => ({ data: [] })),
      openGroupStream,
      sendGroupMessage,
      interrupt,
    });
    const client = createBotClient({ transport, reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 } });
    const group = client.group('group-status');
    const release = group.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
      first.emit({ type: 'bot.session_status', group_id: 'other-group', bot_id: 'leader', status: 'running' });
      expect(group.getSnapshot().botStatuses).toEqual({});

      first.emit({
        type: 'bot.session_status', group_id: 'group-status', bot_id: 'leader',
        conversation_id: 'leader-session', status: 'running',
      }, 'ge_999');
      expect(group.getSnapshot().botStatuses.leader).toEqual({
        botId: 'leader', status: 'running', stopReason: undefined, conversationId: 'leader-session',
      });
      expect(group.getSnapshot().messages).toEqual([]);

      // Subsequent status update without conversation_id preserves the known conversationId.
      first.emit({ type: 'bot.session_status', bot_id: 'leader', status: 'idle', stop_reason: { type: 'end_turn' } });
      expect(group.getSnapshot().botStatuses.leader).toEqual({
        botId: 'leader', status: 'idle', stopReason: { type: 'end_turn' }, conversationId: 'leader-session',
      });

      // Learning conversation_id from sendGroupMessage receipt allows interrupting worker too.
      first.emit({ type: 'bot.session_status', bot_id: 'worker', status: 'running' });
      await group.sendMessage({ text: 'Check logs', to_bot_id: 'worker' });
      expect(group.getSnapshot().botStatuses.worker?.conversationId).toBe('worker-session');
      await group.interrupt('worker');
      expect(interrupt).toHaveBeenCalledExactlyOnceWith('worker', 'worker-session', { groupId: 'group-status' });

      // Reconnecting resumes from ge_0 (status events never moved the durable cursor).
      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(openGroupStream).toHaveBeenLastCalledWith('group-status', expect.objectContaining({ lastEventId: 'ge_0' }));
    } finally {
      release();
      client.dispose();
    }
  });

  it('tracks single-chat bot.subagent_status independently of sessionStatus and clears on termination', async () => {
    const first = liveStream(), second = liveStream();
    const openBotStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const client = createBotClient({
      transport: stubTransport({
        listBotEvents: vi.fn(async () => ({
          data: [{ id: 'be_5', type: 'bot.message', message_id: 'msg_5', content: [{ type: 'text', text: 'Started worker' }] }],
        })),
        openBotStream,
      }),
      reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
    });
    const session = client.botConversation('bot-a', 'conv-sub');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
      first.emit({
        type: 'bot.session_status', status: 'idle', stop_reason: { type: 'end_turn' },
        conversation: { id: 'conv-sub', status: 'idle' },
      });
      const conversationBeforeSubagent = session.getSnapshot().conversation;

      // Subagent status frame updates subagentStatus/subagents without replacing conversation or moving be_ cursor.
      first.emit({
        type: 'bot.subagent_status', status: 'running', active_count: 2,
        subagents: [
          { thread_id: 'sthr_w1', agent_name: 'researcher', status: 'running' },
          { thread_id: 'sthr_w2', agent_name: 'writer', status: 'rescheduling' },
        ],
      }, 'be_999');

      const snap = session.getSnapshot();
      expect(snap.sessionStatus).toBe('idle');
      expect(snap.subagentStatus).toBe('running');
      expect(snap.subagents).toEqual([
        { thread_id: 'sthr_w1', agent_name: 'researcher', status: 'running' },
        { thread_id: 'sthr_w2', agent_name: 'writer', status: 'rescheduling' },
      ]);
      expect(snap.conversation).toBe(conversationBeforeSubagent);
      expect(isBotSubagentRunning(snap.subagentStatus)).toBe(true);
      expect(getBotActivityState(snap.sessionStatus, snap.stopReason, snap.subagentStatus)).toBe('subagent');

      // Primary session running takes precedence in activity classification; returning to idle keeps subagents active.
      first.emit({ type: 'bot.session_status', status: 'running' });
      expect(getBotActivityState(
        session.getSnapshot().sessionStatus, session.getSnapshot().stopReason, session.getSnapshot().subagentStatus,
      )).toBe('session');
      first.emit({ type: 'bot.session_status', status: 'idle', stop_reason: { type: 'end_turn' } });
      expect(session.getSnapshot().subagentStatus).toBe('running');
      expect(session.getSnapshot().subagents).toHaveLength(2);

      // Termination clears subagent state as well.
      first.emit({ type: 'bot.session_status', status: 'terminated' });
      expect(session.getSnapshot().subagentStatus).toBe('idle');
      expect(session.getSnapshot().subagents).toEqual([]);
      expect(getBotActivityState(
        session.getSnapshot().sessionStatus, session.getSnapshot().stopReason, session.getSnapshot().subagentStatus,
      )).toBe('idle');

      // Cursor stayed at be_5, never advanced by bot.subagent_status.
      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(openBotStream).toHaveBeenLastCalledWith('bot-a', 'conv-sub', expect.objectContaining({ lastEventId: 'be_5' }));
    } finally {
      release();
      client.dispose();
    }
  });

  it('tracks raw conversation subagent status from getConversation and thread_status events', async () => {
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        getConversation: vi.fn(async () => ({
          id: 'conv-raw', status: 'idle', subagent_status: 'running',
          subagents: [{ thread_id: 'sthr_1', agent_name: 'worker', status: 'running' }],
        })),
        listEvents: vi.fn(async () => ({ data: [] })),
        openEventStream: vi.fn(async () => live.connection),
      }),
    });
    const session = client.conversation('bot-a', 'conv-raw');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
      expect(session.getSnapshot().subagentStatus).toBe('running');
      expect(session.getSnapshot().subagents).toEqual([{ thread_id: 'sthr_1', agent_name: 'worker', status: 'running' }]);

      // Primary thread and advisor events are ignored.
      live.emit({ id: 'evt_1', type: 'session.thread_status_running', session_thread_id: 'sthr_primary' });
      live.emit({ id: 'evt_2', type: 'session.thread_status_running', session_thread_id: 'sthr_adv', agent_name: 'advisor' });
      expect(session.getSnapshot().subagents).toHaveLength(1);

      // Subagent going idle clears active subagents.
      live.emit({ id: 'evt_3', type: 'session.thread_status_idle', session_thread_id: 'sthr_1', processed_at: '2026-12-04T00:00:05Z' });
      expect(session.getSnapshot().subagentStatus).toBe('idle');
      expect(session.getSnapshot().subagents).toEqual([]);
    } finally {
      release();
      client.dispose();
    }
  });

  it('tracks group bot.subagent_status per member while preserving primary status and cursor', async () => {
    const first = liveStream(), second = liveStream();
    const openGroupStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const client = createBotClient({
      transport: stubTransport({
        listGroupEvents: vi.fn(async () => ({ data: [] })),
        openGroupStream,
      }),
      reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
    });
    const group = client.group('group-sub');
    const release = group.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
      first.emit({
        type: 'bot.session_status', group_id: 'group-sub', bot_id: 'leader',
        conversation_id: 'leader-conv', status: 'idle', stop_reason: { type: 'end_turn' },
      });
      first.emit({
        type: 'bot.subagent_status', group_id: 'group-sub', bot_id: 'leader',
        conversation_id: 'leader-conv', status: 'running', active_count: 2,
        subagents: [
          { thread_id: 'sthr_1', agent_name: 'search', status: 'running' },
          { thread_id: 'sthr_2', agent_name: 'code', status: 'running' },
        ],
      }, 'ge_888');

      expect(group.getSnapshot().botStatuses.leader).toEqual({
        botId: 'leader',
        status: 'idle',
        stopReason: { type: 'end_turn' },
        conversationId: 'leader-conv',
        subagentStatus: 'running',
        activeSubagentCount: 2,
        subagents: [
          { thread_id: 'sthr_1', agent_name: 'search', status: 'running' },
          { thread_id: 'sthr_2', agent_name: 'code', status: 'running' },
        ],
      });

      // Primary status transitions keep subagent state until termination or idle subagent frame.
      first.emit({ type: 'bot.session_status', group_id: 'group-sub', bot_id: 'leader', status: 'running' });
      expect(group.getSnapshot().botStatuses.leader?.subagentStatus).toBe('running');
      expect(group.getSnapshot().botStatuses.leader?.activeSubagentCount).toBe(2);

      first.emit({ type: 'bot.session_status', group_id: 'group-sub', bot_id: 'leader', status: 'terminated' });
      expect(group.getSnapshot().botStatuses.leader?.subagentStatus).toBe('idle');
      expect(group.getSnapshot().botStatuses.leader?.activeSubagentCount).toBe(0);
      expect(group.getSnapshot().botStatuses.leader?.subagents).toEqual([]);

      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(openGroupStream).toHaveBeenLastCalledWith('group-sub', expect.objectContaining({ lastEventId: 'ge_0' }));
    } finally {
      release();
      client.dispose();
    }
  });

  it('skips non-default workbench setup conversations when resolving default and resets cache on archive', async () => {
    let defaultArchived = false;
    const listConversations = vi.fn(async () => defaultArchived
      ? { data: [{ id: 'sesn_setup', status: 'idle', is_default: false, workbench: true }], next_page: null }
      : {
          data: [
            { id: 'sesn_setup', status: 'idle', is_default: false, workbench: true },
            { id: 'sesn_default_1', status: 'idle', is_default: true, workbench: false },
          ],
          next_page: null,
        });
    const createConversation = vi.fn(async () => ({
      id: 'sesn_default_2',
      status: 'idle',
      is_default: true,
      workbench: false,
    }));
    const archiveConversation = vi.fn(async () => {
      defaultArchived = true;
      return { id: 'sesn_default_1', object: 'bot.conversation.archived' as const, archived: true };
    });
    const archiveGroupDefaultConversations = vi.fn(async (groupId: string) => ({
      groupId,
      object: 'bot.group.conversations.archived' as const,
      archived: true,
      archivedConversationIds: ['sesn_grp_leader'],
      alreadyArchivedConversationIds: [],
    }));
    const sendGroupMessage = vi.fn(async () => ({
      data: [{ id: 'be_1', type: 'user.message', bot_id: 'leader' }],
      message_id: 'msg_1',
      conversation_id: 'sesn_grp_leader',
      delivery_status: 'accepted' as const,
    }));

    const client = createBotClient({
      transport: stubTransport({
        listConversations,
        createConversation,
        archiveConversation,
        archiveGroupDefaultConversations,
        sendGroupMessage,
      }),
    });

    await expect(client.resolveDefaultConversation('bot-a')).resolves.toBe('sesn_default_1');
    expect(createConversation).not.toHaveBeenCalled();

    await expect(client.bot('bot-a').archiveDefaultConversation()).resolves.toEqual({
      id: 'sesn_default_1',
      object: 'bot.conversation.archived',
      archived: true,
    });
    expect(archiveConversation).toHaveBeenCalledWith('bot-a', 'default_conversation', undefined);

    await expect(client.resolveDefaultConversation('bot-a')).resolves.toBe('sesn_default_2');
    expect(createConversation).toHaveBeenCalledWith('bot-a', { isDefault: true });

    const group = client.group('grp-1');
    await group.sendMessage('Run task');
    await expect(group.archiveDefaultConversation()).resolves.toMatchObject({
      groupId: 'grp-1',
      archived: true,
      archivedConversationIds: ['sesn_grp_leader'],
    });
    await expect(group.interrupt('leader')).rejects.toMatchObject({ operation: 'interrupt', outcome: 'rejected' });
    client.dispose();
  });

  it('streams multi-chunk bot.message_preview, suppresses suggestions, preserves cursor/cache, and replaces in-place on durable bot.message', async () => {
    const first = liveStream(), second = liveStream();
    const openBotStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const cache = createMemoryBotCache();
    const feedKey = JSON.stringify(['conv', 'bot', 'bot-a', 'conv-stream', null]);

    // Verify taskMode type support on BotConversation and BotProfile
    const typedConv: BotConversation = { id: 'conv-stream', status: 'idle', task_mode: true, taskMode: true };
    const typedProfile: BotProfile = { botId: 'bot-a', name: 'Task Runner', config: { avatar: null, taskMode: true } };
    expect(typedConv.task_mode && typedProfile.config?.taskMode).toBe(true);

    const client = createBotClient({
      cache,
      transport: stubTransport({
        listBotEvents: vi.fn(async (_bot, _conv, opts) => opts?.after
          ? { data: [] }
          : {
              data: [
                {
                  id: 'be_1',
                  type: 'bot.message',
                  message_id: 'msg_prev',
                  content: [{ type: 'text', text: 'Ready.' }],
                  suggestions: [{ label: 'Run report', action: 'send', text: 'Run report' }],
                },
              ],
            }),
        openBotStream,
      }),
      reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
    });

    const session = client.botConversation('bot-a', 'conv-stream');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
      expect(session.getSnapshot().suggestions).toEqual([
        { label: 'Run report', action: 'send', text: 'Run report' },
      ]);

      // Stream preview chunks (without SSE id, or even if transport passed one, transient events never move cursor)
      first.emit({
        type: 'bot.message_preview',
        preview_id: 'toolu_1',
        delta: 'Hello ',
        status: 'streaming',
        bot_id: 'bot-a',
        conversation_id: 'conv-stream',
      });
      first.emit({
        type: 'bot.message_preview',
        preview_id: 'toolu_1',
        delta: 'world!',
        status: 'streaming',
      });

      expect(session.getSnapshot().messages).toMatchObject([
        { id: 'msg_prev', complete: true },
        {
          id: 'preview:toolu_1',
          role: 'assistant',
          complete: false,
          botId: 'bot-a',
          conversationId: 'conv-stream',
          parts: [{ type: 'text', text: 'Hello world!' }],
        },
      ]);
      // Suggestions are suppressed while preview message is incomplete (even before sessionStatus transitions)
      expect(session.getSnapshot().suggestions).toEqual([]);

      // Another message arriving while preview is in-flight must NOT cause the durable replacement to jump slots
      first.emit({
        type: 'user.message',
        message_id: 'msg_user_2',
        content: [{ type: 'text', text: 'Quick note' }],
      }, 'be_2');
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual([
        'msg_prev',
        'preview:toolu_1',
        'msg_user_2',
      ]);

      // Authoritative durable bot.message replaces preview:toolu_1 in-place at index 1!
      first.emit({
        type: 'bot.message',
        message_id: 'msg_final_1',
        content: [{ type: 'text', text: 'Hello world!' }],
        suggestions: [{ label: 'Export PDF', action: 'send', text: 'Export PDF' }],
      }, 'be_3');

      expect(session.getSnapshot().messages).toMatchObject([
        { id: 'msg_prev', complete: true },
        { id: 'msg_final_1', role: 'assistant', complete: true, parts: [{ type: 'text', text: 'Hello world!' }] },
        { id: 'msg_user_2', role: 'user', complete: true },
      ]);

      // Flush cache and verify bot.message_preview was NEVER persisted to BotEventCache
      await new Promise(resolve => setTimeout(resolve, 160));
      const hydrated = await cache.hydrate(feedKey);
      expect(hydrated?.tail.events.map(e => e.type)).toEqual(['bot.message', 'user.message', 'bot.message']);
      expect(hydrated?.meta.newestCursor).toBe('be_3');

      // Reconnect uses durable be_3 cursor
      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(openBotStream).toHaveBeenLastCalledWith('bot-a', 'conv-stream', expect.objectContaining({ lastEventId: 'be_3' }));
    } finally {
      release();
      client.dispose();
    }
  });

  it('removes aborted bot.message_preview immediately and does not advance be_ cursor', async () => {
    const first = liveStream(), second = liveStream();
    const openBotStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const client = createBotClient({
      transport: stubTransport({
        listBotEvents: vi.fn(async () => ({
          data: [{ id: 'be_4', type: 'user.message', message_id: 'u_4', content: [{ type: 'text', text: 'Hi' }] }],
        })),
        openBotStream,
      }),
      reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
    });
    const session = client.botConversation('bot-a', 'conv-abort');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
      first.emit({ type: 'bot.message_preview', preview_id: 'toolu_aborted', delta: 'Drafting...', status: 'streaming' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['u_4', 'preview:toolu_aborted']);

      first.emit({ type: 'bot.message_preview', preview_id: 'toolu_aborted', status: 'aborted' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['u_4']);

      // Reconnect cursor stays on be_4
      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(openBotStream).toHaveBeenLastCalledWith('bot-a', 'conv-abort', expect.objectContaining({ lastEventId: 'be_4' }));
    } finally {
      release();
      client.dispose();
    }
  });

  it('handles bot.session_status(idle) preview cleanup immediately when lastReplyEventId is null/seen and defers without flicker when durable bot.message trails behind', async () => {
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        listBotEvents: vi.fn(async () => ({
          data: [{ id: 'be_1', type: 'user.message', message_id: 'u_1', content: [{ type: 'text', text: 'Go' }] }],
        })),
        openBotStream: vi.fn(async () => live.connection),
      }),
    });
    const session = client.botConversation('bot-a', 'conv-idle');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());

      // Case 1: send_message validation failed -> session goes idle with lastReplyEventId: null -> clears immediately
      live.emit({ type: 'bot.session_status', status: 'running', conversation: { id: 'conv-idle' } });
      live.emit({ type: 'bot.message_preview', preview_id: 'toolu_fail', delta: 'Invalid call...', status: 'streaming' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['u_1', 'preview:toolu_fail']);

      live.emit({
        type: 'bot.session_status',
        status: 'idle',
        conversation: { id: 'conv-idle', lastReplyEventId: null },
      });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['u_1']);

      // Case 2: session goes idle with lastReplyEventId = 'be_2' BEFORE durable be_2 arrives on SSE -> NO flicker gap!
      live.emit({ type: 'bot.session_status', status: 'running', conversation: { id: 'conv-idle' } });
      live.emit({ type: 'bot.message_preview', preview_id: 'toolu_ok', delta: 'Final answer', status: 'streaming' });
      live.emit({
        type: 'bot.session_status',
        status: 'idle',
        stop_reason: { type: 'end_turn' },
        conversation: { id: 'conv-idle', lastReplyEventId: 'be_2' },
      });

      // Preview stays mounted with complete: false while waiting for be_2 (no empty-chat flash!)
      expect(session.getSnapshot().sessionStatus).toBe('idle');
      expect(session.getSnapshot().messages).toMatchObject([
        { id: 'u_1' },
        { id: 'preview:toolu_ok', complete: false, parts: [{ type: 'text', text: 'Final answer' }] },
      ]);
      expect(session.getSnapshot().suggestions).toEqual([]);

      // Now durable be_2 arrives -> replaces preview:toolu_ok cleanly in-place and exposes suggestions
      live.emit({
        type: 'bot.message',
        message_id: 'msg_2',
        content: [{ type: 'text', text: 'Final answer' }],
        suggestions: [{ label: 'Next', action: 'send', text: 'Next' }],
      }, 'be_2');

      expect(session.getSnapshot().messages).toMatchObject([
        { id: 'u_1' },
        { id: 'msg_2', complete: true, parts: [{ type: 'text', text: 'Final answer' }] },
      ]);
      expect(session.getSnapshot().suggestions).toEqual([
        { label: 'Next', action: 'send', text: 'Next' },
      ]);
    } finally {
      release();
      client.dispose();
    }
  });

  it('removes incomplete bot.message_preview on user.interrupt and session.interrupt(), and cleans orphaned previews on reconnect', async () => {
    // 1. Direct MessageProjection user.interrupt clears preview bubbles (unlike raw agent.message partials)
    const proj = new MessageProjection();
    proj.apply({ type: 'bot.message_preview', preview_id: 'p_int', delta: 'Half sentence', status: 'streaming' });
    expect(proj.hasPreviews()).toBe(true);
    expect(proj.snapshot()).toHaveLength(1);
    proj.apply({ type: 'user.interrupt' });
    expect(proj.hasPreviews()).toBe(false);
    expect(proj.snapshot()).toEqual([]);

    // 2. Live botConversation clears preview on user.interrupt SSE event, session.interrupt(), and stream drop reconnect
    const first = liveStream(), second = liveStream();
    const openBotStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const interrupt = vi.fn(async () => ({ data: [{ id: 'ev_raw_int', type: 'user.interrupt' }] }));
    const client = createBotClient({
      transport: stubTransport({
        listBotEvents: vi.fn(async () => ({ data: [] })),
        openBotStream,
        interrupt,
      }),
      reconnect: { minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
    });
    const session = client.botConversation('bot-a', 'conv-int');
    const release = session.connect();
    try {
      await vi.waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());

      // (a) session.interrupt() clears active preview immediately without polluting be_ cursor
      first.emit({ type: 'bot.message_preview', preview_id: 'p_1', delta: 'Working...', status: 'streaming' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['preview:p_1']);
      await session.interrupt();
      expect(session.getSnapshot().messages).toEqual([]);

      // (b) user.interrupt frame on stream clears active preview
      first.emit({ type: 'bot.message_preview', preview_id: 'p_2', delta: 'More...', status: 'streaming' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['preview:p_2']);
      first.emit({ type: 'user.interrupt' });
      expect(session.getSnapshot().messages).toEqual([]);

      // (c) Orphaned preview from a dropped stream is cleared after reconnect syncHistory finds no durable message
      first.emit({ type: 'bot.message_preview', preview_id: 'p_orphan', delta: 'Dropped mid-flight...', status: 'streaming' });
      expect(session.getSnapshot().messages.map(m => m.id)).toEqual(['preview:p_orphan']);
      first.end();
      await vi.waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
      expect(session.getSnapshot().messages).toEqual([]);
    } finally {
      release();
      client.dispose();
    }
  });
});

it.each([undefined, 'team'])('only marks new stream actions for same-project authorization in %s', async groupId => {
  const live = liveStream();
  const prefix = groupId ? 'ge_' : 'be_';
  const event = { type: 'bot.connector', connector_key: 'bot-superun-app-' + 'f'.repeat(20) + '-mcp',
    status: 'authorization_required', card_id: 'old', action_id: 'old-action', id: prefix + '1',
    ...(groupId && { group_id: groupId, bot_id: 'member', conversation_id: 'member-cid' }) };
  const list = async () => ({ data: [event], next_page: null });
  const client = createBotClient({ transport: stubTransport({
    listBotEvents: list, listGroupEvents: list, openBotStream: async () => live.connection,
    openGroupStream: async () => live.connection,
  }) });
  const feed = groupId ? client.group(groupId) : client.botConversation('member', 'member-cid');
  const release = feed.connect();
  try {
    await vi.waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
    live.emit({ ...event, id: prefix + '2', card_id: 'new', action_id: 'new-action' });
    const parts = feed.getSnapshot().messages.map(message => message.parts[0]);
    expect(parts.map(part => part?.type === 'connector' && part.card.liveTarget)).toEqual([
      undefined, { botId: 'member', conversationId: 'member-cid', groupId },
    ]);
  } finally {
    release();
    client.dispose();
  }
});

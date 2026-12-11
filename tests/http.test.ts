import { describe, expect, it, vi } from 'vitest';
import { createBotHttpTransport, createBotIdentityTransport, type BotAttachment } from '../src/core/index.js';

describe('HTTP and SSE protocol', () => {
  it('sends explicit Identity grants and preserves key issuance with only an abort signal', async () => {
    const bot = 'bot_' + 'a'.repeat(32);
    const group = 'grp_' + 'b'.repeat(32);
    const access = { botIds: [bot], groupIds: [group] };
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 204 });
      return Response.json(init?.method === 'GET' ? access : {});
    });
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    const signal = new AbortController().signal;
    const empty = { botIds: [], groupIds: [] };
    await transport.issueIdentityKey('17', { signal });
    await transport.issueIdentityKey('17', { groupIds: [group], signal });
    await transport.issueIdentityKey('17', { botIds: [bot] });
    await transport.issueIdentityKey('17', empty);
    await expect(transport.getIdentityAccess('17')).resolves.toEqual(access);
    await expect(transport.replaceIdentityAccess('17', empty)).resolves.toBeUndefined();
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBe(signal);
    expect(fetcher.mock.calls.map(([url, init]) =>
      [String(url), init?.method, init?.body ? JSON.parse(String(init.body)) : null])).toEqual([
      ['/bot-runtime/identities/17/keys', 'POST', null],
      ['/bot-runtime/identities/17/keys', 'POST', { groupIds: [group] }],
      ['/bot-runtime/identities/17/keys', 'POST', { botIds: [bot] }],
      ['/bot-runtime/identities/17/keys', 'POST', empty],
      ['/bot-runtime/identities/17/access', 'GET', null],
      ['/bot-runtime/identities/17/access', 'PUT', empty],
    ]);
  });

  it('reads group history and SSE and preserves the group send receipt and scoped conversation routes', async () => {
    const receipt = { data: [{ id: 'be_1', type: 'user.message' }], message_id: 'msg_1', conversation_id: 'worker/session', delivery_status: 'accepted' };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes('/group-stream')) return new Response(': connected\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      return Response.json(init?.method === 'POST' ? receipt : { data: [] });
    });
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    await transport.listGroupEvents('group/a', { page: 'ge_10', order: 'desc' });
    const stream = await transport.openGroupStream('group/a', { lastEventId: 'ge_10' });
    await stream.close();
    const message = { text: 'Replied', reply_to_message_id: 'msg_0', to_bot_id: 'worker' };
    await expect(transport.sendGroupMessage('group/a', message, { idempotencyKey: 'one-send' })).resolves.toEqual(receipt);
    await transport.sendMessage('worker', 'worker/session', { text: 'Yes', question_id: 'q_1' }, { groupId: 'group/a' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/bot-runtime/group/group%2Fa/group-events?page=ge_10&order=desc',
      '/bot-runtime/group/group%2Fa/group-stream?after=ge_10',
      '/bot-runtime/group/group%2Fa/messages',
      '/bot-runtime/bots/worker/conversations/worker%2Fsession/messages?group_id=group%2Fa',
    ]);
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get('Idempotency-Key')).toBe('one-send');
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual(message);
  });

  it('shares token exchange across requests and refreshes before opening the next event stream', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      const getTemporaryToken = vi.fn()
        .mockResolvedValueOnce({ key: 'bot_ik_first_fixture', expiresAt: 200_000 })
        .mockResolvedValueOnce({ key: 'bot_ik_next_fixture', expiresAt: 300_000 });
      const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/stream')
        ? new Response(': hello\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        : Response.json({ data: [] }));
      const identity = { externalId: 'user-a', applicationId: 'app-a' };
      const transport = createBotIdentityTransport({ baseUrl: '/bot-runtime', identity, getTemporaryToken, fetch: fetcher });

      await Promise.all([transport.listConversations('bot-a'), transport.listConversations('bot-b')]);
      expect(getTemporaryToken).toHaveBeenCalledOnce();
      expect(getTemporaryToken).toHaveBeenCalledWith(identity);
      const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
      expect(headers.get('Authorization')).toBe('Bearer bot_ik_first_fixture');
      expect(headers.has('X-Bot-External-Id')).toBe(false);

      clock.mockReturnValue(185_000);
      const stream = await transport.openEventStream('bot-a', 'conversation-a');
      expect(getTemporaryToken).toHaveBeenCalledTimes(2);
      expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get('Authorization')).toBe('Bearer bot_ik_next_fixture');
      await stream.close();
    } finally {
      clock.mockRestore();
    }
  });

  it('uses existing Bot routes, preserves opaque IDs, and supports BFF envelopes', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { data: [], next_page: null } }));
    const transport = createBotHttpTransport({
      baseUrl: 'https://example.invalid/bot-runtime/', fetch: fetcher,
      headers: () => ({ Authorization: 'Bearer example-only' }),
    });
    await transport.listEvents('bot-a', 'session/a', { page: 'opaque+page/1' });
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://example.invalid/bot-runtime/bots/bot-a/conversations/session%2Fa/events?page=opaque%2Bpage%2F1');
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer example-only');
    const attachments: BotAttachment[] = [{ file_id: 'native-file-id' }, { name: '资料.pdf', mediaType: 'application/pdf', url: 'https://example.invalid/file' }];
    await transport.sendMessage('bot-a', 'session/a', { text: 'Read this', attachments });
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ text: 'Read this', attachments });
    await transport.interrupt('bot-a', 'session/a');
    expect(String(fetcher.mock.calls[2]?.[0])).toMatch(/\/stop$/);
    await transport.createConversation('bot-a');
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual({});
    await transport.createConversation('bot-a', { isDefault: true, groupId: 'grp_1' });
    expect(fetcher.mock.calls[4]?.[0]).toBe('https://example.invalid/bot-runtime/bots/bot-a/conversations?group_id=grp_1');
    expect(JSON.parse(String(fetcher.mock.calls[4]?.[1]?.body))).toEqual({ isDefault: true });
  });

  it('decodes split UTF-8, CRLF, comments, and multiline SSE while passing the resume cursor', async () => {
    const text = ': heartbeat\r\n\r\nid: native-id\r\ndata: {"type":"agent.message",\r\ndata: "id":"message-id","content":[{"type":"text","text":"你好"}]}\r\n\r\n';
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    const connection = await transport.openBotStream('bot-a', 'session-a', { lastEventId: 'be_9' });
    expect(fetcher.mock.calls[0]?.[0]).toBe('/bot-runtime/bots/bot-a/conversations/session-a/bot-stream?after=be_9');
    const events: unknown[] = [];
    await connection.consume((event, id) => events.push({ event, id }));
    expect(events).toEqual([{ id: 'native-id', event: { id: 'message-id', type: 'agent.message', content: [{ type: 'text', text: '你好' }] } }]);
    await connection.close();
  });

  it('encodes chat history pagination and a durable resume checkpoint', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    await transport.listBotEvents('bot-a', 'session-a', { order: 'asc', limit: 30, after: 'opaque+id/1' });
    expect(fetcher.mock.calls[0]?.[0]).toBe('/bot-runtime/bots/bot-a/conversations/session-a/bot-events?order=asc&limit=30&after=opaque%2Bid%2F1');
  });

  it('surfaces an inline error even when HTTP status is 200', async () => {
    const fetcher: typeof fetch = async () => new Response('event: error\ndata: {"error":{"type":"permission_error","message":"Denied"}}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    const connection = await transport.openEventStream('bot-a', 'session-a');
    await expect(connection.consume(() => {})).rejects.toMatchObject({ message: 'Denied', code: 'permission_error', retryable: false });
    await connection.close();
  });

  it('preserves error codes and identifies unknown write outcomes without automatic resubmission', async () => {
    const forbidden = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: async () => Response.json({ detail: { code: 68101003, message: 'Forbidden' } }, { status: 403, headers: { 'request-id': 'trace-id' } }) });
    await expect(forbidden.getConversation('bot-a', 'session-a')).rejects.toMatchObject({ status: 403, code: 68101003, requestId: 'trace-id', retryable: false });
    const fetcher = vi.fn<typeof fetch>(async () => { throw new TypeError('connection reset'); });
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: fetcher });
    await expect(transport.sendMessage('bot-a', 'session-a', { text: 'Hello' })).rejects.toMatchObject({ outcome: 'unknown', retryable: false });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('rejects a successful HTTP response carrying a failing BFF result', async () => {
    const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch: async () => Response.json({ code: 68101002, msg: 'Not found' }) });
    await expect(transport.getConversation('bot-a', 'session-a')).rejects.toMatchObject({ code: 68101002, message: 'Not found', retryable: false });
  });

  it('archives Bot and group default conversations over DELETE and accepts workbench temporary keys', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => String(url).includes('/group/')
      ? Response.json({
          groupId: 'grp/1',
          object: 'bot.group.conversations.archived',
          archived: true,
          archivedConversationIds: ['sesn_leader', 'sesn_member'],
          alreadyArchivedConversationIds: [],
        })
      : Response.json({ id: 'sesn_1', object: 'bot.conversation.archived', archived: true }));
    const transport = createBotIdentityTransport({
      baseUrl: '/bot-runtime',
      identity: { externalId: 'admin', applicationId: 'admin' },
      getTemporaryToken: async () => ({ key: 'bot_ik_wb_7_workbenchfixture', expiresAt: Date.now() + 60_000 }),
      fetch: fetcher,
    });

    await expect(transport.archiveConversation!('bot-a', 'default_conversation')).resolves.toEqual({
      id: 'sesn_1',
      object: 'bot.conversation.archived',
      archived: true,
    });
    await transport.archiveConversation!('bot-a', 'session/1', { groupId: 'grp/1' });
    await expect(transport.archiveGroupDefaultConversations!('grp/1')).resolves.toMatchObject({
      groupId: 'grp/1',
      archived: true,
      archivedConversationIds: ['sesn_leader', 'sesn_member'],
    });
    expect(fetcher.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['/bot-runtime/bots/bot-a/conversations/default_conversation', 'DELETE'],
      ['/bot-runtime/bots/bot-a/conversations/session%2F1?group_id=grp%2F1', 'DELETE'],
      ['/bot-runtime/group/grp%2F1/conversations/default_conversation', 'DELETE'],
    ]);
  });
});

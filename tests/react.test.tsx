// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotSdkError, createBotClient } from '../src/core/index.js';
import type { BotAvatarConfig } from '../src/core/index.js';
import { BotProvider, useBotConversation, useBotConversations, useConversationEvents } from '../src/react/index.js';
import { BotChat, BotChatView, BotComposer, BotGroupChat, BotGroupMemberChat, BotMarkdown, BotMessageContent, botUIChinese, botUIEnglish } from '../src/ui/index.js';
import { deferred, liveStream, stubTransport } from './fixtures.js';

afterEach(cleanup);

const avatar: BotAvatarConfig = { url: '/avatars/leader.svg' };
const workerAvatar: BotAvatarConfig = { url: '/avatars/worker.svg' };

describe('React consumers', () => {
  it('requests a new token and clears visible conversations when the Provider identity changes', async () => {
    const second = deferred<{ key: string; expiresAt: number }>();
    const getTemporaryToken = vi.fn(async ({ externalId }: { externalId: string }) => externalId === 'first'
      ? { key: 'bot_ik_first_fixture', expiresAt: Date.now() + 60_000 }
      : second.promise);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => Response.json({
      data: [{ id: new Headers(init?.headers).get('Authorization') === 'Bearer bot_ik_first_fixture' ? 'first-session' : 'second-session' }],
    }));
    vi.stubGlobal('fetch', fetcher);
    try {
      function List() { return <div>{useBotConversations().data.map(item => item.id).join(',')}</div>; }
      const viewFor = (externalId: string) => <StrictMode>
        <BotProvider baseUrl="/bot-runtime" botId="bot-a" identity={{ externalId }} getTemporaryToken={getTemporaryToken}>
          <List />
        </BotProvider>
      </StrictMode>;
      const view = render(viewFor('first'));
      await view.findByText('first-session');
      view.rerender(viewFor('second'));
      expect(view.queryByText('first-session')).toBeNull();
      await act(async () => second.resolve({ key: 'bot_ik_second_fixture', expiresAt: Date.now() + 60_000 }));
      await view.findByText('second-session');
      expect(getTemporaryToken).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'second' }));
      view.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shares a live connection across hooks under StrictMode without creating sessions or interrupting on unmount', async () => {
    let open = 0;
    const transport = stubTransport({ openBotStream: vi.fn(async () => {
      const live = liveStream();
      open++;
      const close = live.connection.close;
      live.connection.close = () => { open--; return close(); };
      return live.connection;
    }) });
    const client = createBotClient({ transport });
    function Consumer() { const state = useBotConversation({ conversationId: 'session-a' }); return <span>{state.connection}</span>; }
    const view = render(<StrictMode><BotProvider client={client} botId="bot-a"><Consumer /><Consumer /></BotProvider></StrictMode>);
    await waitFor(() => expect(view.getAllByText('connected')).toHaveLength(2));
    expect(open).toBe(1);
    expect(transport.createConversation).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(open).toBe(0));
    expect(transport.interrupt).not.toHaveBeenCalled();
    client.dispose();
  });

  it('resumes the default conversation through empty pages and preserves explicit selection', async () => {
    const transport = stubTransport({ listConversations: vi.fn(async (_botId, options) => options?.page
      ? { data: [{ id: 'recent' }, { id: 'older' }] }
      : { data: [], next_page: 'next' }) });
    const client = createBotClient({ transport });
    function Consumer({ conversationId }: { conversationId?: string | null }) {
      const { conversation } = useBotConversation({ conversationId });
      return <span>{conversation?.id ?? 'none'}</span>;
    }
    const content = (conversationId?: string | null) => <BotProvider client={client} botId="bot-a">
      <Consumer conversationId={conversationId} />
    </BotProvider>;
    const view = render(content(null));
    expect(transport.listConversations).not.toHaveBeenCalled();
    view.rerender(content());
    await view.findByText('recent');
    view.rerender(content('older'));
    await view.findByText('older');
    view.rerender(content());
    await view.findByText('recent');
    expect(transport.listConversations).toHaveBeenCalledTimes(2);
    expect(transport.createConversation).not.toHaveBeenCalled();
    view.unmount(); client.dispose();
  });

  it('selects the latest Bot from the template-filtered list and resumes its default conversation', async () => {
    const transport = stubTransport({ listConversations: vi.fn(async botId => ({ data: [{ id: botId + '-conversation' }] })) });
    const client = createBotClient({ transport });
    const first = deferred<{ items: { botId: string }[] }>();
    const listBots = vi.fn(async ({ templateId }: { templateId: string }) => templateId === 'first'
      ? first.promise
      : { items: [{ botId: 'latest-bot' }, { botId: 'older-bot' }] });
    function Consumer() { return <span>{useBotConversation().conversation?.id}</span>; }
    const content = (templateId: string) => <BotProvider client={client} templateId={templateId} listBots={listBots}>
      <Consumer />
    </BotProvider>;
    const view = render(content('first'));
    view.rerender(content('second'));
    await view.findByText('latest-bot-conversation');
    await act(async () => first.resolve({ items: [{ botId: 'old-template-bot' }] }));
    expect(listBots).toHaveBeenLastCalledWith({ templateId: 'second', pageNumber: 1, pageSize: 1, withSimpleConfig: true }, expect.anything());
    expect(transport.listConversations).toHaveBeenCalledOnce();
    expect(view.queryByText('old-template-bot-conversation')).toBeNull();
    view.unmount(); client.dispose();
  });

  it('renders the private chat avatar from the selected Bot profile', async () => {
    const transport = stubTransport({
      listBotEvents: vi.fn(async () => ({ data: [{
        id: 'be_1', type: 'bot.message', message_id: 'welcome', content: [{ type: 'text', text: 'Welcome' }],
      }] })),
    });
    const client = createBotClient({ transport });
    const view = render(<BotProvider client={client} templateId="tpl"
      listBots={async () => ({ items: [{ botId: 'selected', name: 'Planning Bot', avatar }] })}>
      <BotChat />
    </BotProvider>);
    await view.findByText('Welcome');
    expect(view.getByRole('heading', { name: 'Planning Bot' }).closest('header')?.querySelector('img[src="/avatars/leader.svg"]')).toBeTruthy();
    expect(view.getByRole('article').querySelector('img[src="/avatars/leader.svg"]')).toBeTruthy();
    expect(transport.prepare).not.toHaveBeenCalled();
    view.unmount(); client.dispose();
  });

  it('lets the host replace and clear an avatar returned by the template', async () => {
    const client = createBotClient({ transport: stubTransport() });
    const listBots = async () => ({ items: [{ botId: 'selected', name: 'Planner', config: { avatar } }] });
    const screen = (override: BotAvatarConfig | null) =>
      <BotProvider client={client} templateId="tpl" listBots={listBots}
        botProfiles={[{ botId: 'selected', avatar: override }]}>
        <BotChat conversationId={null} />
      </BotProvider>;
    const view = render(screen(workerAvatar));
    const header = (await view.findByRole('heading', { name: 'Planner' })).closest('header')!;
    expect(header.querySelector('img')?.getAttribute('src')).toBe(workerAvatar.url);
    view.rerender(screen(null));
    expect(header.querySelector('[data-bot-avatar="default"]')).toBeTruthy();
    view.unmount(); client.dispose();
  });

  it('renders group sender avatars, moves replies under the loaded root, and submits to the selected member', async () => {
    const live = liveStream();
    const group_id = 'group-a';
    const list = vi.fn().mockResolvedValueOnce({ data: [{
      id: 'ge_2', type: 'bot.message', message_id: 'reply', reply_to_message_id: 'root',
      group_id, bot_id: 'worker', conversation_id: 'worker-session', sender_bot_id: 'leader', to_bot_id: 'worker',
      content: [{ type: 'text', text: 'Delegated work' }],
    }], next_page: 'ge_2' }).mockResolvedValueOnce({ data: [{
      id: 'ge_1', type: 'user.message', message_id: 'root', group_id, bot_id: 'leader', conversation_id: 'leader-session',
      content: [{ type: 'text', text: 'Original topic' }],
    }] });
    const send = vi.fn().mockResolvedValue({ data: [], message_id: 'sent', conversation_id: 'worker-session', delivery_status: 'accepted' });
    const transport = stubTransport({ listGroupEvents: list, openGroupStream: vi.fn(async () => live.connection), sendGroupMessage: send });
    const client = createBotClient({ transport });
    const view = render(<BotProvider client={client} botProfiles={[
      { botId: 'leader', name: 'Planning Bot', avatar },
      { botId: 'worker', name: 'Research Bot', config: { avatar: workerAvatar } },
    ]}>
      <BotGroupChat groupId={group_id} memberBotIds={['leader', 'worker']} />
    </BotProvider>);
    await view.findByText('Earlier thread message');
    const delegated = view.getByRole('article', { name: 'Planning Bot' });
    expect(delegated.querySelector('img[src="/avatars/leader.svg"]')).toBeTruthy();
    expect(within(delegated).getByText('Send to Research Bot')).toBeTruthy();
    await waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
    fireEvent.click(view.getByRole('button', { name: 'Load earlier messages' }));
    const root = (await view.findByText('Original topic')).closest('article');
    expect(root?.parentElement?.querySelector('.bot-thread-replies')?.textContent).toContain('Delegated work');
    expect(view.queryByText('Earlier thread message')).toBeNull();
    act(() => live.emit({
      id: 'ge_3', type: 'bot.message', message_id: 'worker-reply', group_id, sender_bot_id: 'worker',
      content: [{ type: 'text', text: 'Ready' }],
    }));
    const worker = view.getByRole('article', { name: 'Research Bot' });
    expect(worker.querySelector('img[src="/avatars/worker.svg"]')).toBeTruthy();
    fireEvent.click(within(view.getByRole('article', { name: 'Planning Bot' })).getByRole('button', { name: 'Reply' }));
    expect(view.getByText('Replying to Planning Bot')).toBeTruthy();
    fireEvent.change(view.getByRole('combobox', { name: 'Send to' }), { target: { value: 'worker' } });
    const composer = view.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'Please continue' } });
    fireEvent.click(view.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(composer.value).toBe(''));
    expect(send).toHaveBeenCalledExactlyOnceWith(group_id,
      { text: 'Please continue', attachments: [], reply_to_message_id: 'reply', to_bot_id: 'worker' }, undefined);
    expect(transport.listConversations).toHaveBeenCalledTimes(0);
    view.unmount();
    expect(live.connection.close).toHaveBeenCalledOnce();
    expect(transport.interrupt).not.toHaveBeenCalled();
    client.dispose();
  });

  it('renders a single-Bot group view with peer Bot indicators, hides other Bot traffic, and resets drafts on Bot switch', async () => {
    const live = liveStream();
    const lateSend = deferred<{ data: []; message_id: string; conversation_id: string; delivery_status: 'accepted' }>();
    const group_id = 'group-member-view';
    const list = vi.fn().mockResolvedValue({
      data: [
        { id: 'ge_7', type: 'bot.message', message_id: 'worker-user-reply', group_id, sender_bot_id: 'worker', bot_id: 'worker', content: [{ type: 'text', text: 'Worker direct reply' }] },
        { id: 'ge_6', type: 'bot.message', message_id: 'leader-reply', group_id, sender_bot_id: 'leader', bot_id: 'leader', content: [{ type: 'text', text: 'Leader final answer' }] },
        { id: 'ge_5', type: 'bot.message', message_id: 'worker-to-leader', group_id, sender_bot_id: 'worker', to_bot_id: 'leader', bot_id: 'leader', content: [{ type: 'text', text: 'Internal findings' }] },
        { id: 'ge_4', type: 'bot.message', message_id: 'worker-to-ops', group_id, sender_bot_id: 'worker', to_bot_id: 'ops', bot_id: 'ops', content: [{ type: 'text', text: 'Check schedule' }] },
        { id: 'ge_3', type: 'bot.message', message_id: 'leader-to-worker', group_id, sender_bot_id: 'leader', to_bot_id: 'worker', bot_id: 'worker', content: [{ type: 'text', text: 'Please research' }] },
        { id: 'ge_2', type: 'user.message', message_id: 'user-to-worker', group_id, bot_id: 'worker', to_bot_id: 'worker', content: [{ type: 'text', text: 'Hi worker' }] },
        { id: 'ge_1', type: 'user.message', message_id: 'user-to-leader', group_id, bot_id: 'leader', content: [{ type: 'text', text: 'Plan the rollout' }] },
      ],
    });
    const openGroupStream = vi.fn(async () => live.connection);
    const sendGroupMessage = vi.fn(() => lateSend.promise);
    const transport = stubTransport({ listGroupEvents: list, openGroupStream, sendGroupMessage });
    const client = createBotClient({ transport });
    const profiles = [
      { botId: 'leader', name: '产品助理', avatar },
      { botId: 'worker', name: '调研助理', avatar: workerAvatar },
      { botId: 'ops', name: '排期助理', avatar: { url: '/avatars/ops.svg' } },
    ];
    const renderMember = (botId: string) => <BotProvider client={client} botProfiles={profiles}>
      <BotGroupMemberChat groupId={group_id} botId={botId} labels={botUIChinese} />
    </BotProvider>;

    const view = render(renderMember('leader'));
    await view.findByText('Leader final answer');
    expect(view.getByRole('heading', { name: '产品助理' }).closest('header')?.querySelector('img[src="/avatars/leader.svg"]')).toBeTruthy();
    expect(view.getByText('Plan the rollout')).toBeTruthy();
    expect(view.queryByText('Hi worker')).toBeNull();
    expect(view.queryByText('Worker direct reply')).toBeNull();
    expect(view.queryByText('Please research')).toBeNull();
    expect(view.queryByText('Internal findings')).toBeNull();
    expect(view.queryByText('Check schedule')).toBeNull();

    const outgoing = view.getByRole('note', { name: '已发消息给 调研助理' });
    const incoming = view.getByRole('note', { name: '消息来自 调研助理' });
    expect(outgoing.querySelector('img[src="/avatars/worker.svg"]')).toBeTruthy();
    expect(incoming.querySelector('img[src="/avatars/worker.svg"]')).toBeTruthy();
    expect(view.queryByRole('note', { name: /排期助理/ })).toBeNull();

    const composer = view.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '跟进一下进度' } });
    fireEvent.click(view.getByRole('button', { name: '发送消息' }));
    expect(sendGroupMessage).toHaveBeenCalledExactlyOnceWith(
      group_id,
      { text: '跟进一下进度', attachments: [], to_bot_id: 'leader' },
      undefined,
    );

    view.rerender(renderMember('ops'));
    expect(view.getByRole('heading', { name: '排期助理' })).toBeTruthy();
    expect(view.getByRole('note', { name: '消息来自 调研助理' })).toBeTruthy();
    const opsComposer = view.getByRole('textbox') as HTMLTextAreaElement;
    expect(opsComposer.value).toBe('');
    fireEvent.change(opsComposer, { target: { value: '排期草稿' } });
    await act(async () => lateSend.resolve({ data: [], message_id: 'sent', conversation_id: 'leader-session', delivery_status: 'accepted' }));
    expect(opsComposer.value).toBe('排期草稿');
    expect(openGroupStream).toHaveBeenCalledOnce();

    view.unmount();
    client.dispose();
  });

  it('syncs running and stop controls from group bot.session_status in both member and group views', async () => {
    const first = liveStream(), second = liveStream();
    const group_id = 'group-live-status';
    const interrupt = vi.fn(async () => ({ data: [] }));
    const openGroupStream = vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);
    const transport = stubTransport({
      listGroupEvents: vi.fn(async () => ({ data: [] })),
      openGroupStream,
      interrupt,
    });
    const client = createBotClient({ transport });
    const profiles = [
      { botId: 'leader', name: '产品助理', avatar },
      { botId: 'worker', name: '调研助理', avatar: workerAvatar },
    ];
    const renderMember = (botId: string) => <BotProvider client={client} botProfiles={profiles}>
      <BotGroupMemberChat groupId={group_id} botId={botId} labels={botUIChinese} />
    </BotProvider>;

    const view = render(renderMember('leader'));
    await waitFor(() => expect(first.connection.consume).toHaveBeenCalledOnce());
    act(() => first.emit({
      type: 'bot.session_status', group_id, bot_id: 'leader', conversation_id: 'leader-session', status: 'running',
    }));
    expect(view.getByText('正在处理')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: '停止回复' }));
    await waitFor(() => expect(interrupt).toHaveBeenCalledExactlyOnceWith('leader', 'leader-session', { groupId: group_id }));

    // Switching to an idle member hides leader's running state and does not trigger interrupt.
    view.rerender(renderMember('worker'));
    expect(view.queryByText('正在处理')).toBeNull();
    expect(view.getByRole('button', { name: '发送消息' })).toBeTruthy();

    // Multi-Bot group view shows running members and supports stopping a running Bot directly.
    view.rerender(<BotProvider client={client} botProfiles={profiles}>
      <BotGroupChat groupId={group_id} memberBotIds={['leader', 'worker']} labels={botUIChinese} />
    </BotProvider>);
    await waitFor(() => expect(second.connection.consume).toHaveBeenCalledOnce());
    const stopLeader = view.getByRole('button', { name: '停止回复 产品助理' });
    expect(stopLeader.closest('.bot-group-thinking-item')?.textContent).toContain('产品助理');
    fireEvent.click(stopLeader);
    await waitFor(() => expect(interrupt).toHaveBeenCalledTimes(2));

    act(() => second.emit({
      type: 'bot.session_status', group_id, bot_id: 'leader', conversation_id: 'leader-session', status: 'idle',
    }));
    expect(view.queryByRole('button', { name: '停止回复 产品助理' })).toBeNull();

    view.unmount();
    expect(interrupt).toHaveBeenCalledTimes(2);
    client.dispose();
  });

  it('shows default and custom member avatars before the first message', () => {
    const leader = { botId: 'leader', name: 'Leader' };
    const member = { botId: 'member', name: 'Member', avatar, config: { avatar: workerAvatar } };
    const profiles = new Map([[leader.botId, leader], [member.botId, member]]);
    const view = render(<BotChatView messages={[]} botProfile={leader} title="Private" composer={null} />);
    for (const location of ['header', '.bot-empty']) {
      expect(view.container.querySelector(`${location} [data-bot-avatar="default"] svg`)).toBeTruthy();
    }
    view.rerender(<BotChatView messages={[]} threads={[]} memberBotIds={['member', 'leader']} botProfiles={profiles}
      title="Group" composer={null} />);
    for (const location of ['header', '.bot-empty']) {
      const avatars = view.container.querySelector(location)!;
      expect(avatars.querySelector('[aria-label="Member"] img[src="/avatars/worker.svg"]')).toBeTruthy();
      expect(avatars.querySelector('[aria-label="Leader"] [data-bot-avatar="default"]')).toBeTruthy();
    }
  });

  it('falls back from invalid, legacy and broken images, and renders a replacement URL', () => {
    const profile = (detail: BotAvatarConfig, list?: BotAvatarConfig) =>
      <BotChatView messages={[]} title="Private" composer={null}
        botProfile={{ botId: 'bot', config: { avatar: detail }, avatar: list }} />;
    const view = render(profile({ shape: 'old-style' }));
    const header = view.container.querySelector('header')!;
    expect(header.querySelector('img')).toBeNull();
    view.rerender(profile({ url: 'javascript:invalid' }, avatar));
    expect(header.querySelector('img')?.getAttribute('src')).toBe(avatar.url);
    fireEvent.error(header.querySelector('img')!);
    expect(header.querySelector('[data-bot-avatar="default"] svg')).toBeTruthy();
    view.rerender(profile({ url: 'https://example.org/avatar.png' }));
    expect(header.querySelector('img')?.getAttribute('src')).toBe('https://example.org/avatar.png');
    view.rerender(profile({ url: '  ' }));
    expect(header.querySelector('img')).toBeNull();
  });

  it('does not open or create a conversation when the template has no matching Bot', async () => {
    const transport = stubTransport();
    const client = createBotClient({ transport });
    const view = render(<BotProvider client={client} templateId="empty" listBots={async () => ({ items: [] })}>
      <BotChat />
    </BotProvider>);
    expect((await view.findByRole('alert')).textContent).toBe('This template has no Bot.');
    expect(transport.listConversations).not.toHaveBeenCalled();
    expect(transport.createConversation).not.toHaveBeenCalled();
    view.unmount(); client.dispose();
  });

  it('creates one default conversation for concurrent chats and sends without a conversation prop', async () => {
    const transport = stubTransport({ listConversations: vi.fn(async () => ({ data: [] })) });
    const client = createBotClient({ transport });
    const view = render(<StrictMode><BotProvider client={client} botId="bot-a"><BotChat /><BotChat /></BotProvider></StrictMode>);
    await waitFor(() => expect(view.getAllByRole('textbox')[0]?.hasAttribute('disabled')).toBe(false));
    fireEvent.change(view.getAllByRole('textbox')[0]!, { target: { value: 'Hello Bot' } });
    fireEvent.click(view.getAllByRole('button', { name: 'Send message' })[0]!);
    await waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
    expect(transport.listConversations).toHaveBeenCalledOnce();
    expect(transport.createConversation).toHaveBeenCalledOnce();
    expect(vi.mocked(transport.sendMessage).mock.calls[0]?.slice(0, 3)).toEqual([
      'bot-a', 'new-conversation', { text: 'Hello Bot', attachments: [] },
    ]);
    view.unmount(); client.dispose();
  });

  it('does not show the previous Bot list while switching Bot or after a late response', async () => {
    const late = deferred<{ data: { id: string }[] }>();
    const transport = stubTransport({ listConversations: vi.fn(async botId => botId === 'bot-a' ? late.promise : { data: [{ id: 'bot-b-session' }] }) });
    const client = createBotClient({ transport });
    function List() { const state = useBotConversations(); return <div>{state.data.map(c => c.id).join(',')}</div>; }
    const view = render(<BotProvider client={client} botId="bot-a"><List /></BotProvider>);
    view.rerender(<BotProvider client={client} botId="bot-b"><List /></BotProvider>);
    await waitFor(() => expect(view.getByText('bot-b-session')).toBeTruthy());
    await act(async () => late.resolve({ data: [{ id: 'bot-a-private-session' }] }));
    expect(view.queryByText('bot-a-private-session')).toBeNull();
    client.dispose();
  });
});

describe('Chat UI contracts', () => {
  it('keeps connector actions tied to the current card status inside a host bubble', async () => {
    const authorize = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const show = (status: string, expiresAt?: string) => <BotMessageContent message={{
      id: 'm', role: 'assistant', complete: true, parts: [{ type: 'connector', card: {
        id: 'c', key: 'GitHub', actionId: 'a', status, expiresAt,
      } }],
    }} onAuthorizeConnector={authorize} onFinishConnector={finish} />;
    const view = render(show('authorization_required'));
    fireEvent.click(view.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(authorize).toHaveBeenCalledTimes(1));
    expect(view.getByRole('status').textContent).toBe('Authorization required');
    view.rerender(show('applying'));
    expect(view.getAllByRole('button').map(button => button.textContent)).toEqual(['Check authorization']);
    view.rerender(show('connected', '2020-01-01T00:00:00Z'));
    expect(view.getByRole('status').textContent).toBe('Connected');
    expect(view.queryByRole('button')).toBeNull();
    view.rerender(show('pending', '2020-01-01T00:00:00Z'));
    expect(view.getByRole('status').textContent).toBe('Authorization expired');
    expect(view.queryByRole('button')).toBeNull();
  });

  it('renders delivered messages and connector revisions while retaining raw events for diagnostics', async () => {
    const chatStream = liveStream(), fullStream = liveStream();
    const tool = { id: 'tool', type: 'agent.tool_use', name: 'Internal search' };
    const child = { id: 'child', type: 'agent.message', session_thread_id: 'sthr_child', content: [{ type: 'text', text: 'Child answer' }] };
    const reply = { id: 'be_2', message_id: 'reply', type: 'bot.message', content: [{ type: 'text', text: 'Main answer' }] };
    const transport = stubTransport({
      listBotEvents: vi.fn(async (_bot, _id, options) => options?.page
        ? { data: [{ id: 'be_1', message_id: 'older', type: 'user.message', content: [{ type: 'text', text: 'Earlier question' }] }] }
        : { data: [
            reply, child, tool,
            { id: 'raw-main', type: 'agent.message', content: [{ type: 'text', text: 'Private text' }] },
          ], next_page: 'earlier' }),
      listEvents: vi.fn(async () => ({ data: [child, tool] })),
      openBotStream: vi.fn(async () => chatStream.connection),
      openEventStream: vi.fn(async () => fullStream.connection),
    });
    const client = createBotClient({ transport });
    const onEvent = vi.fn();
    function Detail() {
      useConversationEvents({ conversationId: 'session-a', onEvent });
      return null;
    }
    const view = render(<BotProvider client={client} botId="bot-a">
      <BotChat conversationId="session-a" /><Detail />
    </BotProvider>);
    await view.findByText('Main answer');
    expect(view.queryByText('Child answer')).toBeNull();
    expect(view.queryByText('Internal search')).toBeNull();
    expect(view.queryByText('Private text')).toBeNull();
    expect(onEvent).toHaveBeenCalledWith(child);
    expect(onEvent).toHaveBeenCalledWith(tool);
    expect(transport.openBotStream).toHaveBeenCalledOnce();
    expect(transport.openEventStream).toHaveBeenCalledOnce();
    await act(async () => {
      chatStream.emit({ type: 'event_start', session_thread_id: 'sthr_child', event: { id: 'child-live', type: 'agent.message' } });
      chatStream.emit({ type: 'event_delta', event_id: 'child-live', delta: { content: { text: 'Child delta' } } });
      chatStream.emit({ type: 'event_start', event: { id: 'main-live', type: 'agent.message' } });
      chatStream.emit({ type: 'event_delta', event_id: 'main-live', delta: { content: { text: 'Main delta' } } });
      chatStream.emit({ id: 'be_3', type: 'bot.connector', card_id: 'connection', connector_key: 'github', status: 'configured' });
      chatStream.emit({ id: 'be_10', type: 'bot.connector', card_id: 'connection', connector_key: 'github', status: 'connected' });
      chatStream.emit({ id: 'be_9', type: 'bot.connector', card_id: 'connection', connector_key: 'github', status: 'applying' });
      chatStream.emit({
        id: 'be_11', type: 'bot.message', message_id: 'files',
        content: [{ type: 'document', title: 'report.txt', source: { type: 'file', file_id: 'file_report' } }],
      });
    });
    expect(view.queryByText('Child delta')).toBeNull();
    expect(view.queryByText('Main delta')).toBeNull();
    expect(view.getByText('Connected')).toBeTruthy();
    expect(view.queryByText('Configuration saved')).toBeNull();
    expect(view.getByText('report.txt')).toBeTruthy();
    await act(async () => chatStream.emit({ id: 'be_12', type: 'bot.question', question_id: 'q_1', question: 'Choose a format', options: ['PDF'] }));
    fireEvent.click(await view.findByRole('button', { name: 'PDF' }));
    await waitFor(() => expect(transport.sendMessage).toHaveBeenCalledWith('bot-a', 'session-a', { text: 'PDF', question_id: 'q_1' }, undefined));
    await act(async () => chatStream.emit({
      id: 'be_13', type: 'user.message', message_id: 'chosen', question_id: 'q_1', content: [{ type: 'text', text: 'PDF' }],
    }));
    await view.findByText('Answered');
    fireEvent.click(view.getByRole('button', { name: 'Load earlier messages' }));
    await view.findByText('Earlier question');
    expect(view.getAllByRole('article').map(item => item.getAttribute('data-message-id'))).toEqual(['older', 'reply', 'connection', 'files', 'q_1', 'chosen']);
    view.unmount();
    client.dispose();
  });

  it('renders GFM and code, skips raw HTML, and reports host copy failure accurately', async () => {
    const copy = vi.fn(async () => { throw new Error('Clipboard unavailable'); });
    const view = render(<BotMarkdown onCopy={copy} text={'# Heading\n\n| A | B |\n| - | - |\n| one | two |\n\n```ts\nconst x = 1;\n```\n\n<script>bad()</script>\n\n[unsafe](javascript:alert%281%29)'} />);
    expect(view.getByRole('heading', { name: 'Heading' })).toBeTruthy();
    expect(view.getByRole('table')).toBeTruthy();
    expect(view.container.querySelector('script')).toBeNull();
    expect(view.getByText('unsafe').getAttribute('href')).not.toContain('javascript:');
    fireEvent.click(view.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(view.getByRole('button', { name: 'Could not copy' })).toBeTruthy());
    expect(copy).toHaveBeenCalledWith('const x = 1;\n');
    expect(view.queryByRole('button', { name: 'Copied' })).toBeNull();
  });

  it('respects IME and Shift+Enter, locks duplicate submits, and preserves controlled drafts after failure', async () => {
    const pending = deferred<void>();
    const submit = vi.fn(() => pending.promise);
    const view = render(<BotComposer value="中文草稿" onValueChange={() => {}} onSubmit={submit} />);
    const input = view.getByRole('textbox');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(submit).toHaveBeenCalledOnce();
    await act(async () => pending.reject(new Error('Failed')));
    expect(view.getByRole('alert').textContent).toBe(botUIEnglish.requestFailed);
    expect((input as HTMLTextAreaElement).value).toBe('中文草稿');
  });

  it('blocks uploading and failed files and passes only original ready references to the existing SDK', async () => {
    const transport = stubTransport();
    const client = createBotClient({ transport });
    const attachment = { file_id: 'native-file-id' };
    const renderChat = (status: 'uploading' | 'failed' | 'ready') => <BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" attachments={[
      status === 'ready' ? { id: 'file', name: 'Report.pdf', status, attachment } : { id: 'file', name: 'Report.pdf', status },
    ]} /></BotProvider>;
    const view = render(renderChat('uploading'));
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));
    expect((view.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(renderChat('failed'));
    expect((view.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(renderChat('ready'));
    fireEvent.click(view.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
    expect(vi.mocked(transport.sendMessage).mock.calls[0]?.slice(0, 3)).toEqual(['bot-a', 'conversation-a', { text: '', attachments: [attachment] }]);
    client.dispose();
  });

  it('keeps an unconfirmed write draft, gives no resend shortcut, and never repeats that write', async () => {
    const transport = stubTransport({ sendMessage: vi.fn(async () => { throw new Error('Response lost'); }) });
    const client = createBotClient({ transport });
    const view = render(<BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" /></BotProvider>);
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Keep this draft' } });
    fireEvent.click(view.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(view.getByRole('alert').textContent).toBe(botUIEnglish.requestUnknown));
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep this draft');
    expect(view.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(transport.sendMessage).toHaveBeenCalledOnce();
    view.unmount(); client.dispose();
    expect(transport.interrupt).not.toHaveBeenCalled();
  });

  it('resets transient controls across Bot changes and ignores the old send completion', async () => {
    const late = deferred<{ data: [] }>();
    const transport = stubTransport({ sendMessage: vi.fn(() => late.promise) });
    const client = createBotClient({ transport });
    const sent = vi.fn();
    const content = (botId: string) => <BotProvider client={client} botId={botId}><BotChat conversationId="same-conversation" onAttachmentsSent={sent} /></BotProvider>;
    const view = render(content('bot-a'));
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Bot A draft' } });
    fireEvent.click(view.getByRole('button', { name: 'Send message' }));
    view.rerender(content('bot-b'));
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Bot B draft' } });
    expect((view.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => late.resolve({ data: [] }));
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Bot B draft');
    expect(sent).not.toHaveBeenCalled();
    view.unmount(); client.dispose();
    expect(transport.interrupt).not.toHaveBeenCalled();
  });

  it('downloads chat attachments via signed URL without calling legacy downloadConversationFile, and falls back on 404', async () => {
    const signedUrl = 'https://bucket.oss-cn-beijing.aliyuncs.com/openma/managed-files/tn/file_signed?x-oss-signature=1';
    const getFileDownloadUrl = vi.fn()
      .mockResolvedValueOnce({
        url: signedUrl,
        expires_at: '2026-12-01T14:00:00Z',
        filename: 'report.pdf',
        mime_type: 'application/pdf',
        size_bytes: 12,
      })
      .mockRejectedValueOnce(new BotSdkError('Not found', { operation: 'getFileDownloadUrl', status: 404 }));
    const downloadConversationFile = vi.fn(async () => new Blob(['legacy-pdf'], { type: 'application/pdf' }));
    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download });
    });
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:fallback-pdf');
    URL.revokeObjectURL = vi.fn();
    const transport = stubTransport({
      getFileDownloadUrl,
      downloadConversationFile,
      listBotEvents: vi.fn(async () => ({
        data: [{
          id: 'be_1',
          type: 'bot.message',
          content: [{ type: 'document', title: 'report.pdf', source: { type: 'file', file_id: 'file_signed', media_type: 'application/pdf' } }],
        }],
        next_page: null,
      })),
    });
    const client = createBotClient({ transport });
    const view = render(<BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" /></BotProvider>);
    try {
      const btn = await view.findByRole('button', { name: 'Download report.pdf' });
      fireEvent.click(btn);
      await waitFor(() => expect(clicked).toHaveLength(1));
      expect(getFileDownloadUrl).toHaveBeenCalledWith('file_signed', { disposition: 'attachment' });
      expect(downloadConversationFile).not.toHaveBeenCalled();
      expect(clicked[0]).toEqual({ href: signedUrl, download: 'report.pdf' });

      fireEvent.click(btn);
      await waitFor(() => expect(clicked).toHaveLength(2));
      expect(downloadConversationFile).toHaveBeenCalledOnce();
      expect(clicked[1]).toEqual({ href: 'blob:fallback-pdf', download: 'report.pdf' });
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      view.unmount();
      client.dispose();
    }
  });

  it('caches image thumbnails and video covers across remounts and only requests full URLs on preview or download', async () => {
    const thumbSignedUrl = 'https://bucket.oss-cn-beijing.aliyuncs.com/openma/managed-files/tn/thumb?x-oss-signature=t1';
    const fullVideoUrl = 'https://bucket.oss-cn-beijing.aliyuncs.com/openma/managed-files/tn/clip.mp4?x-oss-signature=v1';
    const attachVideoUrl = 'https://bucket.oss-cn-beijing.aliyuncs.com/openma/managed-files/tn/clip.mp4?x-oss-signature=dl';
    const getFileDownloadUrl = vi.fn(async (id: string, opts?: { disposition?: string; variant?: string }) => {
      if (opts?.variant === 'thumbnail') {
        return {
          url: thumbSignedUrl,
          expires_at: '2026-12-01T14:00:00Z',
          filename: id === 'file_img' ? 'chart.png' : 'clip.mp4',
          mime_type: id === 'file_img' ? 'image/webp' : 'image/jpeg',
          source_mime_type: id === 'file_img' ? 'image/png' : 'video/mp4',
          size_bytes: 1024,
        };
      }
      if (opts?.disposition === 'inline') {
        return {
          url: fullVideoUrl,
          expires_at: '2026-12-01T14:00:00Z',
          filename: 'clip.mp4',
          mime_type: 'video/mp4',
          size_bytes: 8192,
        };
      }
      return {
        url: attachVideoUrl,
        expires_at: '2026-12-01T14:00:00Z',
        filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: 8192,
      };
    });
    const fetchSignedFile = vi.fn(async () => new Blob(['thumb-bytes'], { type: 'image/webp' }));
    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download });
    });
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    let blobSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:cached-thumb-${++blobSeq}`);
    URL.revokeObjectURL = vi.fn();

    const transport = stubTransport({
      getFileDownloadUrl,
      fetchSignedFile,
      listBotEvents: vi.fn(async () => ({
        data: [{
          id: 'be_media',
          type: 'bot.message',
          content: [
            { type: 'image', title: 'chart.png', source: { type: 'file', file_id: 'file_img', media_type: 'image/png' } },
            { type: 'document', title: 'clip.mp4', source: { type: 'file', file_id: 'file_vid', media_type: 'video/mp4' } },
          ],
        }],
        next_page: null,
      })),
    });
    const client = createBotClient({ transport });
    let view = render(<BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" /></BotProvider>);
    try {
      await waitFor(() => expect(view.container.querySelectorAll('.bot-media-preview img')).toHaveLength(2));
      expect(getFileDownloadUrl).toHaveBeenCalledTimes(2);
      expect(fetchSignedFile).toHaveBeenCalledTimes(2);

      // Remounting reuses cached thumbnail blobs with zero new signed URL or OSS fetches.
      view.unmount();
      view = render(<BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" /></BotProvider>);
      await waitFor(() => expect(view.container.querySelectorAll('.bot-media-preview img')).toHaveLength(2));
      expect(getFileDownloadUrl).toHaveBeenCalledTimes(2);
      expect(fetchSignedFile).toHaveBeenCalledTimes(2);

      // Clicking video tile requests full inline signed URL on demand.
      fireEvent.click(view.getByRole('button', { name: 'clip.mp4' }));
      await waitFor(() => expect(view.container.querySelector('.bot-media-lightbox video')?.getAttribute('src')).toBe(fullVideoUrl));
      fireEvent.click(view.getByRole('button', { name: 'Close' }));

      // Clicking download requests attachment signed URL only when clicked.
      fireEvent.click(view.getByRole('button', { name: 'Download clip.mp4' }));
      await waitFor(() => expect(clicked).toEqual([{ href: attachVideoUrl, download: 'clip.mp4' }]));
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      view.unmount();
      client.dispose();
    }
  });

  it('distinguishes primary active session from idle session with running subagent threads in BotChat', async () => {
    const live = liveStream();
    const sendMessage = vi.fn(async () => ({ data: [] }));
    const interrupt = vi.fn(async () => ({ data: [] }));
    const client = createBotClient({
      transport: stubTransport({
        listBotEvents: vi.fn(async () => ({
          data: [{ id: 'be_1', type: 'bot.message', message_id: 'm1', content: [{ type: 'text', text: 'Started background tasks' }] }],
        })),
        openBotStream: vi.fn(async () => live.connection),
        sendMessage,
        interrupt,
      }),
    });
    const view = render(
      <BotProvider client={client} botId="bot-a">
        <BotChat conversationId="conv-1" labels={botUIChinese} />
      </BotProvider>,
    );
    try {
      await waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
      act(() => {
        live.emit({ type: 'bot.session_status', status: 'idle', stop_reason: { type: 'end_turn' } });
        live.emit({
          type: 'bot.subagent_status', status: 'running', active_count: 2,
          subagents: [
            { thread_id: 'sthr_1', agent_name: 'search', status: 'running' },
            { thread_id: 'sthr_2', agent_name: 'writer', status: 'running' },
          ],
        });
      });

      const subagentBar = await waitFor(() => view.container.querySelector('.bot-subagent-status[data-activity="subagent"]'));
      expect(subagentBar?.textContent).toContain('2 个后台任务进行中，可继续对话');
      expect(view.container.querySelector('.bot-thinking')).toBeNull();

      // Composer remains send-enabled while only subagents are active.
      fireEvent.change(view.getByRole('textbox', { name: botUIChinese.composer }), { target: { value: '顺便帮我看下另一个问题' } });
      const sendBtn = view.getByRole('button', { name: botUIChinese.send }) as HTMLButtonElement;
      expect(sendBtn.disabled).toBe(false);
      fireEvent.click(sendBtn);
      await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

      // Clicking Stop tasks triggers interrupt.
      fireEvent.click(view.getByRole('button', { name: botUIChinese.stopSubagents }));
      await waitFor(() => expect(interrupt).toHaveBeenCalledOnce());

      // When primary session is active, primary thinking indicator takes precedence and composer shows Stop.
      act(() => {
        live.emit({ type: 'bot.session_status', status: 'running' });
      });
      await waitFor(() => expect(view.container.querySelector('.bot-thinking[data-activity="session"]')).not.toBeNull());
      expect(view.container.querySelector('.bot-subagent-status')).toBeNull();
      expect(view.getByRole('button', { name: botUIChinese.stop })).toBeTruthy();
    } finally {
      view.unmount();
      client.dispose();
    }
  });

  it('distinguishes primary active and subagent-only active members in BotGroupChat and BotGroupMemberChat', async () => {
    const live = liveStream();
    const interrupt = vi.fn(async () => ({ data: [] }));
    const sendGroupMessage = vi.fn(async () => ({
      data: [], message_id: 'gm_1', conversation_id: 'conv-worker', delivery_status: 'accepted' as const,
    }));
    const client = createBotClient({
      transport: stubTransport({
        listGroupEvents: vi.fn(async () => ({ data: [] })),
        openGroupStream: vi.fn(async () => live.connection),
        sendGroupMessage,
        interrupt,
      }),
    });
    const profiles = [
      { botId: 'lead', name: 'Lead' },
      { botId: 'worker', name: 'Worker' },
    ];
    const groupView = render(
      <BotProvider client={client} botProfiles={profiles}>
        <BotGroupChat groupId="grp-1" memberBotIds={['lead', 'worker']} labels={botUIChinese} />
      </BotProvider>,
    );
    try {
      await waitFor(() => expect(live.connection.consume).toHaveBeenCalledOnce());
      act(() => {
        live.emit({ type: 'bot.session_status', group_id: 'grp-1', bot_id: 'lead', conversation_id: 'conv-lead', status: 'running' });
        live.emit({ type: 'bot.session_status', group_id: 'grp-1', bot_id: 'worker', conversation_id: 'conv-worker', status: 'idle' });
        live.emit({
          type: 'bot.subagent_status', group_id: 'grp-1', bot_id: 'worker', conversation_id: 'conv-worker',
          status: 'running', active_count: 1,
          subagents: [{ thread_id: 'sthr_w1', agent_name: 'helper', status: 'running' }],
        });
      });

      const sessionItem = await waitFor(() => groupView.container.querySelector('.bot-group-thinking-item[data-activity="session"]'));
      const subagentItem = groupView.container.querySelector('.bot-group-thinking-item[data-activity="subagent"]');
      expect(sessionItem?.textContent).toContain('Lead');
      expect(sessionItem?.textContent).toContain('正在处理');
      expect(subagentItem?.textContent).toContain('Worker');
      expect(subagentItem?.textContent).toContain('后台任务进行中');

      // Stop button on subagent-only active member interrupts that member's conversation.
      fireEvent.click(within(subagentItem as HTMLElement).getByRole('button', { name: `${botUIChinese.stop} Worker` }));
      await waitFor(() => expect(interrupt).toHaveBeenCalledWith('worker', 'conv-worker', { groupId: 'grp-1' }));

      groupView.unmount();

      // Member perspective shows subagent status bar and keeps composer send-enabled.
      const memberView = render(
        <BotProvider client={client} botProfiles={profiles}>
          <BotGroupMemberChat groupId="grp-1" botId="worker" labels={botUIChinese} />
        </BotProvider>,
      );
      try {
        const memberSubagent = await waitFor(() => memberView.container.querySelector('.bot-subagent-status[data-activity="subagent"]'));
        expect(memberSubagent?.textContent).toContain('后台任务进行中，可继续对话');
        expect(memberView.container.querySelector('.bot-thinking')).toBeNull();
        fireEvent.change(memberView.getByRole('textbox', { name: botUIChinese.composer }), { target: { value: '继续沟通' } });
        const sendBtn = memberView.getByRole('button', { name: botUIChinese.send }) as HTMLButtonElement;
        expect(sendBtn.disabled).toBe(false);
        fireEvent.click(sendBtn);
        await waitFor(() => expect(sendGroupMessage).toHaveBeenCalledOnce());
      } finally {
        memberView.unmount();
      }
    } finally {
      client.dispose();
    }
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotClient, createMemoryBotCache } from '../src/core/index.js';
import type { BotEvent } from '../src/core/index.js';
import { BotProvider } from '../src/react/index.js';
import { BotAnchors, BotChat, BotGroupChat, BotGroupMemberChat, botUIChinese } from '../src/ui/index.js';
import { liveStream, stubTransport } from './fixtures.js';

afterEach(cleanup);

function makePrivateHistory(turnCount: number): BotEvent[] {
  const events: BotEvent[] = [];
  for (let i = 1; i <= turnCount; i++) {
    const seq = (i - 1) * 2 + 1;
    events.push({
      id: `be_${seq}`,
      type: 'user.message',
      message_id: `u_${i}`,
      content: [{ type: 'text', text: `User question ${i}` }],
    });
    events.push({
      id: `be_${seq + 1}`,
      type: 'bot.message',
      message_id: `b_${i}`,
      content: [{ type: 'text', text: `Bot answer ${i}` }],
    });
  }
  return events;
}

describe('Anchor rail, mobile drawer, and cache-backed UI navigation', () => {
  it('keeps anchors off by default, allows cache without anchors, and requires cache for BotChat anchors', async () => {
    const history = makePrivateHistory(3).reverse();
    const liveA = liveStream(), liveB = liveStream();
    const transportA = stubTransport({
      openBotStream: async () => liveA.connection,
      listBotEvents: async () => ({ data: history }),
      listConversations: async () => ({ data: [{ id: 'c1' }] }),
    });
    const transportB = stubTransport({
      openBotStream: async () => liveB.connection,
      listBotEvents: async () => ({ data: history }),
      listConversations: async () => ({ data: [{ id: 'c1' }] }),
    });

    // 1. Cache ON, showAnchors OFF (default)
    const cachedClient = createBotClient({ transport: transportA, cache: createMemoryBotCache() });
    const cachedOnly = render(
      <BotProvider client={cachedClient} botId="bot-a">
        <BotChat labels={botUIChinese} />
      </BotProvider>,
    );
    await cachedOnly.findByText('Bot answer 3');
    expect(cachedOnly.queryByRole('navigation', { name: '消息定位' })).toBeNull();
    cachedOnly.unmount();
    cachedClient.dispose();

    // 2. Cache OFF, showAnchors ON -> no anchors emitted because anchors depend on cache
    const uncachedClient = createBotClient({ transport: transportB });
    const uncachedAnchors = render(
      <BotProvider client={uncachedClient} botId="bot-a">
        <BotChat showAnchors labels={botUIChinese} />
      </BotProvider>,
    );
    await uncachedAnchors.findByText('Bot answer 3');
    expect(uncachedAnchors.queryByRole('navigation', { name: '消息定位' })).toBeNull();
    uncachedAnchors.unmount();
    uncachedClient.dispose();
  });

  it('previews user prompts on focus/hover, supports keyboard navigation, and jumps across cached windows', async () => {
    const cache = createMemoryBotCache();
    const allEvents = makePrivateHistory(75); // 150 events total
    const feedKey = JSON.stringify(['conv', 'bot', 'bot-a', 'c-long', null]);
    await cache.appendEvents(feedKey, allEvents, {
      newestCursor: 'be_150',
      olderPage: null,
      reachedBeginning: true,
    });

    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({ data: [] }),
        listConversations: async () => ({ data: [{ id: 'c-long' }] }),
      }),
      cache,
      cacheOptions: { maxMountedMessages: 80 },
    });

    const view = render(
      <BotProvider client={client} botId="bot-a">
        <BotChat conversationId="c-long" showAnchors labels={botUIChinese} />
      </BotProvider>,
    );

    await view.findByText('Bot answer 75');
    // Earliest turn u_1 is NOT initially mounted in DOM (only tail 60 events mounted)
    expect(view.queryByText('User question 1')).toBeNull();

    const nav = view.getByRole('navigation', { name: '消息定位' });
    const tickButtons = within(nav).getAllByRole('button');
    expect(tickButtons).toHaveLength(75);

    // Focus first tick -> preview pill appears with user prompt text (no bookmark button)
    fireEvent.focus(tickButtons[0]!);
    const previewPill = view.container.querySelector('.bot-anchor-preview');
    expect(previewPill?.textContent).toBe('User question 1');

    // ArrowDown moves focus to second tick and updates preview
    fireEvent.keyDown(tickButtons[0]!, { key: 'ArrowDown' });
    expect(view.container.querySelector('.bot-anchor-preview')?.textContent).toBe('User question 2');

    // Click tick #2 -> switches to Jump Window, mounts User question 2, highlights it, and shows newer/latest controls!
    await act(async () => {
      fireEvent.click(tickButtons[1]!);
    });

    const log = view.getByRole('log');
    const jumpedMsg = (await within(log).findByText('User question 2')).closest('article');
    expect(jumpedMsg?.getAttribute('data-anchor-highlight')).toBe('true');
    expect(view.getByRole('button', { name: '加载后续消息' })).toBeTruthy();
    const latestBtn = view.getByRole('button', { name: '回到最新消息' });
    expect(latestBtn).toBeTruthy();

    // Clicking Jump to latest restores the live tail!
    fireEvent.click(latestBtn);
    await view.findByText('Bot answer 75');
    expect(view.queryByRole('button', { name: '加载后续消息' })).toBeNull();

    view.unmount();
    client.dispose();
  });

  it('opens and closes the mobile directory drawer and jumps to the selected user message', async () => {
    const cache = createMemoryBotCache();
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({ data: makePrivateHistory(4).reverse() }),
        listConversations: async () => ({ data: [{ id: 'c-mobile' }] }),
      }),
      cache,
    });

    const view = render(
      <BotProvider client={client} botId="bot-a">
        <BotChat conversationId="c-mobile" showAnchors labels={botUIChinese} />
      </BotProvider>,
    );
    await view.findByText('Bot answer 4');

    const trigger = view.container.querySelector<HTMLButtonElement>('.bot-anchor-trigger');
    expect(trigger).toBeTruthy();
    fireEvent.click(trigger!);

    const dialog = view.getByRole('dialog', { name: '消息定位' });
    expect(within(dialog).getAllByRole('button')).toHaveLength(5); // 1 close + 4 anchor items

    // Escape closes the drawer
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(view.queryByRole('dialog', { name: '消息定位' })).toBeNull();

    // Reopen and tap item #1
    fireEvent.click(trigger!);
    const reopened = view.getByRole('dialog', { name: '消息定位' });
    const firstItem = within(reopened).getByText('User question 1').closest('button')!;
    await act(async () => {
      fireEvent.click(firstItem);
    });
    expect(view.queryByRole('dialog', { name: '消息定位' })).toBeNull();
    expect(view.getByText('User question 1').closest('article')?.getAttribute('data-anchor-highlight')).toBe('true');

    view.unmount();
    client.dispose();
  });

  it('aligns group chat anchors to thread visual order and filters member chat anchors to the focused Bot', async () => {
    const groupId = 'grp-1';
    const groupEvents: BotEvent[] = [
      // Thread 1 root (user -> leader)
      { id: 'ge_1', type: 'user.message', message_id: 'root_1', group_id: groupId, bot_id: 'leader', to_bot_id: 'leader', content: [{ type: 'text', text: 'Topic 1 root' }] },
      { id: 'ge_2', type: 'bot.message', message_id: 'bot_reply_1', reply_to_message_id: 'root_1', group_id: groupId, bot_id: 'leader', sender_bot_id: 'leader', content: [{ type: 'text', text: 'Leader response' }] },
      // Thread 2 root (user -> worker)
      { id: 'ge_3', type: 'user.message', message_id: 'root_2', group_id: groupId, bot_id: 'worker', to_bot_id: 'worker', content: [{ type: 'text', text: 'Topic 2 worker' }] },
      // Later user follow-up inside Thread 1 (chronologically after root_2, visually rendered inside Thread 1 BEFORE root_2!)
      { id: 'ge_4', type: 'user.message', message_id: 'followup_1', reply_to_message_id: 'root_1', group_id: groupId, bot_id: 'leader', to_bot_id: 'leader', content: [{ type: 'text', text: 'Topic 1 follow-up' }] },
      // Another user turn to worker so worker also has >= 2 user turns
      { id: 'ge_5', type: 'user.message', message_id: 'root_3', group_id: groupId, bot_id: 'worker', to_bot_id: 'worker', content: [{ type: 'text', text: 'Topic 3 worker' }] },
    ];

    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        listGroupEvents: async () => ({ data: [...groupEvents].reverse() }),
        openGroupStream: async () => live.connection,
      }),
      cache: createMemoryBotCache(),
    });

    // 1. GroupChat: visual thread order puts followup_1 BEFORE root_2, and excludes bot_reply_1!
    const groupView = render(
      <BotProvider client={client}>
        <BotGroupChat groupId={groupId} memberBotIds={['leader', 'worker']} showAnchors labels={botUIChinese} />
      </BotProvider>,
    );
    await groupView.findByText('Topic 3 worker');
    const groupNav = groupView.getByRole('navigation', { name: '消息定位' });
    const groupAriaLabels = within(groupNav).getAllByRole('button').map(btn => btn.getAttribute('aria-label'));
    expect(groupAriaLabels).toEqual([
      '定位到：Topic 1 root',
      '定位到：Topic 1 follow-up',
      '定位到：Topic 2 worker',
      '定位到：Topic 3 worker',
    ]);
    groupView.unmount();

    // 2. GroupMemberChat focused on 'worker': only worker's user messages appear!
    const memberView = render(
      <BotProvider client={client}>
        <BotGroupMemberChat groupId={groupId} botId="worker" showAnchors labels={botUIChinese} />
      </BotProvider>,
    );
    await memberView.findByText('Topic 3 worker');
    const memberNav = memberView.getByRole('navigation', { name: '消息定位' });
    const memberAriaLabels = within(memberNav).getAllByRole('button').map(btn => btn.getAttribute('aria-label'));
    expect(memberAriaLabels).toEqual([
      '定位到：Topic 2 worker',
      '定位到：Topic 3 worker',
    ]);
    memberView.unmount();
    client.dispose();
  });

  it('configures isolated cache automatically via BotProvider cache prop', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => {
      const target = String(url);
      if (target.endsWith('/conversations')) return Response.json({ data: [{ id: 'conv-p' }] });
      if (target.includes('/bot-events')) return Response.json({ data: makePrivateHistory(2).reverse() });
      return new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const view = render(
        <BotProvider
          baseUrl="/bot-runtime"
          botId="bot-a"
          identity={{ externalId: 'user-1' }}
          getTemporaryToken={async () => ({ key: 'bot_ik_token', expiresAt: Date.now() + 60_000 })}
          cache
        >
          <BotChat showAnchors labels={botUIChinese} />
        </BotProvider>,
      );
      await waitFor(() => expect(view.getByRole('navigation', { name: '消息定位' })).toBeTruthy());
      expect(within(view.getByRole('navigation', { name: '消息定位' })).getAllByRole('button')).toHaveLength(2);
      view.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports compound <BotChat><BotAnchors /></BotChat> composition with custom styling, placement, and preview', async () => {
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({ data: makePrivateHistory(3).reverse() }),
        listConversations: async () => ({ data: [{ id: 'conv-slot' }] }),
      }),
      cache: createMemoryBotCache(),
    });

    const view = render(
      <BotProvider client={client} botId="bot-a">
        <BotChat conversationId="conv-slot" labels={botUIChinese}>
          <BotAnchors
            className="custom-anchor-layer"
            railClassName="custom-rail"
            tickClassName="custom-tick"
            previewClassName="custom-preview"
            placement="right"
            style={{ top: '16px' }}
            renderPreview={(anchor, idx) => <span>{`#${idx + 1}: ${anchor.preview}`}</span>}
          />
        </BotChat>
      </BotProvider>,
    );

    await view.findByText('Bot answer 3');
    const nav = view.getByRole('navigation', { name: '消息定位' });
    // Mounted inside .bot-timeline with custom classes, placement, and style
    expect(nav.parentElement?.classList.contains('bot-timeline')).toBe(true);
    expect(nav.classList.contains('custom-anchor-layer')).toBe(true);
    expect(nav.getAttribute('data-placement')).toBe('right');
    expect(nav.style.top).toBe('16px');
    expect(nav.querySelector('.custom-rail')).toBeTruthy();
    expect(nav.querySelectorAll('.custom-tick')).toHaveLength(3);

    const ticks = within(nav).getAllByRole('button');
    fireEvent.focus(ticks[2]!);
    const preview = nav.querySelector('.custom-preview');
    expect(preview?.textContent).toBe('#3: User question 3');

    await act(async () => {
      fireEvent.click(ticks[0]!);
    });
    const log = view.getByRole('log');
    expect(within(log).getByText('User question 1').closest('article')?.getAttribute('data-anchor-highlight')).toBe('true');

    view.unmount();
    client.dispose();
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotClient, extractLatestSuggestions, parseMessageSuggestions } from '../src/core/index.js';
import type { BotEvent } from '../src/core/index.js';
import { BotProvider } from '../src/react/index.js';
import { BotChat, BotGroupChat, botUIChinese } from '../src/ui/index.js';
import { liveStream, stubTransport } from './fixtures.js';

afterEach(cleanup);

describe('Bot message suggestions projection and UI chips', () => {
  it('normalizes structured suggestions and ignores invalid or peer-directed entries', () => {
    expect(
      parseMessageSuggestions([
        { label: ' 上传资料 ', action: 'upload', text: ' 加到知识库 ' },
        { label: '试跑任务', action: 'send' },
        { label: '试跑任务', action: 'send', text: 'duplicate' },
        { label: '无效prefill无text', action: 'prefill' },
      ]),
    ).toEqual([
      { label: '上传资料', action: 'upload', text: '加到知识库' },
      { label: '试跑任务', action: 'send', text: '试跑任务' },
    ]);

    expect(
      extractLatestSuggestions([
        {
          id: 'm1',
          role: 'assistant',
          complete: true,
          suggestions: [{ label: '继续', action: 'send', text: '继续' }],
          parts: [{ type: 'text', text: 'Done' }],
        },
        {
          id: 'q1',
          role: 'assistant',
          complete: true,
          parts: [{ type: 'question', questionId: 'q1', question: 'Pick?', options: ['A'], answered: false }],
        },
      ]),
    ).toEqual([]);
  });

  it('exposes snapshot.suggestions only when idle and handles send, prefill, upload, and dismiss in BotChat', async () => {
    const live = liveStream();
    const sent: unknown[] = [];
    const onAttach = vi.fn();
    const initialEvents: BotEvent[] = [
      {
        id: 'be_2',
        type: 'bot.message',
        message_id: 'm_1',
        content: [{ type: 'text', text: '配置已保存。' }],
        suggestions: [
          { label: '上传参考文档', action: 'upload', text: '把这份文档加入知识库' },
          { label: '补充偏好', action: 'prefill', text: '我的偏好是：' },
          { label: '直接试一下', action: 'send' },
        ],
      },
      {
        id: 'be_1',
        type: 'user.message',
        message_id: 'u_1',
        content: [{ type: 'text', text: '初始化' }],
      },
    ];

    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({ data: initialEvents }),
        listConversations: async () => ({ data: [{ id: 'c_1' }] }),
        sendMessage: async (_botId, _convId, msg) => {
          sent.push(msg);
          return { data: [] };
        },
      }),
    });

    const view = render(
      <BotProvider client={client} botId="bot-1">
        <BotChat conversationId="c_1" onAttach={onAttach} labels={botUIChinese} />
      </BotProvider>,
    );

    await view.findByText('配置已保存。');
    const group = view.getByRole('group', { name: '推荐下一步' });
    expect(within(group).getByText('上传参考文档')).toBeTruthy();

    // While session or subagent is running, suggestions hide automatically
    act(() => {
      live.emit({ type: 'bot.session_status', status: 'running' });
    });
    expect(view.queryByRole('group', { name: '推荐下一步' })).toBeNull();

    act(() => {
      live.emit({ type: 'bot.session_status', status: 'idle' });
      live.emit({ type: 'bot.subagent_status', status: 'running', active_count: 1 });
    });
    expect(view.queryByRole('group', { name: '推荐下一步' })).toBeNull();

    act(() => {
      live.emit({ type: 'bot.subagent_status', status: 'idle', active_count: 0 });
    });
    expect(view.getByRole('group', { name: '推荐下一步' })).toBeTruthy();

    // Click 'send' chip -> sends message immediately
    await act(async () => {
      fireEvent.click(view.getByText('直接试一下').closest('button')!);
    });
    expect(sent).toEqual([{ text: '直接试一下' }]);

    // Click 'upload' chip -> calls onAttach and prefills draft, hiding suggestions while draft is non-empty
    await act(async () => {
      fireEvent.click(view.getByText('上传参考文档').closest('button')!);
    });
    expect(onAttach).toHaveBeenCalledTimes(1);
    const textarea = view.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    expect(textarea.value).toBe('把这份文档加入知识库');
    expect(view.queryByRole('group', { name: '推荐下一步' })).toBeNull();

    // Clearing draft shows suggestions again; clicking dismiss hides for this turn
    fireEvent.change(textarea, { target: { value: '' } });
    const dismiss = view.getByRole('button', { name: '收起推荐' });
    fireEvent.click(dismiss);
    expect(view.queryByRole('group', { name: '推荐下一步' })).toBeNull();

    view.unmount();
    client.dispose();
  });

  it('renders leader suggestions in BotGroupChat and hides them when a group member is running', async () => {
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openGroupStream: async () => live.connection,
        listGroupEvents: async () => ({
          data: [
            {
              id: 'ge_2',
              type: 'bot.message',
              message_id: 'gm_1',
              group_id: 'grp_1',
              bot_id: 'leader',
              sender_bot_id: 'leader',
              content: [{ type: 'text', text: '分工说明已保存。' }],
              suggestions: [{ label: '调整交接顺序', action: 'prefill', text: '把交接顺序调整为：' }],
            },
          ],
        }),
      }),
    });

    const view = render(
      <BotProvider client={client}>
        <BotGroupChat groupId="grp_1" memberBotIds={['worker-a', 'worker-b']} labels={botUIChinese} />
      </BotProvider>,
    );

    await view.findByText('分工说明已保存。');
    expect(view.getByText('调整交接顺序')).toBeTruthy();

    // Member running suppresses group suggestions until group settles
    act(() => {
      live.emit({ type: 'bot.session_status', group_id: 'grp_1', bot_id: 'worker-a', status: 'running' });
    });
    expect(view.queryByText('调整交接顺序')).toBeNull();

    act(() => {
      live.emit({ type: 'bot.session_status', group_id: 'grp_1', bot_id: 'worker-a', status: 'idle' });
    });
    fireEvent.click(view.getByText('调整交接顺序').closest('button')!);
    expect((view.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe('把交接顺序调整为：');

    view.unmount();
    client.dispose();
  });

  it('renders live bot.message_preview chunks in BotChat and reconciles in-place with durable bot.message', async () => {
    const live = liveStream();
    const client = createBotClient({
      transport: stubTransport({
        openBotStream: async () => live.connection,
        listBotEvents: async () => ({
          data: [
            {
              id: 'be_1',
              type: 'user.message',
              message_id: 'u_1',
              content: [{ type: 'text', text: '总结报告' }],
            },
          ],
        }),
        listConversations: async () => ({ data: [{ id: 'c_preview', task_mode: true }] }),
      }),
    });

    const view = render(
      <BotProvider client={client} botId="bot-1">
        <BotChat conversationId="c_preview" labels={botUIChinese} />
      </BotProvider>,
    );

    await view.findByText('总结报告');

    act(() => {
      live.emit({ type: 'bot.session_status', status: 'running', conversation: { id: 'c_preview', task_mode: true } });
      live.emit({ type: 'bot.message_preview', preview_id: 'toolu_9', delta: '第一段：', status: 'streaming' });
    });
    expect(view.getByText('第一段：')).toBeTruthy();

    act(() => {
      live.emit({ type: 'bot.message_preview', preview_id: 'toolu_9', delta: '核心结论已生成。', status: 'streaming' });
    });
    expect(view.getByText('第一段：核心结论已生成。')).toBeTruthy();
    expect(view.queryByRole('group', { name: '推荐下一步' })).toBeNull();

    // Session transitions to idle slightly before durable bot.message arrives -> preview remains visible without flicker
    act(() => {
      live.emit({
        type: 'bot.session_status',
        status: 'idle',
        conversation: { id: 'c_preview', task_mode: true, lastReplyEventId: 'be_2' },
      });
    });
    expect(view.getByText('第一段：核心结论已生成。')).toBeTruthy();

    // Durable bot.message arrives -> replaces preview cleanly (single bubble, no duplicate) and reveals suggestions
    act(() => {
      live.emit(
        {
          type: 'bot.message',
          message_id: 'm_final',
          content: [{ type: 'text', text: '第一段：核心结论已生成。' }],
          suggestions: [{ label: '导出归档', action: 'send', text: '导出归档' }],
        },
        'be_2',
      );
    });
    expect(view.getAllByText('第一段：核心结论已生成。')).toHaveLength(1);
    expect(view.getByText('导出归档')).toBeTruthy();

    view.unmount();
    client.dispose();
  });
});

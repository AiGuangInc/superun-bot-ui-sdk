import { createBotClient, createMemoryBotCache } from '@superun/bot/core';
import type { BotEvent, BotEventListener, BotProfile, BotTransport } from '@superun/bot/core';

export const designGroupId = 'design-group';
export const designProfiles: readonly BotProfile[] = [
  { botId: 'design-bot', name: '产品助理' },
  { botId: 'research-bot', name: '调研助理', avatar: { url: '/avatars/research.svg' } },
  { botId: 'ops-bot', name: '排期助理', avatar: { url: '/avatars/calendar.svg' } },
];

function groupEvent(seq: number, botId: string, text: string, senderBotId?: string, toBotId?: string, replyTo?: string): BotEvent {
  return {
    id: `ge_${seq}`, type: senderBotId ? 'bot.message' : 'user.message',
    message_id: `msg_group_${seq}`, reply_to_message_id: replyTo, group_id: designGroupId,
    bot_id: botId, conversation_id: `design-${botId}`, sender_bot_id: senderBotId, to_bot_id: toBotId,
    content: [{ type: 'text', text }],
  };
}

/** Local design fixture only. No HTTP, credentials, upload, or server execution. */
export function createDesignClient(options?: { cache?: boolean }) {
  const history: BotEvent[] = [
    { id: 'be_1', message_id: 'msg_design_user_1', type: 'user.message', content: [{ type: 'text', text: '先帮我梳理一下目标用户和首期上线范围。' }] },
    { id: 'be_2', message_id: 'msg_design_reply_1', type: 'bot.message', content: [{ type: 'text', text: '建议首期聚焦内部业务团队与早期种子客户，优先跑通核心对话、文件引用与连接器授权闭环。\n\n1. **统一身份换签**：由宿主后端签发短期令牌，前端零密钥运行。\n2. **渐进定制界面**：先用标准 `BotChat` 上线，再按业务模块替换工具和附件渲染。' }] },
    { id: 'be_3', message_id: 'msg_design_user_2', type: 'user.message', content: [{ type: 'text', text: '遇到连接器需要外部授权时，对话里的状态怎么同步？' }] },
    { id: 'be_4', message_id: 'msg_design_reply_2', type: 'bot.message', content: [{ type: 'text', text: '连接器卡片由服务端事件驱动更新：\n\n- 待授权时展示主操作按钮「去授权」与状态检查入口。\n- 完成外部授权并收到服务端 `connected` 事件后，同一张卡片原地切换为已连接状态，无需刷新整段会话。' }] },
    { id: 'be_5', message_id: 'msg_design_user_3', type: 'user.message', content: [{ type: 'text', text: '长会话来回查阅历史消息比较费劲，能不能快速定位之前的提问？' }] },
    { id: 'be_6', message_id: 'msg_design_reply_3', type: 'bot.message', content: [{ type: 'text', text: '可以按需开启**消息缓存**与**锚点定位**：\n\n- 桌面端左侧提供刻度锚点轨，悬停预览提问摘要，点击即可跳转到对应位置。\n- 窄屏与触屏设备自动收起侧边轨，改为右上角紧凑目录入口与底部抽屉。\n- 缓存与锚点默认均关闭，可只开本地消息缓存而不显示锚点。' }] },
    { id: 'be_7', message_id: 'msg_design_user', type: 'user.message', content: [{ type: 'text', text: '帮我整理一下接入方式。我希望先快速接入，之后也能自己定制界面。' }, { type: 'document', title: '产品接入说明.md' }] },
    { id: 'sample-tool', type: 'agent.tool_use', name: '查阅接入说明', input: { 文档: '产品接入说明.md' } },
    { id: 'sample-result', type: 'agent.tool_result', tool_use_id: 'sample-tool', content: [{ type: 'text', text: '已整理组件入口、主题配置与宿主能力边界。' }] },
    { id: 'be_8', message_id: 'msg_design_reply', type: 'bot.message', content: [{ type: 'text', text: '## 一套组件，两种接入方式\n\n可以先用完整的聊天组件跑起来，再按产品需要逐步定制。**会话能力始终共用同一套 SDK。**\n\n- **直接使用**：`BotChat` 接上已有 Provider，获得完整聊天界面。\n- **自由组合**：消息、工具卡片和输入框都能单独使用。\n- **融入你的产品**：主题、文案和宿主操作通过配置接入。\n\n```tsx\n<BotProvider botId={botId} baseUrl={runtimeUrl}\n  identity={{ externalId: user.id }} getTemporaryToken={getTemporaryToken}>\n  <BotChat />\n</BotProvider>\n```\n\n附件上传、账号登录和 Bot 配置继续由你的产品负责。' }] },
  ];
  const sinks = new Set<BotEventListener>();
  const groupHistory = [
    groupEvent(1, 'design-bot', '下周要试运行，先确认哪些用户适合参与。', undefined, 'design-bot'),
    groupEvent(2, 'research-bot', '请整理一下最近反馈过接入问题的用户。', 'design-bot', 'research-bot', 'msg_group_1'),
    groupEvent(3, 'ops-bot', '帮我核对一下这批团队下周的访谈窗口。', 'research-bot', 'ops-bot', 'msg_group_2'),
    groupEvent(4, 'research-bot', '周二和周四上午都可以安排。', 'ops-bot', 'research-bot', 'msg_group_3'),
    groupEvent(5, 'design-bot', '建议第一批邀请有独立测试环境、能在一周内反馈的团队。', 'research-bot', 'design-bot', 'msg_group_2'),
    groupEvent(6, 'design-bot', '我会先邀请这批团队，并把反馈汇总在试运行记录里。', 'design-bot', undefined, 'msg_group_1'),
    groupEvent(7, 'research-bot', '访谈提纲需要重点覆盖哪些接入痛点？', undefined, 'research-bot'),
    groupEvent(8, 'research-bot', '我把鉴权换签、主题映射和群协作三条主线列进提纲了。', 'research-bot', undefined, 'msg_group_7'),
    groupEvent(9, 'design-bot', '验收报告预计什么时候同步出来？', undefined, 'design-bot'),
    groupEvent(10, 'design-bot', '周五下班前会输出首轮试运行结论与改进项清单。', 'design-bot', undefined, 'msg_group_9'),
  ];
  const groupSinks = new Set<BotEventListener>();
  const groupStatuses = new Map<string, string>(designProfiles.map(profile => [profile.botId, 'idle']));
  const groupTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  const emitGroup = (event: BotEvent) => {
    groupHistory.push(event);
    for (const sink of groupSinks) sink(event, event.id);
  };
  const emitGroupStatus = (botId: string, status: string) => {
    groupStatuses.set(botId, status);
    const event: BotEvent = {
      type: 'bot.session_status',
      group_id: designGroupId,
      bot_id: botId,
      conversation_id: `design-${botId}`,
      status,
    };
    for (const sink of groupSinks) sink(event);
  };
  const clearGroupTimers = (botId?: string) => {
    const keys = botId ? [botId] : [...groupTimers.keys()];
    for (const key of keys) {
      for (const id of groupTimers.get(key) ?? []) clearTimeout(id);
      groupTimers.delete(key);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 8;
  let running = false;
  const emit = (event: BotEvent) => {
    if (event.id) history.push(event);
    for (const sink of sinks) sink(event);
  };
  const statusEvent = (): BotEvent => ({ type: 'bot.session_status', status: running ? 'running' : 'idle' });
  const transport: BotTransport = {
    prepare: async () => ({}),
    listConversations: async () => ({ data: [{ id: 'design-conversation', status: running ? 'running' : 'idle' }] }),
    createConversation: async () => ({ id: 'design-conversation', status: 'idle' }),
    getConversation: async () => ({ id: 'design-conversation', status: running ? 'running' : 'idle' }),
    listEvents: async (_botId, _conversationId, options) => {
      const ordered = options?.order === 'desc' ? [...history].reverse() : [...history];
      const offset = options?.after ? ordered.findIndex(event => event.id === options.after) + 1 : Number(options?.page ?? 0);
      const end = offset + (options?.limit ?? ordered.length);
      return { data: ordered.slice(offset, end), next_page: end < ordered.length ? String(end) : null };
    },
    listBotEvents: async (_botId, _conversationId, options) => {
      const visible = history.filter(event => event.type === 'bot.message' || event.type === 'user.message');
      const ordered = options?.order === 'desc' ? visible.reverse() : visible;
      const offset = options?.after ? ordered.findIndex(event => event.id === options.after) + 1 : Number(options?.page ?? 0);
      const end = offset + (options?.limit ?? ordered.length);
      return { data: ordered.slice(offset, end), next_page: end < ordered.length ? String(end) : null };
    },
    async openBotStream() {
      const connection = await transport.openEventStream('design', 'design-conversation');
      return {
        consume(sink) {
          sink({ ...statusEvent(), conversation: { id: 'design-conversation' } });
          return connection.consume(sink);
        },
        close: connection.close,
      };
    },
    sendMessage: async (_bot, _id, message) => {
      const turn = ++seq;
      const previewId = `preview_${turn}`;
      const user: BotEvent = { id: `be_${turn}`, message_id: `msg_user_${turn}`, type: 'user.message', content: [{ type: 'text', text: message.text }, ...(message.attachments ?? []).map(() => ({ type: 'document', title: '本地示例附件' }))] };
      emit(user);
      running = true;
      emit(statusEvent());
      const answer = '这是 **实时流式打字机效果**（`bot.message_preview`）的本地交互样例回复。\n\n- 服务端在生成 `send_message` 工具参数时，会通过 SSE 逐帧增量推送文本分片，前端实时逐字渲染并展示打字光标。\n- 生成完成后，落库的 `bot.message` 会按 `preview_id` **原位无闪烁接管**同一条气泡，不会整段突然蹦出，也不会出现双气泡闪烁。\n- 你也可以切换到 **「真实私聊」**，在本地 `.env.local` 配置参数后连接真实 Bot 对话。';
      let position = 0;
      const tick = () => {
        if (!running) return;
        const step = position % 17 === 0 ? 4 : 2;
        const chunk = answer.slice(position, position + step);
        position += chunk.length;
        emit({ type: 'bot.message_preview', preview_id: previewId, delta: chunk, status: 'streaming' });
        if (position < answer.length) timer = setTimeout(tick, 38);
        else {
          const finalBeId = `be_${++seq}`;
          emit({
            id: finalBeId,
            message_id: `msg_answer_${turn}`,
            preview_id: previewId,
            type: 'bot.message',
            content: [{ type: 'text', text: answer }],
            suggestions: [
              { label: '再试一段长代码流式输出', action: 'send', text: '再试一段长代码流式输出' },
              { label: '切换到真实私聊体验', action: 'prefill', text: '请分三点介绍一下你的能力' },
            ],
          });
          running = false;
          emit({ ...statusEvent(), conversation: { id: 'design-conversation', lastReplyEventId: finalBeId } });
        }
      };
      timer = setTimeout(tick, 220);
      return { data: [user] };
    },
    interrupt: async (botId, conversationId, options) => {
      if (options?.groupId === designGroupId) {
        clearGroupTimers(botId);
        emitGroupStatus(botId, 'idle');
        for (const [memberId, status] of groupStatuses) {
          if (memberId !== botId && status === 'running' && !groupTimers.has(memberId)) emitGroupStatus(memberId, 'idle');
        }
        return { data: [{ id: `interrupt-${++seq}`, type: 'user.interrupt', bot_id: botId, conversation_id: conversationId, group_id: designGroupId }] };
      }
      clearTimeout(timer); running = false;
      const event: BotEvent = { id: `interrupt-${++seq}`, type: 'user.interrupt' };
      emit(event); emit({ id: `stopped-${seq}`, type: 'session.status_idle' });
      emit(statusEvent());
      return { data: [event] };
    },
    openEventStream: async () => {
      let listener: BotEventListener | undefined;
      let finish: (() => void) | undefined;
      return {
        consume: sink => new Promise<void>(resolve => { listener = sink; sinks.add(sink); finish = resolve; }),
        close: () => { if (listener) sinks.delete(listener); finish?.(); },
      };
    },
    listGroupEvents: async (_id, options) => {
      const desc = options?.order === 'desc';
      const cursor = Number((options?.page ?? options?.after)?.slice(3) ?? (desc ? Infinity : 0));
      const events = groupHistory.filter(event => {
        const position = Number(event.id?.slice(3));
        return desc ? position < cursor : position > cursor;
      });
      if (desc) events.reverse();
      const data = events.slice(0, options?.limit ?? events.length);
      return { data, next_page: events.length > data.length ? data.at(-1)?.id : null };
    },
    openGroupStream: async (_id, options) => {
      let listener: BotEventListener | undefined;
      let finish: (() => void) | undefined;
      return {
        consume: sink => new Promise<void>(resolve => {
          listener = sink;
          groupSinks.add(sink);
          finish = resolve;
          for (const [botId, status] of groupStatuses) {
            sink({ type: 'bot.session_status', group_id: designGroupId, bot_id: botId, conversation_id: `design-${botId}`, status });
          }
          const after = Number(options?.lastEventId?.slice(3) ?? 0);
          for (const event of groupHistory) if (Number(event.id?.slice(3)) > after) sink(event, event.id);
        }),
        close: () => { if (listener) groupSinks.delete(listener); finish?.(); },
      };
    },
    sendGroupMessage: async (_id, message) => {
      const botId = message.to_bot_id ?? 'design-bot';
      const peerId = botId === 'design-bot' ? 'research-bot' : 'design-bot';
      const event = groupEvent(groupHistory.length + 1, botId, message.text, undefined, botId, message.reply_to_message_id);
      clearGroupTimers(botId);
      emitGroup(event);
      emitGroupStatus(botId, 'running');
      const scheduled: ReturnType<typeof setTimeout>[] = [];
      let delegatedId = event.message_id;
      scheduled.push(setTimeout(() => {
        const delegated = groupEvent(groupHistory.length + 1, peerId, '请协助补充相关背景结论。', botId, peerId, event.message_id);
        delegatedId = delegated.message_id;
        emitGroup(delegated);
        emitGroupStatus(peerId, 'running');
      }, 450));
      scheduled.push(setTimeout(() => {
        emitGroup(groupEvent(groupHistory.length + 1, botId, '已同步整理好的补充要点。', peerId, botId, delegatedId));
        emitGroupStatus(peerId, 'idle');
      }, 950));
      const finalText = '收到，我已经结合团队协作结果跟进这个话题，并将关键行动项同步到了试运行排期表中。';
      const groupPreviewId = `grp_preview_${Date.now()}`;
      let pos = 0;
      const streamFinal = () => {
        const chunk = finalText.slice(pos, pos + 2);
        pos += chunk.length;
        for (const sink of groupSinks) {
          sink({
            type: 'bot.message_preview',
            preview_id: groupPreviewId,
            delta: chunk,
            status: 'streaming',
            group_id: designGroupId,
            bot_id: botId,
            conversation_id: `design-${botId}`,
            sender_bot_id: botId,
            reply_to_message_id: event.message_id,
          });
        }
        if (pos < finalText.length) {
          scheduled.push(setTimeout(streamFinal, 38));
        } else {
          const doneEv = { ...groupEvent(groupHistory.length + 1, botId, finalText, botId, undefined, event.message_id), preview_id: groupPreviewId };
          emitGroup(doneEv);
          emitGroupStatus(botId, 'idle');
          groupTimers.delete(botId);
        }
      };
      scheduled.push(setTimeout(streamFinal, 1250));
      groupTimers.set(botId, scheduled);
      return { data: [{ ...event, id: 'be_1' }], message_id: event.message_id!, conversation_id: event.conversation_id!, delivery_status: 'accepted' };
    },
  };
  const cache = options?.cache ? createMemoryBotCache() : undefined;
  return {
    client: createBotClient({ transport, ...(cache ? { cache } : {}) }),
    cleanup: () => { clearTimeout(timer); clearGroupTimers(); cache?.close?.(); },
  };
}

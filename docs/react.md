# React Hooks 与会话管理

[返回首页](../README.md) · [选择会话](#选择会话) · [自定义界面](#自定义界面) · [群聊与话题回复](#群聊与话题回复) · [客户端生命周期](#管理客户端生命周期)

在 [`BotProvider`](../README.md#私聊) 内使用 `@superun/bot/react` 的 Hooks。完整聊天组件和自定义界面可以共用同一个客户端。只使用 Hooks 时无需导入 UI 样式。

| 需要的数据或操作 | Hook |
| --- | --- |
| 私聊消息、发送、停止、历史分页 | `useBotConversation()`，也可用同一函数的别名 `useBotEvents()` |
| 列出会话、新建会话 | `useBotConversations()` |
| 原生执行事件，包括工具调用和子 Agent | `useConversationEvents({ onEvent })` |
| 群消息、话题和各成员的运行状态 | `useBotGroup(groupId)` |

## 选择会话

`BotChat` 和 `useBotConversation` 使用相同的会话选择规则。

| 目的 | 组件 | Hook |
| --- | --- | --- |
| 打开默认会话 | `<BotChat />` | `useBotConversation()` |
| 打开指定会话 | `<BotChat conversationId={id} />` | `useBotConversation({ conversationId: id })` |
| 等用户选择后再连接 | `<BotChat conversationId={null} />` | `useBotConversation({ conversationId: null })` |

SDK 优先选择服务端标记为 `is_default: true` 的会话。对于没有默认标记的旧数据，按服务端顺序选取首个可用的普通会话。找不到合适的会话时，SDK 会创建默认会话。同一客户端内，同一个 Bot 的多个组件会共用这次选择。

多会话页面可用 `useBotConversations()` 读取 `data`、`loading`、`error` 和 `nextPage`。调用 `reload()` 刷新列表，`loadMore()` 加载下一页。用户点击新建时调用 `createConversation()`，成功后把返回的 `id` 传给 `BotChat`。可参考[示例中的 LiveConversation](../examples/react/src/main.tsx)。

### 从模板选择 Bot

只知道模板 ID 时，用 `templateId` 和 `listBots` 替换 `BotProvider` 上的 `botId`。以下示例沿用[首页](../README.md#私聊)的身份和取令牌函数。

```tsx
<BotProvider
  key={userId}
  templateId={templateId}
  listBots={listBots}
  baseUrl={runtimeUrl}
  identity={{ externalId: userId }}
  getTemporaryToken={getTemporaryToken}
>
  <div style={{ height: '100dvh' }}>
    <BotChat labels={botUIChinese} />
  </div>
</BotProvider>
```

由你的应用实现 `listBots`，按当前登录用户查询可访问的 Bot。回调接收 `{ templateId, pageNumber: 1, pageSize: 1, withSimpleConfig: true }`，返回包含 `items` 的 Promise。Provider 使用第一条记录的 ID、名称和头像，并打开该 Bot 的默认会话。列表为空时显示暂无 Bot 的提示。

## 自定义界面

保留首页的 `BotProvider`，把 `BotChat` 换成自己的组件。下面的只读消息列表由应用控制布局，交给 `BotMessageContent` 渲染每条消息的内容。

```tsx
import { useBotConversation } from '@superun/bot/react';
import { BotMessageContent, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

export function MessageHistory() {
  const chat = useBotConversation();

  return (
    <section className="bot-ui" data-bot-theme="light">
      {chat.hasOlderHistory && (
        <button type="button" disabled={chat.loadingOlderHistory}
          onClick={() => void chat.loadOlderHistory()}>
          加载更早消息
        </button>
      )}
      {chat.messages.map(message => (
        <article key={message.renderKey ?? message.id} data-role={message.role}>
          <BotMessageContent message={message} labels={botUIChinese} />
        </article>
      ))}
    </section>
  );
}
```

- **流式打字机与零闪烁收口**　列表项请使用 `key={message.renderKey ?? message.id}`。流式生成期间临时预览消息的 `id` 为 `preview:<preview_id>`（`complete: false`），正式 `bot.message` 到达后 `id` 变为 `msg_…`（`complete: true`），但 `renderKey` 保持不变，React 会原地复用同一 DOM 节点而不触发整行卸载重挂载。在 `.bot-ui` 作用域内挂载 `BotMessageContent` 即可自动获得 60fps 自适应打字机追帧与流式闪烁光标（详见 [UI 流式回复与打字机效果](ui.md#流式回复与打字机效果)）。
- **发送和停止**　用 `sendMessage(text)` 提交消息，成功后再清空草稿。用户主动停止时调用 `interrupt()`。如果操作结果未知，保留草稿并[核对服务端记录](core.md#错误与重试)。
- **连接与执行**　`connection` 描述连接，`history` 描述历史加载，`sessionStatus` 和 `stopReason` 描述服务端执行。字段含义见[状态与事件](core.md#状态与事件)。
- **聊天与原生事件**　`useBotConversation()` 提供用户消息、主 Agent 投递的消息、提问和连接器卡片。需要工具或子 Agent 的原始事件时，使用 `useConversationEvents({ conversationId, onEvent })` 订阅对应会话。

输入框、复制、上传、卡片交互和主题定制见 [UI 规范](ui.md#宿主能力)。消息缓存和跨页定位默认关闭，可按需[开启缓存和锚点](ui.md#消息缓存与锚点定位)。

## 群聊与话题回复

先为当前用户[授予群访问权限](auth.md#管理访问权限)。群聊由 `groupId` 选择目标，Provider 可以省略 `botId`。下面的例子使用[应用已有的客户端](core.md#创建客户端)，也可以沿用首页的临时令牌方式。

```tsx
import type { BotClient, BotProfile } from '@superun/bot/core';
import { BotProvider } from '@superun/bot/react';
import { BotGroupChat, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

type GroupProps = { client: BotClient; groupId: string; members: BotProfile[] };

export function GroupChat({ client, groupId, members }: GroupProps) {
  return (
    <BotProvider client={client} botProfiles={members}>
      <div style={{ height: '100dvh' }}>
        <BotGroupChat
          groupId={groupId}
          title="项目讨论"
          memberBotIds={members.map(member => member.botId)}
          labels={botUIChinese}
        />
      </div>
    </BotProvider>
  );
}
```

- **成员与头像**　应用提供成员名单，每项形如 `{ botId, name: '调研助理', avatar: { url: '/avatars/research.png' } }`。也可使用 `config.avatar`。图片缺失或加载失败时显示默认气泡。私聊和群聊可共用 `botProfiles`。
- **收件人与回复**　传入 `memberBotIds` 后可以选择收件 Bot，省略时由 Gateway 路由到群 Leader。点击「回复」引用一条消息，后续回复归入对应话题。历史尚未加载到根消息时，已有回复仍可阅读。
- **聚焦一名成员**　换成 `<BotGroupMemberChat groupId={groupId} botId={memberBotId} />` 可按私聊布局展示与该成员的对话。该成员与其他 Bot 的收发显示为提示，其他成员彼此的消息会隐藏。此视图仍使用群聊权限和历史。

自定义群聊界面时，`useBotGroup(groupId)` 提供 `messages`、`threads`、`botStatuses`、历史分页和连接状态。使用 `sendMessage` [指定收件人或回复目标](core.md#发送群消息)，用户要停止某个成员时调用 `interrupt(botId)`。

## 管理客户端生命周期

| 创建方式 | 谁负责释放 |
| --- | --- |
| `BotProvider` 接收 `baseUrl`、`identity` 和 `getTemporaryToken` | Provider 在身份切换或卸载时释放客户端。使用登录账号 ID 作为 React 的 `key`，以区分可能共用同一 `externalId` 的账号 |
| `<BotProvider client={client} botId={botId}>` | 由应用在账号变化或使用结束时调用 `client.dispose()`。服务端渲染时按请求或用户创建客户端 |

同一客户端、同一会话、同一事件流的 Hooks 共用连接和快照。最后一个订阅者卸载时断开连接，服务端执行继续。切换页面或卸载组件时无需调用 `interrupt()`。

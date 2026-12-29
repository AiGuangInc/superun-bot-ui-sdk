# TypeScript Core

[返回首页](../README.md) · [私聊](#订阅私聊) · [群聊](#发送群消息) · [附件](#上传附件) · [状态与事件](#状态与事件) · [错误与重试](#错误与重试) · [云桌面](#打开云桌面)

用 `npm install @superun/bot` 安装 SDK。`@superun/bot` 和 `@superun/bot/core` 导出相同的 API，提供 ESM 和 TypeScript 声明，支持 Node.js 18+，无需 React。会话和持久事件由 Bot 服务保存，模型和工具也在服务端执行。

## 创建客户端

浏览器已有同源后端代理时，将 `baseUrl` 指向代理路径。代理负责验证登录态、转发会话请求和 SSE 事件流。需要直连 Gateway 时，参见[浏览器临时令牌](auth.md#在浏览器中使用)或[服务端鉴权](auth.md#服务端直接访问-gateway)。

```ts
import { createBotClient, createBotHttpTransport } from '@superun/bot/core';

const transport = createBotHttpTransport({ baseUrl: '/api/bot' });
const client = createBotClient({ transport });
```

`transport` 负责 HTTP 路由和鉴权。应用可以传入自定义 `fetch`，它需要返回原生 `Response`，支持流式读取和 `AbortSignal`。在 Node.js 中使用完整 URL。

切换账号、Owner、`externalId` 或 `applicationId` 时，调用 `client.dispose()` 释放旧客户端并重新创建。SDK 不读取应用的全局登录状态。

## 订阅私聊

已知 `botId` 时，调用 `resolveDefaultConversation` 查找[默认会话](react.md#选择会话)，找不到可用会话时会自动创建。如果用户已经选择了一段历史，直接使用该会话的 ID。

```ts
const conversationId = await client.resolveDefaultConversation(botId);
const chat = client.botConversation(botId, conversationId);

const unsubscribe = chat.subscribe(() => render(chat.getSnapshot()));
const disconnect = chat.connect();
render(chat.getSnapshot());

function closeView() {
  unsubscribe();
  disconnect();
}
```

这里的 `render` 由应用提供。订阅期间使用以下方法响应用户操作。

| 用户操作 | 调用方式 |
| --- | --- |
| 发送消息 | `await chat.sendMessage('你好')` |
| 加载更早的历史 | `await chat.loadOlderHistory()` |
| 明确要求停止执行 | `await chat.interrupt()` |
| 离开聊天页面 | 调用示例中的 `closeView()`，仅释放监听和连接，服务端继续执行 |

若要自行管理会话，先取得 `const bot = client.bot(botId)`。用 `bot.listConversations({ page })` 分页查询，`bot.getConversation(id)` 读取详情，`bot.createConversation()` 新建会话。还可调用 `bot.prepare()` 和 `bot.listEvents(id, { page })`。

## 发送群消息

`client.group(groupId)` 与私聊一样支持 `subscribe()`、`connect()` 和 `getSnapshot()`。发送时用 `reply_to_message_id` 引用要回复的消息，用 `to_bot_id` 指定收件 Bot。两个字段都可省略，未指定收件人时由群 Leader 接收。

```ts
const group = client.group(groupId);
const receipt = await group.sendMessage(
  { text: '请继续处理', reply_to_message_id: parentMessageId, to_bot_id: memberBotId },
  { idempotencyKey: requestId },
);
```

回执保留 `message_id`、`conversation_id` 和 `delivery_status`。界面通过群历史和实时事件展示正式消息。SDK 不会自动重发。若应用决定重试同一群请求，可显式复用该请求的幂等键。

- **按话题展示**　从 `@superun/bot/core` 导入 `projectBotThreads`，传入 `group.getSnapshot().messages`。Thread 以根消息 ID 标识。根消息未加载时仍显示已有回复，补齐历史后自动归位。
- **按成员展示**　调用 `projectBotGroupMember(messages, memberBotId)` 查看该成员与用户的消息及其与其他 Bot 的收发提示。
- **停止一名成员**　`botStatuses` 按成员保存运行状态。用户明确要求停止时，调用 `group.interrupt(memberBotId)`。SDK 使用当前群内该成员的会话向 `/stop` 发送带 `group_id` 的请求。

自定义 transport 需提供 `listGroupEvents`、`openGroupStream` 和 `sendGroupMessage` 支持群聊。

## 上传附件

上传成功后用服务端返回的文件 ID 发送消息。已有文件可直接引用 `{ file_id }`，URL 和 base64 附件取决于目标环境的支持情况。

```ts
const uploaded = await transport.uploadFile(botId, conversationId, { file });
await chat.sendMessage({
  text: '请总结这份文件',
  attachments: [{ file_id: uploaded.id }],
});
```

| 使用场景 | 方法 |
| --- | --- |
| 上传到已有会话，包括通过后端代理上传 | `transport.uploadFile(botId, conversationId, { file })` |
| 上传到群内某个 Bot 的会话 | `transport.uploadFile(botId, conversationId, { file }, { groupId })` |
| 将文件保存到当前 Identity | `transport.uploadAssetFile(botId, { file })` |
| 单 Bot 会话直传 OSS | `transport.uploadFileDirect(botId, conversationId, { file }, { signal })` |

直传时 SDK 向 Gateway 申请签名，将分片和合并请求发到 OSS，再登记文件并返回 `BotFile`。浏览器来源需要在 OSS 的 CORS 规则中获准上传并读取 `ETag`。

## 状态与事件

先看 `connection` 和 `history` 判断数据是否就绪，再看 `sessionStatus` 判断 Bot 是否仍在执行。连接断开后，服务端仍可能继续运行。

| 快照字段 | 含义 |
| --- | --- |
| `connection` | 客户端连接状态，可为 `idle`、`connecting`、`connected`、`reconnecting`、`failed` |
| `history` | 首屏加载或断线补收状态，可为 `idle`、`loading`、`ready`、`failed` |
| `messages` | 按时间正序排列的消息。原生事件视图还可包含工具和子 Agent 消息 |
| `sessionStatus`、`stopReason` | 会话执行状态与原生 `stop_reason`，保留 `requires_action` 等含义 |
| `botStatuses` | 群内各 Bot 的运行状态 |
| `sending` | 有消息提交或停止请求正在等待响应。提交结束后，Bot 可能仍在执行 |
| `hasOlderHistory`、`loadingOlderHistory`、`olderHistoryError` | 更早历史的可用性、加载状态和错误 |
| `hasNewerHistory`、`loadingNewerHistory` | 跳到较早的消息后，后续历史的可用性和加载状态 |
| `anchors` | 开启消息缓存后已索引的用户消息锚点 |
| `error` | `BotSdkError`，保留 `operation`、`status`、`code`、`requestId`、`retryable` 和 `outcome` |

### 选择事件流

| 需要的事件 | Core 入口 | 历史与实时接口 |
| --- | --- | --- |
| 私聊消息、提问、连接器卡片 | `client.botConversation(botId, conversationId)` | `/bot-events`、`/bot-stream` |
| 工具调用、子 Agent 等原生执行事件 | `client.conversation(botId, conversationId)` | `/events`、`/events/stream` |
| 群消息和成员状态 | `client.group(groupId)` | `/group-events`、`/group-stream` |

上述接口使用 GET。可通过 `onEvent(listener)` 观察所选流中的原始事件，调用它返回的函数取消监听。原生流会透传未知事件，SDK 不额外永久保存一份完整事件列表。

- **私聊流式预览（`/bot-stream`）**　服务端默认推送 `bot.message_preview` 增量帧（携带 `preview_id`、`delta` 与 `status: 'streaming' | 'aborted'`）。SDK 按 `preview_id` 累积生成 `complete: false` 的流式消息，并写入稳定的 `message.renderKey`（`preview:<preview_id>`）；当携带相同 `preview_id` 的持久 `bot.message` 到达时原地替换为正式消息（`complete: true`）并保留同一 `renderKey`，供 UI 层零闪烁衔接；收到 `status: 'aborted'`、`user.interrupt` 或断线重连时自动丢弃未落库的临时预览。`bot.message_preview` 无持久事件 ID，不会推进 `be_…` / `ge_…` 游标，也不会写入本地持久化缓存。
- **原生执行流（`/events/stream`）**　实时的 `event_start` 和 `event_delta` 按消息 ID 组成临时文本。持久消息到达后替换临时文本，晚到的增量不会重复追加。工具结果按原生调用 ID 关联并保留线程归属。收到 `user.interrupt` 时，未完成的消息收尾，待完成的工具标为 `interrupted`。晚到的正式工具结果仍会更新展示状态。

### 历史分页和断线恢复

- **私聊**　首次打开时先建立实时流，再读取最近 30 条事件（`order=desc&limit=30`），随后处理缓冲的实时事件。
- **群聊**　首次打开时先读最近一页，再从最新的 `ge_…` 游标订阅。空群从 `ge_0` 开始。带 `bot_id` 的 `bot.session_status` 会更新成员状态，不推进持久事件游标。
- **分页与补收**　`loadOlderHistory()` 用 `next_page` 加载上一页。断线恢复时先按 `order=asc&after=<eventId>` 从最近确认的持久事件开始补收，后续用同样的排序和 `page` 翻页。SDK 按事件 ID 去重。

消息缓存默认关闭。浏览器可从 Core 导入 `createIndexedDbBotCache`，用 `createBotClient({ transport, cache: createIndexedDbBotCache({ namespace }) })` 开启缓存。请按环境、应用和用户隔离命名空间。再次打开时会增量补收，空闲时限速预取更早历史。React 用法见[消息缓存与锚点定位](ui.md#消息缓存与锚点定位)。

## 错误与重试

| 情况 | 如何处理 |
| --- | --- |
| 网络中断或可重试的历史读取、订阅错误 | SDK 在恢复连接时采用带随机抖动的指数退避 |
| 权限、参数或协议错误导致连接进入 `failed` | 检查 `error.code`、`status` 和 `requestId`，修正原因后调用 `retryConnection()`。SDK 也会识别 HTTP 200 流内的错误事件 |
| 写请求的响应丢失，或无法解析提交结果 | `error.outcome === 'unknown'` 表示结果尚未确认。保留草稿，先核对服务端历史或实时事件 |

**写请求不会自动重发。** 不要将结果未知显示为发送失败，也不要假设重复发送私聊消息会自动去重。

## 打开云桌面

通过 Gateway 的 `/bot-runtime` 或代理同名接口，在当前会话调用 `openDesktop()`。群内会话使用 `client.botConversation(botId, conversationId, groupId)` 保留群权限范围。React 的 `useBotConversation()` 在会话就绪后也提供 `openDesktop`。

```ts
const desktop = await chat.openDesktop();
desktopFrame.src = desktop.url;

async function takeControl() {
  const control = await desktop.requestControl();
  desktopFrame.src = control.url;
  return async function releaseControl() {
    await control.release();
    desktopFrame.src = desktop.url;
  };
}
```

`desktopFrame` 是应用提供的 iframe。用户主动申请时调用 `takeControl()`，加载后在桌面内点「接管」。用户可在桌面内归还，也可由应用调用返回的 `releaseControl`。自行渲染 noVNC 时，观看使用 `desktop.webSocketUrl`，接管时用一次性的 `control.webSocketUrl` 建立新连接。

用 `desktop.watchState(renderOwner, { signal })` 订阅整台桌面的控制状态。页面卸载时通过对应的 `AbortController` 取消订阅。状态包括 `bot`、`pending`、`human` 和 `returning`。其中 `human` 可能代表其他窗口，当前窗口应以自己的 RFB 连接成功为准。

沙箱等待正在执行的 Bot 操作结束后再接收人工输入。控制连接断开后，沙箱依据最后一次心跳自动归还，默认期限为 60 秒。观看和接管链接含临时凭证，只保存在内存中，避免写入日志。观看令牌过期后重新调用 `openDesktop()`，接管被占用或过期时由用户重新申请。

## 其他管理能力

指向 Gateway 的 HTTP transport 还提供资产、记忆库、连接器授权、Vault 选择和云电脑管理方法。云电脑沿用项目权限，由可信服务端在 `headers` 中提供 `X-Desktop-Project-Key`。具体方法和参数见 [HTTP transport 源码](../src/core/http.ts)。

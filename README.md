# Superun Bot SDK

`@superun/bot` 是 Superun Bot API 的 TypeScript 客户端。它提供框架无关的会话和事件 API、React hooks，以及支持私聊、群聊和 Thread 的聊天组件。会话和消息由 Bot 服务保存。

## 先运行示例

本地示例自带模拟对话，不需要账号、Bot 或密钥。使用 Node.js 22.14+ 和 pnpm 11.0.8，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev:example
```

打开终端显示的本地地址，可切换私聊、群聊和浅深主题。要检查源码、运行测试并构建 React 18 示例，执行 `pnpm check`。

## 在项目中安装

安装最新正式版，或使用 `npm install @superun/bot@1.0.0` 固定到首个正式版本。

```sh
npm install @superun/bot
```

| 导入路径 | 用途 |
| --- | --- |
| `@superun/bot` 或 `@superun/bot/core` | HTTP transport、会话、消息和事件流 |
| `@superun/bot/react` | Provider 和 hooks |
| `@superun/bot/ui` | 完整聊天界面或独立组件 |
| `@superun/bot/ui/styles.css` | 聊天组件的主题与布局 |

发布包提供 ESM 和 TypeScript 声明，支持 Node.js 18+。使用 hooks 或 UI 时，宿主需安装 React 18.2 或 19。Core 不导入 React。[React 示例](https://github.com/AiGuangInc/superun-bot-ui-sdk/tree/main/examples/react) 使用 React 18.2、TypeScript 5、Vite 5 和 Tailwind 3.4。

## Core

```ts
import { createBotClient, createBotHttpTransport } from '@superun/bot/core';

const client = createBotClient({
  transport: createBotHttpTransport({
    baseUrl: '/api/bot',
    fetch: authenticatedFetch, // 宿主的 fetch 实现，返回原生 Response，支持流和 AbortSignal。
  }),
});

const bot = client.bot(botId);
const existing = await bot.listConversations();
// 创建是明确的操作；选择已有会话或新建的策略由产品决定。
const record = existing.data[0] ?? await bot.createConversation();
const conversation = bot.conversation(record.id);

const unsubscribe = conversation.subscribe(() => {
  render(conversation.getSnapshot());
});
const disconnect = conversation.connect();
await conversation.sendMessage('你好');

// 用户明确停止运行时：await conversation.interrupt();
// 页面关闭只释放连接，不停止服务端运行：
disconnect();
unsubscribe();
// 账号变化或应用所有者退出：
client.dispose();
```

服务端直接使用 Gateway 时，`baseUrl` 为 `<gateway>/bot-runtime`，通过 `headers` 注入运行 key。`headers` 可以是返回 `HeadersInit` 的同步或异步函数。浏览器通常使用宿主已认证的 BFF，用户级运行 key 保留在后端。账号变化时释放旧 client 并创建新 client；SDK 不读取应用的全局登录态。

会话方法包括 `prepare`、`listConversations`、`createConversation`、`getConversation` 和 `listEvents`。`conversation.sendMessage` 接受字符串或 `{ text, attachments }`。引用已上传的附件时传 `{ file_id }`。URL 和 base64 依赖目标环境支持。宿主可调用 `uploadFile` 将附件挂到现有会话，或调用 `uploadAssetFile` 上传到当前 Identity，之后凭文件 ID 引用。

直连 Gateway 的单 Bot 会话可以调用 `transport.uploadFileDirect(botId, conversationId, { file }, { signal })`。SDK 向 Gateway 申请签名，将分片和合并请求直接发到 OSS，再登记文件并返回 `BotFile`。浏览器来源需要在 OSS CORS 中允许上传请求，并能读取 `ETag`。收到文件 ID 后按原方式发送 `{ file_id: file.id }`。群聊和已有 BFF 接入使用 `uploadFile`。

在可信服务端用 owner key 选择身份。只有在同一 owner 下需要区分应用空间时，才传 `applicationId`。

```ts
const serverTransport = createBotHttpTransport({
  baseUrl: gatewayUrl + '/bot-runtime',
  headers: () => ({ Authorization: `Bearer ${ownerKey}` }),
  identity: { externalId: 'user_123', applicationId: 'app_a' },
});
```

前端直连时，宿主后端先校验当前登录用户，再用服务端保存的 owner key 换取绑定 Identity 的临时 token。浏览器只把临时 token 保存在内存里，通过 `Authorization: Bearer` 调用 Gateway。单独传 `externalId` 无法鉴权。

```ts
import { createBotIdentityTransport } from '@superun/bot/core';
import type { BotTemporaryToken } from '@superun/bot/core';

// 这个请求发给宿主自己的后端，由后端根据登录态选择 Identity。
async function getTemporaryToken(): Promise<BotTemporaryToken> {
  const res = await fetch('/api/bot/temporary-token', { method: 'POST', credentials: 'same-origin' });
  if (!res.ok) throw new Error('无法取得 Bot 临时令牌');
  return res.json();
}

const browserTransport = createBotIdentityTransport({
  baseUrl: gatewayUrl + '/bot-runtime',
  identity: { externalId: user.id },
  getTemporaryToken,
});
```

首次发请求时换取 token，快到期时由下一次会话请求或 SSE 重连触发续签，并发请求共用一次换取。直接使用已签发的 token 时，也可以通过 `createBotHttpTransport` 的 `headers` 传入。浏览器跨域直连需要 Gateway 允许实际宿主来源。手动管理 client 时，切换 owner、`externalId` 或 `applicationId` 需要释放旧 client 并重新创建。

### 宿主后端换 token

在宿主后端实现 `POST /api/bot/temporary-token`，用已验证的登录账号和应用空间调用 `resolveIdentity`，再调用 `issueIdentityKey`。返回 `{ key, expiresAt }`，其中 `expiresAt` 是 Unix 毫秒时间戳，响应加 `Cache-Control: no-store`。如果前端提交了 `externalId` 或 `applicationId`，后端先核对调用者有权使用该身份。

宿主后端调用 `issueIdentityKey(identityId, { botIds, groupIds })` 时，可以顺带给该 Identity 追加授权。重复添加幂等，省略或传空数组保留现有授权。私聊按 Bot 授权，群聊按群授权；群内成员的私聊需要单独授权。名单属于 Identity，已签发的有效 key 在后续请求中也使用最新授权。

查询名单用 `getIdentityAccess(identityId)`；完整替换用 `replaceIdentityAccess(identityId, { botIds, groupIds })`，两个数组必传，同时传空数组可清空。两个管理方法对应 `GET /identities/{id}/access` 和 `PUT /identities/{id}/access`，只在持有 Owner 凭据的后端调用。带组织限制的 Owner 凭据只管理本组织范围。普通 Identity 初始没有 Bot 或群的访问权限。

```ts
// 服务端路由内部。serverTransport 使用服务端保存的 owner key。
const user = await requireHostUser(request);
const identity = await serverTransport.resolveIdentity({ externalId: String(user.id) });
const { key, expiresAt } = await serverTransport.issueIdentityKey(identity.identityId, {
  botIds: [configuredBotId], // 宿主后端已确认该用户可使用这个 Bot
});
return Response.json({ key, expiresAt }, { headers: { 'Cache-Control': 'no-store' } });
```

[React 示例](https://github.com/AiGuangInc/superun-bot-ui-sdk/tree/main/examples/react) 的 `/bot-token` 由本地 Vite 开发服务器实现，使用服务端环境变量 `BOT_OWNER_KEY` 和固定的演示身份。配置 `BOT_BROWSER_RUNTIME_URL` 后会话请求由浏览器直连；留空时，本地代理转发携带临时 token 的会话请求。

管理方法由指向 Gateway `/bot-runtime` 的 Core transport 提供。资产、附件、记忆库、连接器授权与 Vault 选择、云电脑均有对应的 Core 方法。云电脑沿用原生项目权限，由可信服务端在 `headers` 中提供 `X-Desktop-Project-Key`。React Provider、Hook 和组件用于会话及消息流。

### 打开当前对话的云桌面

使用指向 Gateway `/bot-runtime` 的 transport，或由宿主代理同名会话接口。`openDesktop()` 返回 Bot 当前对话使用的桌面。群内会话用 `client.botConversation(botId, conversationId, groupId)` 保留群权限范围。React 的 `useBotConversation()` 在会话就绪后也提供 `openDesktop`。

```ts
const desktop = await client.botConversation(botId, conversationId).openDesktop();
desktopFrame.src = desktop.url; // 在宿主自己的 iframe 中观看

// 在用户点击接管时申请。加载该页面后，用户在桌面内点“接管”。
const control = await desktop.requestControl();
desktopFrame.src = control.url;

// 用户可以在桌面内归还，也可以从宿主按钮归还本次接管。
await control.release();
desktopFrame.src = desktop.url;
```

宿主自己渲染 noVNC 时，将只读 RFB 连接指向 `desktop.webSocketUrl`。用户点击接管后，使用一次性的 `control.webSocketUrl` 建立新连接。沙箱等正在执行的 Bot 操作结束，再接收人工输入。关闭控制连接后，沙箱依据最后一次心跳自动归还，默认期限为 60 秒。

```ts
const stop = new AbortController();
const watching = desktop.watchState(renderOwner, { signal: stop.signal });
// 收到的状态属于整台桌面：bot、pending、human、returning。
// 宿主卸载时结束订阅，控制连接另有自己的生命周期。
stop.abort();
await watching;
```

观看和接管链接包含临时凭证，保存在内存并避免记录到日志。观看令牌到期后重新调用 `openDesktop()`。接管被占用或凭证过期后，可由用户重新申请。状态订阅的 `human` 可能代表其他窗口，自己的 RFB 连接成功才表示本窗口接管成功。

## React

```tsx
import { BotProvider, useBotConversation } from '@superun/bot/react';

function Screen() {
  return <BotProvider key={loginAccountId} botId={botId}
    baseUrl={gatewayUrl + '/bot-runtime'}
    identity={{ externalId: user.id }}
    getTemporaryToken={getTemporaryToken}>
    <Chat />
  </BotProvider>;
}

function Chat() {
  const {
    messages, connection, history, sessionStatus, stopReason,
    sending, error, sendMessage, interrupt, retryConnection,
    hasOlderHistory, loadingOlderHistory, loadOlderHistory,
  } = useBotConversation();
  return <YourChatView messages={messages} onSend={sendMessage}
    onLoadOlder={hasOlderHistory ? loadOlderHistory : undefined} loadingOlder={loadingOlderHistory} />;
}
```

`useBotConversation()` 默认续接当前 Identity 在这个 Bot 下最近的会话，历史为空时创建一段会话。同一个 client 内共用该选择。需要打开指定会话时传 `useBotConversation({ conversationId })`，传 `null` 时返回空闲状态。`useBotConversations()` 负责列出会话，并提供 `reload()`、`loadMore()` 和 `createConversation()`。

聊天组件使用 `useBotEvents()` 读取用户消息、主 Agent 投递的消息、提问和连接器卡片。使用 `useConversationEvents({ onEvent })` 订阅原生工具或子 Agent 事件。同一会话的同类 Hook 共用一个连接。

只知道模板时，可以用 `templateId` 进入聊天。宿主提供的 `listBots` 回调按当前登录用户查询可用的 Bot，接收 `{ templateId, pageNumber: 1, pageSize: 1, withSimpleConfig: true }` 并返回 `{ items }`。Provider 使用第一条 Bot 的 ID、名称和头像，再续接当前 Identity 的最近会话。列表为空时显示该模板暂无 Bot。

```tsx
<BotProvider templateId={templateId} listBots={listBots}
  baseUrl={gatewayUrl + '/bot-runtime'} identity={{ externalId: user.id }}
  getTemporaryToken={getTemporaryToken}>
  <BotChat />
</BotProvider>
```

`client` 是 `createBotClient()` 返回的 SDK 实例，封装 transport、会话命令、历史和实时连接。同一个 client 内，同一个 Bot 和会话的 hooks 共用连接和快照。最后一个订阅者释放连接租约时断开订阅。使用 Identity 初始化时，Provider 在切换 Identity 或卸载时释放其 client。切换登录账号时，用登录账号 ID 作为 React 的 `key`，即使两个账号的 `externalId` 相同也会重建。保持 `getTemporaryToken` 引用稳定。已有 BFF 或自定义 transport 仍可使用 `<BotProvider client={client} botId={botId}>`，由宿主负责释放 client。SSR 的 client 应按请求或用户创建。

## UI

`@superun/bot/ui` 提供完整接入组件和受控小组件，沿用上述 hooks，不新增会话协议。需要显式导入样式：

```tsx
import { BotChat, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

<BotProvider botId={botId} baseUrl={gatewayUrl + '/bot-runtime'}
  identity={{ externalId: user.id }} getTemporaryToken={getTemporaryToken}>
  <div style={{ height: '100dvh' }}>
    <BotChat labels={botUIChinese} theme="light" />
  </div>
</BotProvider>
```

`<BotChat />` 直接打开默认聊天。需要管理多段会话的宿主可用 `<BotChat conversationId={conversationId} />` 打开指定历史。`BotChatView`、`BotMessageList`、`BotMessageView`、`BotToolCall`、`BotMarkdown` 和 `BotComposer` 支持独立组合。浅深色、主题变量、附件和宿主能力契约见 [UI 规范](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/ui.md)。默认不出现没有接入实际能力的上传／复制按钮。

### 更换 Bot 头像

SDK 默认绘制一个对话气泡，无需下载图片。要替换它，把宿主自己的图片地址放进对应 Bot 的 `avatar.url`。私聊、群成员列表和 Thread 中的消息都会使用对应发言者的头像。省略地址或图片加载失败时，组件显示默认气泡。

```tsx
const profiles = [{ botId, name: '调研助理', avatar: { url: '/avatars/research.png' } }];

<BotProvider client={client} botId={botId} botProfiles={profiles}>
  <BotChat />
</BotProvider>
```

## 群聊和 Thread

```tsx
import { BotProvider } from '@superun/bot/react';
import { BotGroupChat, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

<BotProvider client={client} botProfiles={botProfiles}>
  <div style={{ height: '100dvh' }}>
    <BotGroupChat groupId={groupId} title={groupName}
      memberBotIds={memberBotIds} labels={botUIChinese} />
  </div>
</BotProvider>
```

`BotGroupChat` 读取群历史和实时持久事件，展示发言 Bot、收件人和 Thread。点击任意普通消息的「回复」后，输入框会引用该消息。宿主传入 `memberBotIds` 后可选择收件 Bot，默认由 Gateway 路由到当前群 Leader。需要以群内单个成员为主角展示 1v1 对话时，使用 `<BotGroupMemberChat groupId={groupId} botId={memberBotId} />`：人与该 Bot 的对话按单聊展示，它与其他 Bot 的往来展示为「已发消息给／消息来自 头像 名称」，其他 Bot 互相之间的消息不展示。群资料和 Bot 名单由宿主提供。同一个 Provider 也可用 `botId` 打开私聊，`botProfiles` 同时适用于两种聊天。每条 Bot 资料接受 `{ botId, name, avatar }`，或者详情项里的 `config.avatar`，有可用的图片 URL 时显示宿主头像，否则使用默认气泡。

`useBotGroup(groupId)` 提供 `messages`、`threads`、`botStatuses`、发送、`interrupt(botId)`、历史分页和连接状态，适合自定义界面。Core 可用 `client.group(groupId)` 订阅快照，再调用 `projectBotThreads(snapshot.messages)` 或 `projectBotGroupMember(snapshot.messages, memberBotId)`。`group-stream` 推送带 `bot_id` 的 `bot.session_status` 时，SDK 按成员维护运行状态且不推进 `ge_…` 游标；需要显式停止某个成员时，调用 `interrupt(botId)`（走带 `group_id` 的 `/stop`）。使用自定义 transport 时，实现 `listGroupEvents`、`openGroupStream`、`sendGroupMessage`。群组件沿用现有临时 token 和 transport。

```ts
const receipt = await client.group(groupId).sendMessage(
  { text: '请继续处理', reply_to_message_id: parentMessageId, to_bot_id: memberBotId },
  { idempotencyKey: requestId },
);
```

群历史和 SSE 用 `ge_…` 游标。发送回执保留真实的 `message_id`、`conversation_id` 和 `delivery_status`，消息由群历史和 SSE 入列。Thread 以根消息 ID 标识，未加载根消息的回复仍然可读，加载更早历史后自动归位。SDK 由调用者决定是否重试发送，同一请求可以显式复用幂等键。

## 状态与事件

| 字段 | 含义 |
| --- | --- |
| `connection` | `idle / connecting / connected / reconnecting / failed`，只描述客户端连接 |
| `history` | `idle / loading / ready / failed`，描述首屏加载和断线补收 |
| `hasOlderHistory` / `loadingOlderHistory` / `olderHistoryError` | 更早一页的可用性、加载和错误反馈 |
| `hasNewerHistory` / `loadingNewerHistory` | 远距离锚点视窗模式下后续历史的可用性与加载状态 |
| `anchors` | 开启消息缓存时当前会话／群聊已索引的用户消息锚点列表 |
| `sessionStatus` | 服务端的会话状态；与连接状态独立 |
| `stopReason` | 原生状态事件的 `stop_reason`，保留 `requires_action` 等含义 |
| `messages` | 按时间正序的消息投影。完整视图还可包含工具和子 Agent 消息 |
| `sending` | 是否有提交消息／停止请求在等待响应，不代表服务端执行完成 |
| `error` | 保留 operation、HTTP status、业务 code、requestId、retryable、outcome |

会话先打开实时流，再取最新一页（30 条），随后消费缓冲的实时事件。群聊先读最近一页，再从这页的最新 `ge_…` 游标订阅实时流，空群从 `ge_0` 开始。调用 `loadOlderHistory()` 时用 `next_page` 取更早一页。断线后以最近确认的持久事件 ID 补收，以事件 ID 去重。

Bot Runtime 使用 `GET /bot-events` 和 `GET /bot-stream` 提供聊天事件，并使用 `GET /events` 和 `GET /events/stream` 提供原生执行事件。历史支持 `order=desc&limit=30` 和 `page` 游标，补收首次请求用 `order=asc&after=<eventId>`，后续页用同一排序和 `page`。

需要本地持久化加速时，可在 `BotProvider` 开启 `cache`（或在 `createBotClient` 注入 `createIndexedDbBotCache({ namespace })`），默认关闭；开启后会缓存服务端持久事件、二次打开走 `after` 增量补收并在空闲期静默限速预拉更早历史。需要会话快速定位时，在开启缓存的基础上在 `BotChat`、`BotGroupChat` 或 `BotGroupMemberChat` 内组合 `<BotAnchors />`（或 `<BotChat.Anchors />` / `showAnchors`，默认关闭），即可启用鱼眼锚点轨、窄屏目录抽屉与跨页视窗跳转，并直接在 `<BotAnchors />` 上定制样式、位置和预览渲染；也可只开启消息缓存而不开启锚点。

实时 `event_start/event_delta` 按消息 ID 形成临时文本；持久化 `agent.message` 到达后替换它，晚到的 delta 不再追加。工具结果按原生调用 ID 关联，保留线程归属；模型和 MCP 工具继续在后端执行。SDK 没有执行工具、自动提交工具结果或重新构造服务端上下文的循环。

`user.interrupt` 将未完成的消息收尾、待完成工具标记为 `interrupted`；晚到的正式工具结果仍会覆盖这个展示状态。

`conversation.onEvent(listener)` 可观察原生事件，`bot.listEvents(id, { page })` 可读取原始历史。未知事件继续透出；SDK 不把所有原始事件永久复制到第二份数组中。

网络错误和可重试的读取／订阅失败采用有抖动的指数退避。权限、参数和协议错误进入 `failed`，由 `retryConnection()` 明确重试。HTTP 200 流中的 error 事件也会识别。连接结束不代表服务端运行结束。

**写请求不自动重发。** 当前 Bot 路由尚未贯通可依赖的请求幂等凭证。响应丢失、无法解析提交结果等情况用 `BotSdkError.outcome = 'unknown'` 表达；此时保留草稿并通过服务端记录核实，不能将“重试一次”当作去重保证。正式消息只来自服务端事件。

## 本地 React 示例

```sh
pnpm dev:example
# 默认打开本地设计样板，无需账号、Key 或 Bot；支持浅深色、组件状态与流式交互。
```

真实联调从同一环境取得 Gateway 地址和 Owner Key。私聊填写 `BOT_ID`，群聊填写 `BOT_GROUP_ID`。用相同的 `BOT_EXTERNAL_ID` 可以继续读取这个测试身份的历史。

```sh
cp -n examples/react/.env.example examples/react/.env.local
# 编辑 .env.local 后启动
pnpm dev:example
```

开发服务器监听 `127.0.0.1`。`/#live-group` 打开真实群聊，`/#live` 打开真实私聊。配置了群 ID 后，首页默认打开真实群聊。页面从同源的 `/bot-token` 获取 Identity 临时令牌，默认经 `/bot-api` 代理访问 Gateway。群历史、SSE 和发送使用配置的群 ID，群内文件、卡片和问题答复按来源 Bot 会话路由。Owner Key 仅保存在服务端。

真实私聊可以选择或新建会话。测试群的成员资料可以从管理接口获取，将公开的 `{ botId, name, avatar }` 数组放在 `examples/react/.local/<groupId>.json`。开发服务器启动时会将这份资料传给 SDK，供私聊和群聊显示头像，以及在群内选择收件 Bot。

“本地私聊样例”和“本地群聊样例”使用独立的本地数据。示例构建只生成前端产物，部署时由宿主提供自己的已认证后端。

修改 SDK 源码后重新执行 `pnpm build`，运行中的示例会自动整页刷新。修改页面入口也会整页刷新，独立组件和样式支持热更新。

## 许可与发布

源码和 SDK 使用 [Apache License 2.0](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/LICENSE)。编辑图标和示例按钮的上游许可见[第三方声明](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/THIRD_PARTY_NOTICES)。维护者可以按照[发布说明](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/releasing.md)从同一 Git 标签构建和验证 npm 包。

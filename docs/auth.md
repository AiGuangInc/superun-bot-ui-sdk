# 鉴权与本地联调

[返回首页](../README.md) · [后端签发令牌](#在后端签发临时令牌) · [浏览器接入](#在浏览器中使用) · [管理权限](#管理访问权限) · [项目静默授权](#superun-项目静默授权) · [其他接入方式](#其他接入方式) · [本地联调](#本地联调)

[首页的 React 示例](../README.md#私聊)让浏览器直连 Gateway。用户先登录你的应用，你的后端再为这个用户签发临时令牌。**Owner Key 始终留在可信服务端。**

## 在后端签发临时令牌

在应用后端实现 `POST /api/bot/temporary-token`。这个路径由你的应用提供。示例中的 `gatewayUrl` 和 `ownerKey` 来自服务端配置，且必须属于同一环境。

1. 用应用已有的登录机制验证请求。下方的 `requireHostUser` 返回当前用户，`getAllowedTargets` 根据业务权限返回允许访问的 `botIds` 和 `groupIds`。
2. 调用 `resolveIdentity`，将稳定的用户 ID 映射到 Bot 服务中的用户身份（Identity）。同一 Owner 下需要隔离多个应用空间时，再传入 `applicationId`。
3. 调用 `issueIdentityKey` 签发临时令牌。只返回 `key` 和 Unix 毫秒时间戳 `expiresAt`，禁止缓存响应。

```ts
import { createBotHttpTransport } from '@superun/bot/core';

const owner = createBotHttpTransport({
  baseUrl: gatewayUrl + '/bot-runtime',
  headers: () => ({ Authorization: `Bearer ${ownerKey}` }),
});

export async function postTemporaryToken(request: Request) {
  const user = await requireHostUser(request);
  const { botIds, groupIds } = await getAllowedTargets(user);
  const { identityId } = await owner.resolveIdentity({ externalId: String(user.id) });
  const { key, expiresAt } = await owner.issueIdentityKey(identityId, { botIds, groupIds });

  return new Response(JSON.stringify({ key, expiresAt }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
```

`externalId` 只标识用户，不能用于鉴权。若浏览器传来用户、应用空间、Bot 或群的 ID，后端必须核验当前登录用户的访问权限。

## 在浏览器中使用

将 `<Gateway 地址>/bot-runtime` 作为 `baseUrl`。跨域时，Gateway 需要允许你的前端来源。让前端的 `identity.externalId` 与后端解析出的用户 ID 一致，使用应用空间时两端也要传相同的 `applicationId`。

- **React** 可直接使用[首页的 `BotProvider` 和 `getTemporaryToken`](../README.md#私聊)。保持回调引用稳定，例如在组件外声明。
- **其他框架** 可把同样的回调交给 `createBotIdentityTransport`，再用它[创建客户端](core.md#创建客户端)。

```ts
import { createBotClient, createBotIdentityTransport } from '@superun/bot/core';

const client = createBotClient({
  transport: createBotIdentityTransport({
    baseUrl: runtimeUrl,
    identity: { externalId: userId },
    getTemporaryToken,
  }),
});
```

首次请求时 SDK 调用回调获取令牌，之后用 `Authorization: Bearer` 请求 Gateway。令牌临近到期时，下一次请求或 SSE 重连会触发续签。并发请求共用一次换取。临时令牌只保存在内存中，避免写入日志和浏览器存储。

## 管理访问权限

普通 Identity 初始没有访问权限。私聊按 Bot 授权，群聊按群授权。允许访问某个群后，若还要与群成员私聊，仍需单独授权该 Bot。

| 操作 | 在持有 Owner Key 的后端调用 | 对已有权限的影响 |
| --- | --- | --- |
| 签发令牌并追加授权 | `issueIdentityKey(identityId, { botIds, groupIds })` | 重复添加幂等。省略或传空数组保留已有授权 |
| 查询权限 | `getIdentityAccess(identityId)` | 读取当前名单，接口为 `GET /identities/{id}/access` |
| 完整替换权限 | `replaceIdentityAccess(identityId, { botIds, groupIds })` | 两个数组必传，同时传空数组清空权限。接口为 `PUT /identities/{id}/access` |

**签发令牌只追加授权。** 当用户失去某个 Bot 或群的访问权限时，通过完整替换更新名单。权限属于 Identity，已签发且有效的令牌在后续请求中也使用最新名单。受组织限制的 Owner 只能管理本组织范围。

## Superun 项目静默授权

默认使用手动授权。只有在 Bot 已连接当前发布项目的 MCP、项目已支持 CLI OAuth，且开发者决定允许平台代用户访问项目时，才启用以下任一入口。请向用户说明访问范围、后台使用场景和撤销方式。

请确认发布项目的 Supabase Auth 已开放 OAuth 动态客户端注册。可在 `<supabaseUrl>/auth/v1/.well-known/openid-configuration` 中检查 `registration_endpoint`。仅启用 MCP 的项目也可能缺少这个地址，此时平台无法注册用于独立授权的 OAuth 客户端。

SDK 用当前用户的登录态向项目 Supabase Auth 确认授权。Superun 平台通过已有 CLI OAuth 回调取得独立凭证，保存到该 Identity 的 Vault，供后续对话和后台任务使用。网页的 AT 和 RT 不会传给 Bot Gateway 或 OPMA。关闭页面或移除 SDK 配置不会撤销已授出的访问权限。

### 聊天中按需授权

给已有的 `BotProvider` 传入当前项目的 `projectSessionId` 和已登录用户的 Supabase 客户端。客户端需要支持 `auth.oauth`，也可以使用下方的公开配置和令牌读取函数。

`projectSessionId` 取自宿主项目配置，即应用 MCP 标识 `superun:<projectSessionId>` 中的项目 ID。请勿从聊天卡片或授权跳转中读取它。多个项目可能共用 Supabase Auth 地址，因此 SDK 还会核对项目 ID。缺少项目 ID 时，组件保留手动卡片。

```tsx
<BotProvider
  key={userId}
  botId={botId}
  baseUrl={runtimeUrl}
  identity={{ externalId: userId }}
  getTemporaryToken={getTemporaryToken}
  superunAuth={{ mode: 'silent', projectSessionId, supabase }}
>
  <BotChat />
</BotProvider>
```

私聊和群聊共用这个配置。SDK 只处理实时收到的 Superun 应用授权卡片，沿用卡片原有的授权动作。`pending` 只查询原授权结果，`applying` 在对应会话空闲后确认挂载。历史记录和其他连接器保持手动操作。切换登录用户时，请按示例用 `key={userId}` 重建 Provider，避免沿用上一位用户的 Bot 身份。

浏览器需要允许跨域读取授权跳转的最终地址。SDK 校验当前页面的同源同意页或当前项目对应的 Superun 托管同意页。未登录、项目不匹配或跳转受阻时，仍显示手动授权卡片。

### 创建 Identity 后立即授权

在项目后端验证登录用户，按上文解析 Identity 并授予目标 Bot 或群的访问权限。用同一用户的 Supabase 客户端和项目密钥调用 SDK，无需创建聊天会话。

```ts
const project = createBotHttpTransport({
  baseUrl: gatewayUrl + '/bot-runtime',
  headers: { Authorization: `Bearer ${process.env.SUPERUN_PAT}` },
});
const result = await project.ensureSuperunAuthorization({ botId, identityId, supabase });
```

SDK 使用普通 Identity 临时令牌查询已有授权，有效时直接返回。首次授权成功返回 `{ status: 'connected', vaultId }`。返回 `authorization_required` 时，可让用户在聊天中手动授权。访问群内成员时同时传入 `groupId` 和成员的 `botId`。项目密钥只保存在服务端，`identityId` 应由后端根据当前用户确定。

使用已绑定 Identity 的 `client` 时，直接调用 `client.ensureSuperunAuthorization({ botId, projectSessionId, supabase })`。使用 `SUPERUN_PAT` 的后端可以省略项目 ID。显式传入的项目 ID 须与密钥所属项目一致。

同一个 transport 实例会合并同一 Identity、登录账号、Bot、群和项目的并发首次授权。请在同一应用内复用该实例。不同浏览器标签页和不同服务进程之间不会共享进行中的请求。

两个入口也可以将 `supabase` 替换为以下对象。只提供项目公开配置和当前用户的访问令牌读取函数，沿用应用自己的登录态管理。可选的 `supabase.fetch` 只接收向项目 Auth 发出的带凭证请求。授权跳转和平台回调使用全局 `fetch`，不携带网页登录凭证。

```ts
const supabase = {
  supabaseUrl,
  anonKey,
  getAccessToken: () => currentSession?.access_token ?? null,
};
```

## 其他接入方式

### 已有登录鉴权的后端代理

如果应用后端已经代理 Bot API 并根据登录态鉴权，可以[使用 HTTP transport](core.md#创建客户端) 请求同源地址。代理负责转发历史、消息和 SSE 流。React 应用将已有的 `client` 传给 [`BotProvider`](react.md#管理客户端生命周期)。

### 服务端直接访问 Gateway

服务端可以在 `createBotHttpTransport` 上同时提供 Owner Key 和目标身份。只在需要区分应用空间时设置 `applicationId`。

```ts
const transport = createBotHttpTransport({
  baseUrl: gatewayUrl + '/bot-runtime',
  headers: () => ({ Authorization: `Bearer ${ownerKey}` }),
  identity: { externalId: 'user_123', applicationId: 'app_a' },
});
```

`headers` 接受 `HeadersInit`，也接受同步或异步返回 `HeadersInit` 的函数。自行管理已签发的临时令牌时，通过 `headers` 传入该令牌即可，令牌已经绑定 Identity。

## 本地联调

先按[本地体验](../README.md#本地体验)安装依赖。在仓库根目录复制示例配置，已有的本地文件会保留。

```sh
cp -n examples/react/.env.example examples/react/.env.local
```

编辑 `examples/react/.env.local`。请使用同一环境的网关、Owner Key 和聊天目标。

| 变量 | 填写内容 |
| --- | --- |
| `BOT_GATEWAY_URL` | Gateway 地址，开发服务器会追加 `/bot-runtime` |
| `BOT_OWNER_KEY` | 仅供本地开发服务器使用的 Owner Key。不要添加 `VITE_` 前缀或提交该文件 |
| `BOT_EXTERNAL_ID` | 演示用户标识。保持相同的值可续接该用户的历史 |
| `BOT_ID` | 测试私聊时填写 Bot ID |
| `BOT_GROUP_ID` | 测试群聊时填写群 ID |
| `BOT_BROWSER_RUNTIME_URL` | 可选。留空走本地代理，直连时填完整的 `<Gateway 地址>/bot-runtime` |

保存后，运行或重启 `pnpm dev:example`。开发服务器仅监听 `127.0.0.1`。在终端显示的地址后加上对应路径。

| 页面 | 用途 |
| --- | --- |
| `/#live` | 真实私聊，可选择或新建会话 |
| `/#live-group` | 真实群聊。填写有效群 ID 后默认打开此页 |
| `/#chat`、`/#group`、`/#group-member` | 本地私聊、群聊和组内单聊，使用独立的模拟数据 |

需要显示头像或选择收件 Bot 时，把群成员的公开资料保存为 `examples/react/.local/<groupId>.json`。文件内容是 `{ botId, name, avatar }` 对象组成的数组，图片地址放在 `avatar.url`。重启开发服务器后，私聊和群聊会共用这份资料。

示例用同源 `POST /bot-token` 为固定演示身份换取临时令牌，默认通过 `/bot-api` 转发会话请求。群文件、连接器卡片和问题答复会路由到原消息所属的 Bot 会话。示例构建只生成前端文件，部署自己的应用时需要提供[经过登录验证的后端接口](#在后端签发临时令牌)。

修改 SDK 源码后运行 `pnpm build`，运行中的示例会整页刷新。示例的独立组件和样式支持热更新。运行 `pnpm check` 可检查类型、运行测试并构建 SDK 与 React 18 示例。

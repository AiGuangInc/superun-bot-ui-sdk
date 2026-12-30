# Superun Bot SDK

用 `@superun/bot` 在 React 应用中嵌入私聊、群聊和话题回复（Thread）。会话和消息由 Superun Bot 服务保存。

[本地体验](#本地体验) · [接入 React](#接入-react) · [群聊与 Thread](#群聊与-thread) · [自定义界面](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/react.md#自定义界面) · [TypeScript Core](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/core.md)

## 本地体验

示例自带模拟对话，**无需账号、Bot 或密钥**。准备好 Node.js 22.14+ 和 pnpm 11.0.8 后运行以下命令。

```sh
git clone https://github.com/AiGuangInc/superun-bot-ui-sdk.git
cd superun-bot-ui-sdk
pnpm install --frozen-lockfile
pnpm dev:example
```

打开终端显示的地址，在「本地私聊样例」发一条消息，观察流式回复。切到「本地群聊样例」，点击消息下的「回复」即可继续该话题。也可以[连接真实 Bot 或群聊](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/auth.md#本地联调)。

## 接入 React

在已有的 React 18.2 或 19 项目中安装 SDK。

```sh
npm install @superun/bot
```

### 私聊

先在你的后端[实现临时令牌接口](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/auth.md#在后端签发临时令牌) `POST /api/bot/temporary-token`。**Owner Key 只保存在后端**，浏览器只在内存中持有临时令牌。

将下面的组件放进页面，传入 `botId`、当前登录用户的 `userId` 和运行地址 `runtimeUrl`（`<Gateway 地址>/bot-runtime`）。

```tsx
import type { BotTemporaryToken } from '@superun/bot/core';
import { BotProvider } from '@superun/bot/react';
import { BotChat, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

async function getTemporaryToken(): Promise<BotTemporaryToken> {
  const res = await fetch('/api/bot/temporary-token', { method: 'POST' });
  if (!res.ok) throw new Error('无法获取 Bot 临时令牌');
  return res.json();
}

type Props = { botId: string; userId: string; runtimeUrl: string };

export function PrivateChat({ botId, userId, runtimeUrl }: Props) {
  return (
    <BotProvider
      key={userId}
      botId={botId}
      baseUrl={runtimeUrl}
      identity={{ externalId: userId }}
      getTemporaryToken={getTemporaryToken}
    >
      <div style={{ height: '100dvh' }}>
        <BotChat labels={botUIChinese} />
      </div>
    </BotProvider>
  );
}
```

`BotChat` 自动打开默认会话，默认通过 `/bot-stream` SSE 实时呈现流式打字机回复与闪烁光标，并在完整消息落库时原地无闪烁收口，无需额外开启流式开关。要打开指定历史，传入 `conversationId`。

### 群聊与 Thread

在后端为当前用户[授权目标群](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/auth.md#管理访问权限)。将上例的组件参数和 `Props` 中的 `botId` 改为 `groupId`，移除 `BotProvider` 上的 `botId`。替换 UI 导入和容器内的聊天组件。

```tsx
import { BotGroupChat, botUIChinese } from '@superun/bot/ui';

<BotGroupChat groupId={groupId} title="项目讨论" labels={botUIChinese} />
```

消息默认发给群 Leader。传入 `memberBotIds` 后，用户可以选择收件 Bot。详见[群成员、头像与话题回复](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/react.md#群聊与话题回复)。

### Superun 项目静默授权（可选）

Bot 已连接当前项目的 MCP 时，开发者可给上面的 `BotProvider` 加上 `superunAuth={{ mode: 'silent', projectSessionId, supabase }}`。`projectSessionId` 是宿主应用的 Superun 项目标识，`supabase` 是当前用户已登录的 Supabase 客户端。静默授权默认关闭。开启后，私聊和群聊只对指定项目的实时卡片尝试自动授权，失败时仍可手动操作。

开启后，Superun 平台可以在用户离开网页后继续以该用户身份访问项目。请向用户说明授权范围和撤销方式。需要在首次聊天前完成授权时，可在创建 Identity 并授予 Bot 或群访问权限后[直接调用 SDK](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/auth.md#superun-项目静默授权)。

## 按需查阅

| 你想做什么 | 从这里开始 |
| --- | --- |
| 为登录用户签发令牌、管理 Bot 和群权限 | [鉴权与本地联调](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/auth.md) |
| 改主题、流式打字机气泡或单独使用输入框 | [UI 组件与主题](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/ui.md) |
| 复用已有界面、切换会话或监听原生事件 | [React Hooks](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/react.md) |
| 在 Node.js 或其他框架中收发消息、上传附件 | [TypeScript Core](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/core.md) |
| 排查断线、历史缺失或发送结果未知 | [状态与事件](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/core.md#状态与事件) · [错误与重试](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/core.md#错误与重试) |

[示例源码](https://github.com/AiGuangInc/superun-bot-ui-sdk/tree/main/examples/react) · [发布说明](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/docs/releasing.md) · [Apache-2.0](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/LICENSE) · [第三方声明](https://github.com/AiGuangInc/superun-bot-ui-sdk/blob/main/THIRD_PARTY_NOTICES)

# Bot UI 组件与设计规范

[返回首页](../README.md) · [直接接入](#直接接入) · [流式打字机](#流式回复与打字机效果) · [组件组合](#自由组合) · [主题变量](#主题变量) · [宿主能力](#宿主能力) · [React Hooks](react.md)

UI 是现有 core → React Hooks 之上的展示层。默认使用中性色，支持浅色和深色主题。宿主可以替换主题和渲染器。可运行的 `examples/react` 包含私聊、群聊、组件状态和接入规范。

## 主消费端技术栈

以下是消费项目可使用的技术版本。

| 层 | 兼容基线 |
| --- | --- |
| React | 18.2，保留 React 19 支持；只使用 React 18 已有的 Hooks |
| TypeScript | 5.0+，`moduleResolution: bundler`、`target/lib: ES2020`，发布预编译 JS 和声明 |
| 构建 | Vite 5 或 6，使用标准 ESM 导出 |
| 样式 | Tailwind 3.4、shadcn/ui 的 HSL 语义变量；SDK 自带作用域 CSS，可与 Preflight 共存 |
| 组件 | shadcn/ui 的 Radix/CVA 组合可以作为宿主插槽；SDK 不再安装另一套业务 UI 框架 |
| Node | 消费端 18+；SDK 开发与发布工具链单独使用 Node 22+ |

`examples/react` 使用 React 18.2.0、TypeScript 5.0.4、Vite 5.3.1 和 Tailwind 3.4.4。执行 `pnpm check` 会用 React 19 运行 SDK 测试，并在 React 18.2 下构建示例。样式随包发布，宿主无需配置 Tailwind 扫描 SDK。

## 组件边界

| 入口 | 职责 | 依赖 Provider |
| --- | --- | --- |
| `BotChat` | 绑定现有 `useBotConversation`，管理当前会话的输入草稿 | 是 |
| `BotGroupChat` | 绑定 `useBotGroup`，展示群消息和 Thread，管理回复草稿和收件人 | 是 |
| `BotGroupMemberChat` | 绑定 `useBotGroup`，以指定群成员 Bot 为主角展示人机对话与跨 Bot 收发提示 | 是 |
| `BotChatView` | 受控的标题、消息区、连接提示和输入区布局 | 否 |
| `BotMessageList` | 消息列表、历史加载、运行提示、跟随滚动与锚点定位联动 | 否 |
| `BotAnchors` | 组合式／受控的用户消息快速定位（亦可通过 `BotChat.Anchors` 使用）：桌面鱼眼刻度轨与预览胶囊、窄屏目录抽屉 | 否 |
| `BotMessageContent` | 在宿主自己的气泡内展示标准消息内容和交互卡片 | 否 |
| `BotMessageView` | 用户消息、助手 Markdown、工具与附件的组合 | 否 |
| `BotToolCall` | 默认收起的工具卡片，展示四种状态及输入／结果 | 否 |
| `BotMarkdown` | GFM 排版、代码块、可横向滚动的表格 | 否 |
| `BotComposer` | 受控输入、附件状态、拖拽上传、提交与停止操作 | 否 |
| `useBotFileDropZone` / `BotFileDropOverlay` | 可复用的拖拽上传 Hook 与遮罩（支持禁用态、单/多文件及目录递归解析） | 否 |

Core 和 hooks 负责会话选择、历史恢复及事件同步。`useBotEvents()` 通过 Gateway 的 `bot-events` 和 `bot-stream` 读取，同一连接器的授权进度更新在同一张卡。提问卡的答复带 `question_id`，用户可以在原会话恢复后继续作答。附件卡通过注入的会话传输下载，宿主也可自定义附件和连接器渲染。`BotChat` 绑定当前 Bot 的聊天与输入草稿，身份和 Bot 由 Provider 提供。宿主管理多段会话时，可用 `useBotConversations()` 列出或新建会话。受控组件可直接接收宿主提供的消息和操作。

## 直接接入

```tsx
import { BotProvider } from '@superun/bot/react';
import { BotChat, botUIChinese } from '@superun/bot/ui';
import '@superun/bot/ui/styles.css';

<BotProvider client={client} botId={botId}>
  <div style={{ height: '100dvh' }}>
    <BotChat
      title="产品助理"
      description="一起把想法整理清楚。"
      theme="light"
      labels={botUIChinese}
      onCopy={copyText}
    />
  </div>
</BotProvider>
```

宿主给容器明确高度，flex 宿主同时设置 `min-height: 0`。省略 `conversationId` 时，`BotChat` 打开[默认会话](react.md#选择会话)。传入字符串打开指定会话，传入 `null` 时保留空闲状态。宿主提供 `client` 时，由宿主管理它的生命周期，页面卸载只释放订阅。

默认连接器卡片将「去授权」作为主操作。可操作时展示宿主提供的授权、检查或取消按钮。只读和已结束的卡片紧凑展示连接器名称与状态，收到服务端的已连接状态后显示勾号。

待授权卡片提供 `onLoadConnectorAction` 时，卡片先读取当前授权动作，再按类型渲染同一张卡：

- `bot.connector.oauth/v1`：沿用「去授权 / 检查授权状态 / 取消」。
- `bot.connector.device_flow/v1`：展示一次性设备码，「复制设备码并打开授权页」，打开后按 `intervalSeconds` 静默轮询 `onFinishConnector`，直到状态结束。
- `bot.connector.managed_login/v1`：打开平台托管登录页。`codeInput` 为真时展示验证码输入，经 `onFinishConnector(card, false, message, { verificationCode })` 提交；否则同设备码一样自动轮询。
- `bot.connector.secret_env/v1`：渲染密钥表单，必填校验后经 `onSubmitConnectorSecrets` 直接写入 Vault，成功后清空本地输入。密钥不进入会话消息。
- `bot.connector.cli_login/v1`：展示 `loginHint`，由助手在沙箱完成登录并保存，用户点「检查授权状态」确认。

`onFinishConnector` 和 `onSubmitConnectorSecrets` 可返回服务端状态。`pending`、`verification_failed` 及 `reason`（`verification_code_required`、`login_code_rejected`）会在卡片内显示指引，轮询中的静默检查不提示等待。写入结果未知时提示「尚未确认操作结果」，不自动重发。`BotChat` 与 `BotGroupChat` 已自动接好这些处理器；宿主自定义气泡时用 `BotMessageContent` 传入同名属性即可。设备码复制默认使用 `navigator.clipboard`，可用 `onCopyConnectorCode` 替换。

`BotChat` 默认展示用户消息、主 Agent 投递的消息、提问和连接器卡片。打开时定位到最新消息，向上翻或点击「加载更早消息」时补一页。使用 `useConversationEvents({ onEvent })` 可让宿主订阅原生事件，再用受控组件展示工具调用或子 Agent。

### 流式回复与打字机效果

`BotChat`、`BotMessageList`、`BotMessageView` 与 `BotMessageContent` 默认开启流式打字机效果，无需额外开关：

- **60fps 自适应追帧与闪烁光标**：当 `/bot-stream` 推送 `bot.message_preview` 增量帧时，`BotMessageContent` 内置的自适应平滑器按剩余待展示字数在 `requestAnimationFrame` 中平滑推进文本，并在未完成段落末尾挂载 `data-streaming="true"` 闪烁光标；正式 `bot.message` 落库后平滑补齐尾字并自动移除光标，不会在消息收口瞬间产生空白节点或气泡跳变。
- **自定义气泡与自定义文本渲染**：宿主用 `useBotConversation()` 自绘气泡列表时，外层节点必须使用 `key={message.renderKey ?? message.id}`，使 `preview:<preview_id>` 到 `msg_…` 的切换保持同一组件实例。若宿主传入自定义 `renderText={(text, viewMessage) => ...}`，回调收到的 `text` 已完成 60fps 打字机平滑，且在尾字追平前 `viewMessage.complete` 保持为 `false`，宿主可据此绑定自己的流式光标样式。
- **无障碍与减少动态效果**：系统开启 `prefers-reduced-motion: reduce` 时，SDK 自动关闭逐帧延迟与光标闪烁动画，收到增量后立即渲染最新文本。
- **同源反向代理要求**：若浏览器通过应用同源代理转发 `/bot-stream` SSE，代理层必须关闭响应缓冲与压缩缓冲（例如向上游透传 `Accept-Encoding: identity`，并返回 `X-Accel-Buffering: no`、`Cache-Control: no-cache`），否则增量帧会被网关或代理攒到整轮结束才一次性吐出。

### 群聊和 Bot 头像

群聊使用 `<BotGroupChat groupId={groupId} title={groupName} memberBotIds={memberBotIds} />`。只使用群聊时，Provider 可省略单 Bot 选择。时间线按主题根消息排序，回复在对应主题内按事件顺序展示。加载到根消息前会先展示已有回复。点击「回复」可以引用根消息或某条回复，回复预览可取消。传入群成员 ID 可以选择收件 Bot，留空走服务端的 Leader 路由。下载、连接器授权和问题答复按原消息的 Bot 会话操作，宿主可为这些操作提供自定义处理器，群消息会把来源消息作为末尾参数传入。

组内单 Bot 视图使用 `<BotGroupMemberChat groupId={groupId} botId={memberBotId} />`。该视图复用同一群事件流，以指定 `botId` 为主角按时间正序展示：人与该 Bot 的收发消息按单聊排版呈现，输入默认定向发送给该 `botId`；该 Bot 发给其他 Bot、或其他 Bot 发给该 Bot 的消息分别以静态提示条展示为「已发消息给 头像 名称」和「消息来自 头像 名称」；其他成员之间的往来不在当前视角展示。受控 `BotChatView` 与 `BotMessageList` 也可传 `focusBotId` 获得相同投影。当 `group-stream` 推送带 `bot_id` 的 `bot.session_status` 时，`BotGroupMemberChat` 会同步该成员的运行中提示与停止操作，`BotGroupChat` 也会按成员展示当前运行状态与对应停止按钮，卸载和切换成员均不触发停止。

私聊标题、空会话和助手消息显示当前 Bot 的头像。宿主可以通过 `botProfiles` 或模板查询提供 `{ botId, name, avatar: { url: '/avatars/research.png' } }`。组件优先使用 `config.avatar.url` 中有效的地址，其次读取 `avatar.url`。支持相对路径及 HTTP(S) 图片。没有可用地址、只有旧版外观字段，或图片加载失败时，显示 SDK 自带的对话气泡。模板查询已有头像时，宿主也可在同一 Bot 的 `botProfiles` 条目中传入新的 `avatar`，或传 `avatar: null` 恢复默认图标。上传与保存由宿主负责。

群聊标题和空会话按 `memberBotIds` 顺序显示前三位成员。群聊和 Thread 消息使用实际发言成员的头像，组内单聊的收发提示使用对方头像。

### 消息缓存与锚点定位

消息缓存和锚点定位是两个独立能力，默认均关闭：

```tsx
import { BotAnchors, BotChat, botUIChinese } from '@superun/bot/ui';

<BotProvider botId={botId} baseUrl={gatewayUrl + '/bot-runtime'}
  identity={{ externalId: user.id }} getTemporaryToken={getTemporaryToken}
  cache>
  <BotChat labels={botUIChinese}>
    <BotAnchors className="my-anchors" placement="left" />
  </BotChat>
</BotProvider>
```

- **消息缓存（`cache`）**：可单独开启而不启用锚点。`BotProvider` 传 `cache` 时按 `baseUrl`、`applicationId` 与 `externalId` 自动隔离 IndexedDB 命名空间，存储受限时自动降级为内存缓存；自建 `client` 时通过 `createBotClient({ transport, cache: createIndexedDbBotCache({ namespace }) })` 注入。仅缓存服务端已确认的持久事件（不存流式 delta、未确认草稿或凭证），二次打开即时展示最近消息并以 `after` 游标增量补收（离线增量超出阈值时自动重置连续区间，避免中间断层）；连接就绪后在空闲期按 `maxBackfillPages`（默认 10 页）静默限速预拉更早历史。
- **锚点定位（`<BotAnchors />` / `<BotChat.Anchors />`）**：作为子组件组合到 `BotChat`、`BotGroupChat`、`BotGroupMemberChat`、`BotChatView` 或 `BotMessageList` 内自动挂载到消息时间线区域（也兼容快捷属性 `showAnchors`），支持 `placement="left" | "right"`、`className`、`style`（及 `--bot-anchor-tick-*`、`--bot-anchor-preview-*` 变量）、细分 `railClassName / tickClassName / previewClassName / triggerClassName / sheetClassName` 以及 `renderPreview` 自定义预览内容。锚点依赖消息缓存提供全会话用户消息索引与跨页跳转，三种聊天视图均只锚定当前视角可见的用户消息（私聊按时间正序，群聊对齐 Thread 视觉顺序，组内单聊按当前聚焦成员过滤），少于 2 条时自动隐藏。桌面端渲染鱼眼刻度轨与单行摘要胶囊；窄屏（`<= 540px`）与触屏设备自动切换为右上角定位入口和底部目录抽屉。点击远距离历史锚点时切换至目标附近的局部视窗，支持向下加载后续消息或点击「回到最新消息」即时恢复实时尾部跟随。

## 自由组合

```tsx
<BotChatView
  title="产品助理"
  messages={messages}
  history="ready"
  running={running}
  labels={botUIChinese}
  composer={
    <BotComposer
      value={draft}
      onValueChange={setDraft}
      onSubmit={submitDraft}
      running={running}
      onStop={stop}
      labels={botUIChinese}
    />
  }
/>
```

`BotComposer` 不自行清空受控值；`submitDraft` 成功后宿主再清空。单独使用小组件时放在 `<div className="bot-ui" data-bot-theme="light">` 下。`BotChatView` 已提供此根节点。

## 视觉基线

| 项目 | 默认规范 |
| --- | --- |
| 布局 | 标题区、独立滚动的消息区、固定输入区；正文最大宽度 760px |
| 消息 | 用户消息用浅灰气泡；助手正文开放排版；不把整段回答套进卡片 |
| 字号 | 正文 14px / 1.65；窄屏输入 16px；标题层级 24 / 20 / 17px；代码 12px |
| 间距 | 消息间距 28px；桌面两侧留白 30px，窄屏 16px |
| 控件 | 输入区圆角 18px，工具卡片 11px；中性深色主操作，深色主题反转 |
| 工具 | 默认只展示名称和状态；展开后查看结构化字段或文本，不默认铺满 JSON |
| 反馈 | 正常状态不堆叠连接／运行标签；只在等待、重连、异常时出现必要提示 |
| 可访问性 | 原生按钮与 details、明确的可访问名称、键盘 focus-visible、减少动态效果支持 |

类名全部限制在 `.bot-ui` 下；不重置宿主 body、不引入 Tailwind、图标库或宿主全局样式。引用 `@superun/bot/ui/styles.css` 才加载样式，包已将 CSS 标记为 side effect。core 和 hooks 不导入 UI。

## 主题变量

用 `theme="light" / "dark"` 切换；独立根节点使用 `data-bot-theme`。覆盖规则放在 SDK 样式之后，作用于实际 `.bot-ui` 根节点，避免仅依赖外层继承被内部主题默认值覆盖。

| CSS 变量 | 角色 |
| --- | --- |
| `--bot-surface` | 主背景与输入区 |
| `--bot-surface-muted` / `--bot-surface-hover` | 弱背景／悬停 |
| `--bot-user-surface` | 用户消息背景 |
| `--bot-text` / `--bot-text-secondary` / `--bot-text-muted` | 正文／次要信息／占位与装饰 |
| `--bot-stroke` / `--bot-focus` | 普通边框／键盘及输入焦点 |
| `--bot-action` / `--bot-action-text` | 主操作背景／文字 |
| `--bot-danger` / `--bot-danger-surface` / `--bot-success` | 失败文字与背景／完成状态 |
| `--bot-shadow` / `--bot-shadow-floating` | 输入区／浮动按钮阴影 |
| `--bot-radius` / `--bot-content-width` | 输入圆角基数／正文最大宽度 |
| `--bot-font` / `--bot-font-mono` | 正文／等宽字体 |

宿主可以把已有的 HSL 变量映射为组件主题。

```css
.bot-ui.product-chat {
  --bot-surface: hsl(var(--background));
  --bot-text: hsl(var(--foreground));
  --bot-text-secondary: hsl(var(--muted-foreground));
  --bot-stroke: hsl(var(--border));
}
```

不要在单个消息和工具里写品牌色。浅深主题使用相同的角色与组件层级，失败和完成同时使用文字／图标，不能只依赖颜色表达。

## 宿主能力

| 能力 | 接入点与约定 |
| --- | --- |
| 上传 | `onAttach` 打开宿主选择器（支持多选）；推荐使用 `useBotAttachments`（或 core 的 `createBotAttachmentQueue`）在选完后立即并发上传，并将 `composerAttachments`、`remove`、`prepareForSend`（`onPrepareAttachments`）、`markSent`（`onAttachmentsSent`）接入组件 |
| 附件移除 | `onRemoveAttachment(id)`；发送成功后 `onAttachmentsSent(ids)`，只移除这些 ID |
| 复制 | `onCopy(text)`；真正复制成功后 resolve，失败应 throw／reject；不传则隐藏按钮 |
| 链接与图片 | `markdownComponents` 替换 `a` / `img`，可接宿主链接组件或原生导航 |
| 工具 | `renderTool(part)` 注入业务卡片，输入仍是原生投影的工具部分 |
| 消息附件 | `renderAttachment(part)` 注入图片预览、文件下载等；默认仅展示文件信息 |
| 页面布局 | `headerActions`、`emptyState`、`composerFooter` 或整个受控 `composer` |
| 文案 | `labels`；提供 `botUIEnglish` / `botUIChinese`，其他语言由宿主 i18n 注入 |
| 错误 | `formatError(BotSdkError)`，可映射业务提示，仍须保留 unknown outcome 的含义 |

附件的 `ready` 状态必须附带原生 `BotAttachment`，例如 `{ file_id }`。未传入 `onPrepareAttachments` 时，`uploading`、`failed` 会阻止提交；传入 `onPrepareAttachments`（如 `useBotAttachments().prepareForSend`）时，附件上传中发送按钮仍可点击并进入 loading 态等待在途上传全部完成，全部就绪后自动携带附件发送，若任一附件失败则停在草稿态不发出。失败附件必须由宿主重试或移除。组件不会把文件自动改成 base64，也不把文件名当服务端 file ID。

### 聊天长文本自动转附件

将 `onDropFiles={files => queue.add(files)}`、`onPrepareAttachments={queue.prepareForSend}`、`attachments={queue.composerAttachments}` 和 `onAttachmentsSent={queue.markSent}` 接到同一个 `useBotAttachments` 队列。`BotChat`、`BotGroupChat` 和 `BotGroupMemberChat` 在粘贴和提交时都会处理长文本。

- 一次粘贴达到 5,000 个 UTF-16 代码单元的非空白文本时，输入框保留已有草稿，新内容成为 UTF-8 的 `pasted.txt`。剪贴板带文件时优先取文件。输入法组字期间保留原生文本粘贴。
- 点击发送或按回车时，达到同一阈值的正文作为附件排队，原文中的空格和换行保留。上传就绪后与其他附件一起提交一次。队列拒收时保留正文，上传失败时保留附件，交给用户重试或移除。请返回 `queue.add` 的结果，让输入框能识别队列拒收。
- 文件上传使用宿主提供的上传器。没有附件处理器的输入框和程序直接调用的 `sendMessage` 保持原有文本语义。独立受控的 `BotComposer` 使用 `onDropFiles` 处理粘贴，提交由宿主的 `onSubmit` 处理。

自定义输入框可从 `@superun/bot/core` 导入 `getBotClipboardFiles(clipboardData, composing)` 处理粘贴，用 `createBotTextAttachment(text)` 在提交前生成文件。返回空数组或 `undefined` 时保留原文本。用 `getBotAttachmentText(file)` 可取回当前生成文件的原文，供本地预览或还原到输入框。普通同名文件没有关联原文。


Markdown 使用 [react-markdown](https://github.com/remarkjs/react-markdown) 和 [remark-gfm](https://github.com/remarkjs/remark-gfm)。默认跳过原始 HTML、保留解析器的 URL 过滤规则。宿主自定义渲染器时负责自身的内容与导航策略。流式 Markdown 允许未闭合内容逐步完善，不补造服务端文本；暂不提供代码语法高亮。

## 状态与交互

- **历史与连接**：历史未准备好时输入不可提交；历史失败展示错误；重连期间保留已有消息。“重新连接”只重试读取／订阅，不重发消息。网络断开不代表执行停止。
- **发送**：按 Enter 提交，Shift+Enter 换行；中文输入法确认候选不提交。`submitOnEnter={false}` 改成按钮提交。等待提交结果时阻止重复提交，允许继续编辑下一份文本。
- **草稿**：`BotChat` 仅在提交成功且草稿没有被继续修改时清空；失败或结果不明时保留。切换 client、Bot 或 conversation 后输入与暂态归属重新建立，旧请求完成不能清空新会话输入。跨会话保存草稿由宿主实现。
- **运行与停止**：运行或 `requires_action` 时显示停止操作；停止调用现有 interrupt，不提交新的 Interaction。卸载、切页、释放连接不触发停止。停止请求成功后仍以服务端事件更新消息。
- **结果不明**：`outcome = unknown` 提示先检查会话记录；不提供写操作自动重试。宿主不得将此状态改成“发送失败，立即重试”。
- **滚动**：处于底部时跟随新内容；用户向上阅读时停止跟随，显示回到最新。切换会话重置滚动归属。
- **附件**：仅就绪附件可以发送，已发送引用不变；默认工具／附件展示不声称执行了上传、下载或预览。
- **消息宣布**：历史列表不逐条 aria-live 播报；加载、处理与错误使用独立 status／alert。SDK 默认不提供朗读整段流式内容的功能。

## 设计交接与验收

运行 `pnpm dev:example`，不配置环境即可访问本地样板。对话页复用真实 Provider 和 hooks，通过本地 fixture transport 模拟消息与流式响应；它不验证后端接入。真实私聊和群聊的入口在未配置时显示接入说明。在 `examples/react/.env.local` 中填好对应身份和 Bot 或群 ID 后，这些入口才会连接后端，发送的消息会写入服务端。

UI 设计可以调整 token、字体、间距、图标、消息与工具呈现；保留上述状态与宿主契约。组件规范的持续验收包含：浅深主题、桌面与 390px 窄屏、Markdown／长内容、四种工具状态、附件三种状态、中文输入、重复提交、失败保留草稿、切换会话的晚到响应，以及阅读历史时的滚动行为。真实上传、原生复制／导航和后端运行验收由接入产品在自己的入口执行。

import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BotProfile, BotTemporaryToken } from '@superun/bot/core';
import { BotProvider, useBotAttachments, useBotConversations } from '@superun/bot/react';
import { BotAnchors, BotChat, BotComposer, BotGroupChat, BotGroupMemberChat, BotMarkdown, BotMessageContent, BotToolCall, botUIChinese } from '@superun/bot/ui';
import type { BotComposerAttachment } from '@superun/bot/ui';
import { createDesignClient, designGroupId, designProfiles } from './design-transport';
import { Button } from './components/ui/button';
import '@superun/bot/ui/styles.css';
import './style.css';

declare const __BOT_ID__: string;
declare const __BOT_GROUP_ID__: string;
declare const __BOT_PROFILES__: BotProfile[];
declare const __BOT_HAS_TOKEN_SERVER__: boolean;
declare const __BOT_EXTERNAL_ID__: string;
declare const __BOT_RUNTIME_URL__: string;
const copy = async (text: string) => { await navigator.clipboard.writeText(text); };
const pages = [
  ['live-group', '真实群聊', '◎'], ['live', '真实私聊', '◌'],
  ['chat', '本地私聊样例', '◌'], ['group', '本地群聊样例', '◎'], ['group-member', '本地组内单聊', '◉'],
  ['components', '组件与状态', '⊞'], ['rules', '接入规范', '≡'],
] as const;
type Page = typeof pages[number][0];

function currentPage(): Page {
  const selected = pages.find(([id]) => id === window.location.hash.slice(1));
  return selected?.[0] ?? (__BOT_GROUP_ID__ ? 'live-group' : 'chat');
}

function App() {
  const [page, setPage] = useState(currentPage);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [cacheEnabled, setCacheEnabled] = useState(true);
  const [anchorsEnabled, setAnchorsEnabled] = useState(true);
  useEffect(() => {
    const navigate = () => setPage(currentPage());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  const live = page === 'live' || page === 'live-group';
  const toggleCache = () => {
    setCacheEnabled(current => {
      const next = !current;
      if (!next) setAnchorsEnabled(false);
      return next;
    });
  };
  const toggleAnchors = () => {
    setAnchorsEnabled(current => {
      const next = !current;
      if (next) setCacheEnabled(true);
      return next;
    });
  };
  return <div className="showcase bot-ui" data-bot-theme={theme}>
    <aside className="sample-sidebar"><div className="sample-wordmark"><span className="sample-mark">✳</span>superun <span className="sample-wordmark-tag">bot</span></div>
      <div className="sample-sidebar-heading">Bot SDK 示例</div><nav aria-label="示例导航">
        {pages.map(([key, title, icon]) => <Button variant="ghost" key={key} aria-current={page === key ? 'page' : undefined} onClick={() => { window.location.hash = key; }}><span aria-hidden="true">{icon}</span>{title}</Button>)}
      </nav><div className="sample-sidebar-note"><span className="sample-local-dot" />{live ? '真实 Bot 接入' : '本地交互样例'}<p>{live ? <>使用 Gateway 临时令牌<br />发送会创建真实消息</> : <>用于组件设计与体验预览<br />不会请求真实 Bot</>}</p></div><div className="sample-version">UI FOUNDATION <span>01</span></div>
    </aside>
    <main className="sample-main"><div className="sample-topbar"><div><span className="sample-eyebrow">BOT SDK</span><span className="sample-divider">/</span><span>{pages.find(([id]) => id === page)?.[1]}</span></div>
      <div className="sample-topbar-actions">
        <div className="sample-segment" role="group" aria-label="会话增强">
          <button type="button" aria-pressed={cacheEnabled} onClick={toggleCache}>消息缓存</button>
          <button type="button" aria-pressed={anchorsEnabled} onClick={toggleAnchors}>锚点定位</button>
        </div>
        <div className="sample-theme" role="group" aria-label="外观"><button aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>浅色</button><button aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>深色</button></div>
      </div>
    </div>
      {page === 'chat' && <ConversationSample theme={theme} cacheEnabled={cacheEnabled} showAnchors={anchorsEnabled} />}
      {page === 'group' && <GroupSample theme={theme} cacheEnabled={cacheEnabled} showAnchors={anchorsEnabled} />}
      {page === 'group-member' && <GroupMemberSample theme={theme} cacheEnabled={cacheEnabled} showAnchors={anchorsEnabled} />}
      {page === 'components' && <ComponentSamples />}
      {page === 'rules' && <Rules />}
      {live && <LiveExample key={page} group={page === 'live-group'} theme={theme} cacheEnabled={cacheEnabled} showAnchors={anchorsEnabled} />}
    </main>
  </div>;
}

function ConversationSample({ theme, cacheEnabled, showAnchors }: { theme: 'light' | 'dark'; cacheEnabled: boolean; showAnchors: boolean }) {
  const [runtime, setRuntime] = useState<ReturnType<typeof createDesignClient>>();
  const attachments = useBotAttachments({
    upload: async (_file, { signal }) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 400);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
      return { file_id: 'local-design-file' };
    },
  });
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const next = createDesignClient({ cache: cacheEnabled }); setRuntime(next);
    return () => { next.cleanup(); next.client.dispose(); };
  }, [cacheEnabled]);
  return <div className="sample-chat-frame">
    <input hidden multiple type="file" ref={input} onChange={event => {
      if (event.target.files?.length) attachments.add(event.target.files);
      event.target.value = '';
    }} />
    {runtime && <BotProvider client={runtime.client} botId="design-bot" botProfiles={designProfiles}><BotChat
      title="产品助理" description="一起把想法整理清楚，再往前一步。" theme={theme} labels={botUIChinese}
      onCopy={copy} attachments={attachments.composerAttachments} onAttach={() => input.current?.click()}
      onDropFiles={files => attachments.add(files)}
      onRemoveAttachment={attachments.remove}
      onPrepareAttachments={attachments.prepareForSend}
      onAttachmentsSent={attachments.markSent}
      composerFooter="本地交互样例 · 可体验多附件即时上传、流式回复、停止与左侧锚点定位">
      {showAnchors && <BotAnchors />}
    </BotChat>
    </BotProvider>}
  </div>;
}

function GroupSample({ theme, cacheEnabled, showAnchors }: { theme: 'light' | 'dark'; cacheEnabled: boolean; showAnchors: boolean }) {
  const [runtime, setRuntime] = useState<ReturnType<typeof createDesignClient>>();
  useEffect(() => {
    const next = createDesignClient({ cache: cacheEnabled });
    setRuntime(next);
    return () => { next.cleanup(); next.client.dispose(); };
  }, [cacheEnabled]);
  return <div className="sample-chat-frame">{runtime && <BotProvider client={runtime.client} botProfiles={designProfiles}>
    <BotGroupChat groupId={designGroupId} memberBotIds={designProfiles.map(profile => profile.botId)}
      title="产品试运行群" theme={theme} labels={botUIChinese} onCopy={copy}>
      {showAnchors && <BotGroupChat.Anchors />}
    </BotGroupChat>
  </BotProvider>}</div>;
}

function GroupMemberSample({ theme, cacheEnabled, showAnchors }: { theme: 'light' | 'dark'; cacheEnabled: boolean; showAnchors: boolean }) {
  const [runtime, setRuntime] = useState<ReturnType<typeof createDesignClient>>();
  const [selectedBotId, setSelectedBotId] = useState(designProfiles[0]!.botId);
  useEffect(() => {
    const next = createDesignClient({ cache: cacheEnabled });
    setRuntime(next);
    return () => { next.cleanup(); next.client.dispose(); };
  }, [cacheEnabled]);
  return <div className="sample-chat-frame">
    <div className="sample-live-controls">
      <span>切换视角</span>
      <div className="sample-segment" role="group" aria-label="组内 Bot 视角">
        {designProfiles.map(profile => <button key={profile.botId} type="button"
          aria-pressed={selectedBotId === profile.botId}
          onClick={() => setSelectedBotId(profile.botId)}>{profile.name || profile.botId}</button>)}
      </div>
    </div>
    {runtime && <BotProvider client={runtime.client} botProfiles={designProfiles}>
      <BotGroupMemberChat groupId={designGroupId} botId={selectedBotId}
        description="产品试运行群 · 单 Bot 视角" theme={theme} labels={botUIChinese} onCopy={copy}>
        {showAnchors && <BotGroupMemberChat.Anchors />}
      </BotGroupMemberChat>
    </BotProvider>}
  </div>;
}

function ComponentSamples() {
  const [draft, setDraft] = useState('');
  const [connectorStatus, setConnectorStatus] = useState('authorization_required');
  const [attachmentState, setAttachmentState] = useState<'ready' | 'uploading' | 'failed'>('ready');
  const [submitted, setSubmitted] = useState(false);
  const [activeAnchor, setActiveAnchor] = useState('anchor-2');
  const sampleAnchors = [
    { id: 'anchor-1', preview: '梳理目标用户和首期上线范围' },
    { id: 'anchor-2', preview: '排查 Kong 转发到共享 REST 的 502 空闲回收问题' },
    { id: 'anchor-3', preview: '使用 $shared-supabase-inspect 先读取实例连接参数' },
    { id: 'anchor-4', preview: '输出联调验收报告与后续监控告警配置' },
  ];
  const file: BotComposerAttachment = attachmentState === 'ready'
    ? { id: 'sample', name: '产品说明.pdf', size: 28672, status: 'ready', attachment: { file_id: 'sample' } }
    : { id: 'sample', name: '产品说明.pdf', size: 28672, status: attachmentState };
  return <div className="sample-document"><header className="sample-document-heading"><span className="sample-eyebrow">COMPONENTS</span><h1>小组件，完整的状态。</h1><p>同一套视觉与行为边界，支持整套接入，也支持自由组合。</p></header>
    <section className="sample-section">
      <div className="sample-section-heading"><h2>消息定位锚点</h2><span>悬停左侧刻度预览 · 点击定位</span></div>
      <div className="sample-anchor-demo">
        <BotAnchors anchors={sampleAnchors} activeAnchorId={activeAnchor} onSelectAnchor={setActiveAnchor} labels={botUIChinese} />
        <div className="sample-anchor-stage">当前选中：{sampleAnchors.find(item => item.id === activeAnchor)?.preview}</div>
      </div>
    </section>
    <section className="sample-section">
      <div className="sample-section-heading"><h2>连接器授权</h2>
        <select aria-label="连接器样例状态" value={connectorStatus} onChange={event => setConnectorStatus(event.target.value)}>
          {['authorization_required', 'pending', 'applying', 'connected', 'expired', 'cancelled'].map(status =>
            <option key={status} value={status}>{botUIChinese.connectorStatus(status)}</option>)}
        </select>
      </div>
      <BotMessageContent labels={botUIChinese} message={{ id: 'sample-connector', role: 'assistant', complete: true,
        parts: [{ type: 'connector', card: { id: 'github-card', key: 'GitHub', actionId: 'sample-action', status: connectorStatus } }] }}
        onAuthorizeConnector={async () => setConnectorStatus('pending')}
        onFinishConnector={async (_card, cancel) => {
          if (cancel) setConnectorStatus('cancelled');
          else if (connectorStatus === 'pending' || connectorStatus === 'applying') setConnectorStatus('connected');
        }} />
    </section>
    <section className="sample-section"><div className="sample-section-heading"><h2>工具反馈</h2><span>默认收起，按需查看</span></div><div className="sample-tool-grid">
      {(['input-available', 'output-available', 'interrupted', 'failed'] as const).map((state, i) => <BotToolCall key={state} labels={botUIChinese} part={{ type: 'tool', toolCallId: String(i), name: ['查阅资料', '整理接入方式', '执行任务', '读取文件'][i]!, state: state === 'failed' ? 'output-available' : state, input: { 文档: '产品说明.pdf' }, ...(state === 'output-available' ? { output: [{ type: 'text', text: '已整理组件、主题与接入边界。' }] } : {}), ...(state === 'failed' ? { isError: true, output: [{ type: 'text', text: '文件暂时不可用，请重新选择。' }] } : {}) }} />)}
    </div></section>
    <section className="sample-section"><div className="sample-section-heading"><h2>输入与附件</h2><div className="sample-segment" role="group" aria-label="附件状态">{([['ready', '就绪'], ['uploading', '上传中'], ['failed', '失败']] as const).map(([state, label]) => <button key={state} aria-pressed={attachmentState === state} onClick={() => setAttachmentState(state)}>{label}</button>)}</div></div>
      <BotComposer value={draft} onValueChange={value => { setDraft(value); setSubmitted(false); }} labels={botUIChinese} attachments={[file]} onSubmit={() => { setSubmitted(true); setDraft(''); }} />
      {submitted && <p role="status" className="sample-feedback">已提交样例；上传中和失败的附件不会被发送。</p>}
    </section>
    <section className="sample-section"><div className="sample-section-heading"><h2>内容排版</h2><span>Markdown · GFM</span></div><BotMarkdown labels={botUIChinese} onCopy={copy} text={'### 内容清楚，层级克制\n\n段落、**重点**、`行内代码`、引用和表格保持统一的阅读节奏。\n\n| 接入方式 | 适合场景 |\n| --- | --- |\n| BotChat | 快速接入完整聊天界面 |\n| 单独组合 | 使用自己的产品布局 |\n\n> 工具默认展示名称与状态，输入和结果放在展开区域。\n\n- [x] 标题、列表与表格\n- [x] 代码块与宿主复制\n- [ ] 产品专属渲染器'} /></section>
  </div>;
}

function Rules() {
  return <div className="sample-document"><header className="sample-document-heading"><span className="sample-eyebrow">FOUNDATION</span><h1>把设计自由，留在清楚的边界里。</h1><p>UI 可以继续设计，组件职责与接入契约保持稳定。</p><p>消费端基线：React 18.2 · TypeScript 5 · Vite 5/6 · Tailwind 3.4 · shadcn/ui</p></header>
    <div className="sample-rule-grid">{[
      ['01', '一个状态来源', 'core 负责会话，React Hooks 订阅状态，UI 只负责展示与用户操作。'],
      ['02', '两种组合方式', 'BotChat 直接使用 Provider；BotChatView、消息和输入框支持受控组合。'],
      ['03', '语义主题', '浅色和深色共用 CSS 变量。背景、文字、边框和主操作各有明确角色。'],
      ['04', '宿主能力注入', '上传、复制、链接打开和业务卡片由宿主接入，组件不读取应用登录态。'],
      ['05', '状态有据可依', '连接、运行、发送分别反馈；停止是显式操作，写请求不会自动重发。'],
      ['06', '阅读与输入优先', '向上阅读时不抢滚动；保留草稿；兼容中文输入法、键盘和窄屏。'],
    ].map(([number, title, description]) => <section key={number} className="sample-rule"><span>{number}</span><h2>{title}</h2><p>{description}</p></section>)}</div>
    <section className="sample-section"><div className="sample-section-heading"><h2>最小接入</h2><span>@superun/bot/ui</span></div><BotMarkdown labels={botUIChinese} onCopy={copy} text={'```tsx\nimport { BotProvider } from "@superun/bot/react";\nimport { BotChat } from "@superun/bot/ui";\nimport "@superun/bot/ui/styles.css";\n\n<BotProvider botId={botId} baseUrl={runtimeUrl}\n  identity={{ externalId: user.id }}\n  getTemporaryToken={getTemporaryToken}>\n  <BotChat />\n</BotProvider>\n```'} /><p className="sample-rule-footnote">完整的组件契约、主题变量与状态规范见仓库 docs/ui.md。</p></section>
  </div>;
}

async function getTemporaryToken(): Promise<BotTemporaryToken> {
  const response = await fetch('/bot-token', { method: 'POST', credentials: 'same-origin' });
  if (!response.ok) throw new Error(`无法取得 Bot 临时令牌（HTTP ${response.status}）`);
  return response.json() as Promise<BotTemporaryToken>;
}

function LiveExample({ group, theme, cacheEnabled, showAnchors }: { group: boolean; theme: 'light' | 'dark'; cacheEnabled: boolean; showAnchors: boolean }) {
  const [memberBotId, setMemberBotId] = useState('');
  const target = group ? __BOT_GROUP_ID__ : __BOT_ID__;
  if (!target || !__BOT_HAS_TOKEN_SERVER__) return <section className="sample-document" role="status">
    <h1>{group ? '连接真实群聊' : '连接真实私聊'}</h1>
    <p>请在 <code>examples/react/.env.local</code> 中配置本机联调参数。</p>
    {!target && <p>{group ? 'BOT_GROUP_ID 需要填写线上测试群的 grp_ ID。' : 'BOT_ID 需要填写线上 Bot 的 bot_ ID。'}</p>}
    {!__BOT_HAS_TOKEN_SERVER__ && <p>签发临时令牌需要同一环境的 BOT_GATEWAY_URL 和 BOT_OWNER_KEY。</p>}
  </section>;
  const selection = group ? {} : { botId: __BOT_ID__ };
  const formatError = (error: { outcome?: string; message: string }) =>
    error.outcome === 'unknown' ? botUIChinese.requestUnknown : error.message;
  return <BotProvider {...selection} botProfiles={__BOT_PROFILES__} baseUrl={__BOT_RUNTIME_URL__}
    identity={{ externalId: __BOT_EXTERNAL_ID__ }} getTemporaryToken={getTemporaryToken} cache={cacheEnabled}>
    {group ? <div className="sample-chat-frame">
      {__BOT_PROFILES__.length > 0 && <div className="sample-live-controls">
        <div className="sample-segment" role="group" aria-label="群聊视图">
          <button type="button" aria-pressed={memberBotId === ''} onClick={() => setMemberBotId('')}>群聊视图</button>
          {__BOT_PROFILES__.map(profile => <button key={profile.botId} type="button"
            aria-pressed={memberBotId === profile.botId}
            onClick={() => setMemberBotId(profile.botId)}>{profile.name || profile.botId}</button>)}
        </div>
      </div>}
      {memberBotId
        ? <BotGroupMemberChat groupId={target} botId={memberBotId} description={target}
            theme={theme} labels={botUIChinese} onCopy={copy} formatError={formatError}>
            {showAnchors && <BotAnchors />}
          </BotGroupMemberChat>
        : <BotGroupChat groupId={target} title="真实群聊" description={target}
            memberBotIds={__BOT_PROFILES__.map(profile => profile.botId)}
            theme={theme} labels={botUIChinese} onCopy={copy} formatError={formatError}>
            {showAnchors && <BotAnchors />}
          </BotGroupChat>}
    </div>
      : <LiveConversation theme={theme} showAnchors={showAnchors} />}
  </BotProvider>;
}

function LiveConversation({ theme, showAnchors }: { theme: 'light' | 'dark'; showAnchors: boolean }) {
  const list = useBotConversations();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  return <div className="sample-chat-frame"><div className="sample-live-controls"><select aria-label="选择会话" value={selected ?? ''} onChange={event => setSelected(event.target.value || undefined)}><option value="">默认聊天</option>{list.data.map(item => <option value={item.id} key={item.id}>{item.title || item.id}</option>)}</select><button disabled={creating} onClick={async () => {
    setCreating(true); setError('');
    try { setSelected((await list.createConversation()).id); } catch { setError('创建会话失败，请重试。'); } finally { setCreating(false); }
  }}>新建会话</button>{list.nextPage && <button onClick={() => void list.loadMore()}>加载更多</button>}{Boolean(error || list.error) && <span role="alert">{error || '会话加载失败。'}</span>}</div><BotChat conversationId={selected} title="真实 Bot" theme={theme} labels={botUIChinese} onCopy={copy}>{showAnchors && <BotAnchors />}</BotChat></div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);

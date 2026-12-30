import { Fragment, useEffect, useRef, useState } from 'react';
import { inferBotMediaKind } from '../core/media-cache.js';
import type {
  BotConnectorCard, BotConnectorCardAction, BotConnectorCliAction, BotConnectorStatus, BotMessage, BotMessagePart, BotProfile,
} from '../core/types.js';
import { useSuperunAuthorization } from '../react/index.js';
import { openConnectorPage } from './actions.js';
import { BotAvatar, profileAvatar } from './avatar.js';
import { Icon } from './icons.js';
import { BotMarkdown, CopyButton } from './markdown.js';
import { uiLabels } from './types.js';
import type { BotMessageRenderers, BotUILabels } from './types.js';

type ToolPart = Extract<BotMessagePart, { type: 'tool' }>;

function ToolValue({ value }: { value: unknown }) {
  if (value == null) return <span className="bot-muted">—</span>;
  if (Array.isArray(value) && value.every(item => item && typeof item === 'object' && typeof item.text === 'string')) {
    return <pre>{value.map(item => (item as { text: string }).text).join('\n')}</pre>;
  }
  if (typeof value === 'object' && !Array.isArray(value)) return <dl className="bot-tool-fields">
    {Object.entries(value).map(([key, entry]) => <div key={key}><dt>{key}</dt><dd><pre>{typeof entry === 'string' ? entry : JSON.stringify(entry, null, 2)}</pre></dd></div>)}
  </dl>;
  return <pre>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}

export function BotToolCall({ part, labels }: { part: ToolPart; labels?: Partial<BotUILabels> }) {
  const copy = uiLabels(labels);
  const state = part.state === 'interrupted' ? 'interrupted' : part.state === 'input-available' ? 'running' : part.isError ? 'failed' : 'completed';
  const label = { interrupted: copy.toolInterrupted, running: copy.toolRunning, failed: copy.toolFailed, completed: copy.toolCompleted }[state];
  return <details className="bot-tool" data-state={state}>
    <summary><span className="bot-tool-icon"><Icon name="tool" /></span><span className="bot-tool-name">{part.name}</span>
      <span className="bot-tool-state">{state === 'running' ? <span className="bot-progress-dot" /> : <Icon name={state === 'completed' ? 'check' : state === 'failed' ? 'alert' : 'stop'} width="13" height="13" />}{label}</span>
      <Icon name="chevron" className="bot-tool-chevron" width="14" height="14" />
    </summary>
    <div className="bot-tool-details"><section><h4>{copy.toolInput}</h4><ToolValue value={part.input} /></section>
      {part.output !== undefined && <section><h4>{copy.toolOutput}</h4><ToolValue value={part.output} /></section>}
    </div>
  </details>;
}

const CLI_ACTION_TYPES: ReadonlySet<string> = new Set([
  'bot.connector.device_flow/v1',
  'bot.connector.managed_login/v1',
  'bot.connector.secret_env/v1',
  'bot.connector.cli_login/v1',
]);

function isCliAction(action: BotConnectorCardAction | undefined): action is BotConnectorCliAction {
  return Boolean(action && typeof action.type === 'string' && CLI_ACTION_TYPES.has(action.type));
}

function autoPolls(action: BotConnectorCliAction | undefined): boolean {
  return action?.type === 'bot.connector.device_flow/v1' || (action?.type === 'bot.connector.managed_login/v1' && !action.codeInput);
}

const SETTLED_CONNECTOR_STATUSES = new Set(['connected', 'applying', 'cancelled', 'expired', 'superseded']);

type ConnectorBusy = 'authorize' | 'check' | 'cancel' | 'submit';

function ConnectorCard({
  card, message, labels, onAuthorizeConnector, onFinishConnector, onLoadConnectorAction, onSubmitConnectorSecrets, onCopyConnectorCode,
}: {
  card: BotConnectorCard;
  message: BotMessage;
  labels: ReturnType<typeof uiLabels>;
} & Pick<BotMessageRenderers,
  'onAuthorizeConnector' | 'onFinishConnector' | 'onLoadConnectorAction' | 'onSubmitConnectorSecrets' | 'onCopyConnectorCode'>) {
  const [busy, setBusy] = useState<ConnectorBusy>();
  const [error, setError] = useState('');
  const [action, setAction] = useState<BotConnectorCliAction>();
  const [opened, setOpened] = useState(false);
  const [polling, setPolling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [code, setCode] = useState('');
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const deadline = card.expiresAt ? Date.parse(card.expiresAt) : NaN;
  const [, setClock] = useState(0);
  useEffect(() => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) return;
    // Browsers fire oversized delays immediately; re-arm until the real deadline.
    const timer = setTimeout(() => setClock(value => value + 1), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [deadline]);
  const pending = ['authorization_required', 'pending'].includes(card.status);
  const pastDeadline = deadline <= Date.now();
  const expired = pending && pastDeadline;
  const awaiting = pending && !expired;
  const status = expired ? 'expired' : card.status;
  const source = actionSource(message);
  const authorize = card.actionId && awaiting ? onAuthorizeConnector : undefined;
  const finish = card.actionId && (awaiting || status === 'applying') ? onFinishConnector : undefined;
  const submitSecrets = card.actionId && awaiting ? onSubmitConnectorSecrets : undefined;

  // Hosts often pass inline callbacks; keep the latest without refetching on every render.
  const latest = useRef({ onLoadConnectorAction, finish, source });
  latest.current = { onLoadConnectorAction, finish, source };
  const silent = useSuperunAuthorization(card, !pastDeadline && (pending || status === 'applying'));
  const canLoad = !silent && Boolean(onLoadConnectorAction);
  useEffect(() => {
    setAction(undefined);
    if (!awaiting || !card.actionId || !canLoad) return;
    let active = true;
    void Promise.resolve()
      .then(() => latest.current.onLoadConnectorAction?.(card, ...latest.current.source))
      .then(loaded => { if (active) setAction(isCliAction(loaded) ? loaded : undefined); })
      .catch(() => { /* Fall back to the standard authorization actions. */ });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaiting, card.id, card.actionId, canLoad]);

  const cli = awaiting ? action : undefined;
  const actionable = cli
    ? Boolean(finish || (cli.type === 'bot.connector.secret_env/v1' && submitSecrets))
    : Boolean(authorize || finish);

  const applyResult = (result: BotConnectorStatus | void, silent: boolean) => {
    if (!result || SETTLED_CONNECTOR_STATUSES.has(result.status)) {
      setPolling(false);
      setError('');
      if (result?.status === 'connected') setSecrets({});
      return;
    }
    if (result.status === 'verification_failed' || result.status === 'failed') {
      setPolling(false);
      setError(result.detail || labels.connectorVerifyFailed);
      return;
    }
    if (silent) return;
    if (result.reason === 'verification_code_required') setError(labels.connectorCodeRequired);
    else if (result.reason === 'login_code_rejected') setError(result.detail || labels.connectorCodeRejected);
    else if (result.status === 'pending' || result.status === 'authorization_required') setError(labels.connectorStillWaiting);
  };

  const failure = (cause: unknown) => {
    const rejected = cause instanceof Error && (cause as { outcome?: string }).outcome === 'rejected' && cause.message;
    return rejected || labels.requestUnknown;
  };

  const run = async (kind: ConnectorBusy, operation: () => Promise<BotConnectorStatus | void> | undefined) => {
    setBusy(kind);
    setError('');
    try { applyResult(await operation(), false); }
    catch (cause) { setError(failure(cause)); }
    finally { setBusy(undefined); }
  };

  const check = (options?: { verificationCode?: string }) => {
    const done = latest.current.finish;
    if (!done) return undefined;
    if (options) return done(card, false, latest.current.source[0], options);
    return message.groupId ? done(card, false, message) : done(card);
  };

  const polled = useRef(false);
  const shouldPoll = polling && awaiting && autoPolls(cli) && Boolean(finish);
  const intervalSeconds = cli && 'intervalSeconds' in cli ? cli.intervalSeconds : undefined;
  const pollEvery = Math.max(3, Number(intervalSeconds) || (cli?.type === 'bot.connector.device_flow/v1' ? 5 : 3)) * 1000;
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      if (polled.current) return;
      polled.current = true;
      void Promise.resolve(check())
        .then(result => applyResult(result, true), () => { /* Keep polling; the user can still check manually. */ })
        .finally(() => { polled.current = false; });
    }, pollEvery);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldPoll, pollEvery]);
  useEffect(() => { if (!awaiting) setPolling(false); }, [awaiting]);

  const copyCode = async (value: string) => {
    try {
      if (onCopyConnectorCode) await onCopyConnectorCode(value);
      else await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* The code stays selectable when the clipboard is unavailable. */ }
  };

  const openPage = (url: string, copyValue?: string) => {
    if (!openConnectorPage(url)) return;
    setOpened(true);
    setError('');
    if (autoPolls(cli)) setPolling(true);
    if (copyValue) void copyCode(copyValue);
  };

  const submitForm = () => {
    if (cli?.type !== 'bot.connector.secret_env/v1' || !submitSecrets || busy) return;
    const missing = cli.fields.filter(field => field.required !== false && !(secrets[field.name] ?? '').trim());
    if (missing.length) {
      setError(labels.connectorSecretsRequired(missing.map(field => field.label || field.name).join(', ')));
      return;
    }
    const values = Object.fromEntries(
      cli.fields.map(field => [field.name, (secrets[field.name] ?? '').trim()] as const).filter(([, value]) => value),
    );
    void run('submit', () => submitSecrets(card, values, ...source));
  };

  const submitCode = () => {
    if (!code.trim() || busy) return;
    void run('submit', () => check({ verificationCode: code.trim() }));
  };

  const title = cli?.displayName || card.key;
  if (silent) return null;
  const mark = cli?.type === 'bot.connector.secret_env/v1' ? 'key' : cli ? 'terminal' : 'plug';
  const disabled = Boolean(busy);
  const openLabel = opened ? labels.connectorReopenLogin : labels.connectorOpenLogin;
  const confirmButton = finish && <button className="bot-quiet-button" type="button" disabled={disabled}
    onClick={() => void run('check', () => check())}>
    {busy === 'check' ? labels.connectorChecking : labels.connectorConfirmDone}
  </button>;

  return <div className="bot-connector bot-connector-card" data-actionable={actionable} data-connector-type={cli?.type ?? 'bot.connector.oauth/v1'}>
    <div className="bot-connector-heading">
      <span className="bot-connector-mark"><Icon name={mark} /></span>
      <div className="bot-connector-info">
        <span className="bot-connector-title">
          <strong>{title}</strong>
          {title !== card.key && <code className="bot-connector-key">{card.key}</code>}
        </span>
        <span className="bot-connector-status" role="status">
          {shouldPoll
            ? <><Icon name="spinner" className="bot-connector-spinner" width="13" height="13" />{labels.connectorWaitingBrowser}</>
            : <>{status === 'connected' && <Icon name="check" width="14" height="14" />}{labels.connectorStatus(status)}</>}
        </span>
      </div>
    </div>
    {cli && actionable && <div className="bot-connector-body">
      {cli.type === 'bot.connector.device_flow/v1' && <>
        <p className="bot-connector-hint">{labels.connectorDeviceHint}</p>
        {cli.userCode && <div className="bot-connector-code">
          <code>{cli.userCode}</code>
          <button className="bot-quiet-button" type="button" onClick={() => void copyCode(cli.userCode)}>
            <Icon name={copied ? 'check' : 'copy'} width="13" height="13" />{copied ? labels.copied : labels.copy}
          </button>
        </div>}
      </>}
      {cli.type === 'bot.connector.managed_login/v1' && <>
        <p className="bot-connector-hint">{cli.codeInput ? labels.connectorManagedCodeHint : labels.connectorManagedHint}</p>
        {cli.codeInput && <input className="bot-connector-input bot-connector-mono" value={code} disabled={disabled}
          aria-label={labels.connectorCodePlaceholder} placeholder={labels.connectorCodePlaceholder} autoComplete="one-time-code"
          onChange={event => { setCode(event.target.value); if (error) setError(''); }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submitCode(); } }} />}
      </>}
      {cli.type === 'bot.connector.secret_env/v1' && <form className="bot-connector-fields" onSubmit={event => { event.preventDefault(); submitForm(); }}>
        {cli.fields.map(field => <label key={field.name} className="bot-connector-field">
          <span className="bot-connector-field-label">
            <span>{field.label || field.name}{field.required !== false && <span className="bot-connector-required" aria-hidden="true">*</span>}</span>
            {validHttpsUrl(field.helpUrl) && <a href={field.helpUrl} target="_blank" rel="noopener noreferrer">
              {labels.connectorHelpLink}<Icon name="externalArrow" width="11" height="11" />
            </a>}
          </span>
          <input className="bot-connector-input bot-connector-mono" type={field.secret === false ? 'text' : 'password'}
            autoComplete="off" data-secret-field={field.name} placeholder={field.name} value={secrets[field.name] ?? ''}
            required={field.required !== false} disabled={disabled}
            onChange={event => {
              const value = event.target.value;
              setSecrets(current => ({ ...current, [field.name]: value }));
              if (error) setError('');
            }} />
        </label>)}
        <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
      </form>}
      {cli.type === 'bot.connector.cli_login/v1' && <p className="bot-connector-hint bot-connector-pre">{cli.loginHint || labels.connectorManualHint}</p>}
    </div>}
    {actionable && <div className="bot-connector-footer">
      {awaiting && finish && <button className="bot-quiet-button bot-connector-cancel" type="button" disabled={disabled}
        onClick={() => void run('cancel', () => finish(card, true, ...source))}>{labels.cancelConnector}</button>}
      {!cli && <>
        {finish && <button className="bot-quiet-button" type="button" disabled={disabled}
          onClick={() => void run('check', () => check())}>{labels.confirmConnector}</button>}
        {authorize && <button className="bot-connector-primary" type="button" disabled={disabled}
          onClick={() => void run('authorize', () => authorize(card, ...source))}>
          {labels.authorizeConnector}<Icon name="externalArrow" width="14" height="14" />
        </button>}
      </>}
      {cli?.type === 'bot.connector.device_flow/v1' && <>
        {confirmButton}
        {validHttpsUrl(cli.verificationUri) && <button className="bot-connector-primary" type="button" disabled={disabled}
          onClick={() => openPage(cli.verificationUri, cli.userCode)}>
          {opened ? labels.connectorReopenLogin : labels.connectorCopyCodeAndOpen}<Icon name="externalArrow" width="14" height="14" />
        </button>}
      </>}
      {cli?.type === 'bot.connector.managed_login/v1' && (cli.codeInput ? <>
        {validHttpsUrl(cli.verificationUri) && <button className="bot-quiet-button" type="button" disabled={disabled}
          onClick={() => openPage(cli.verificationUri)}>{openLabel}<Icon name="externalArrow" width="13" height="13" /></button>}
        {finish && <button className="bot-connector-primary" type="button" disabled={disabled || !code.trim()} onClick={submitCode}>
          {busy === 'submit' ? labels.connectorSubmitting : labels.connectorSubmitCode}
        </button>}
      </> : <>
        {confirmButton}
        {validHttpsUrl(cli.verificationUri) && <button className="bot-connector-primary" type="button" disabled={disabled}
          onClick={() => openPage(cli.verificationUri)}>{openLabel}<Icon name="externalArrow" width="14" height="14" /></button>}
      </>)}
      {cli?.type === 'bot.connector.secret_env/v1' && submitSecrets && <button className="bot-connector-primary" type="button"
        disabled={disabled} onClick={submitForm}>{busy === 'submit' ? labels.connectorSaving : labels.connectorSaveSecrets}</button>}
      {cli?.type === 'bot.connector.cli_login/v1' && finish && <button className="bot-connector-primary" type="button" disabled={disabled}
        onClick={() => void run('check', () => check())}>{busy === 'check' ? labels.connectorChecking : labels.confirmConnector}</button>}
    </div>}
    {actionable && error && <div className="bot-connector-error" role="alert">{error}</div>}
  </div>;
}

function validFileId(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(raw) ? raw : undefined;
}

function validHttpsUrl(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^https:\/\//i.test(raw) ? raw : undefined;
}

function FileCard({ part, message, labels, onDownloadFile, peekMediaPreview, onLoadMediaPreview, onOpenMediaUrl }: {
  part: Extract<BotMessagePart, { type: 'image' | 'document' }>;
  message: BotMessage;
  labels: BotUILabels;
  onDownloadFile?: BotMessageRenderers['onDownloadFile'];
  peekMediaPreview?: BotMessageRenderers['peekMediaPreview'];
  onLoadMediaPreview?: BotMessageRenderers['onLoadMediaPreview'];
  onOpenMediaUrl?: BotMessageRenderers['onOpenMediaUrl'];
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [thumbUrl, setThumbUrl] = useState<string>();
  const [thumbFailed, setThumbFailed] = useState(false);
  const [opening, setOpening] = useState(false);
  const [modalUrl, setModalUrl] = useState<string>();
  const openCtl = useRef<AbortController | null>(null);
  const id = validFileId(part.source?.file_id);
  const remote = validHttpsUrl(part.source?.url);
  const filename = part.name || labels.attachment;
  const media = inferBotMediaKind({
    partType: part.type,
    filename: part.name,
    mediaType: part.mediaType,
    url: remote,
  });
  const isMedia = (media.kind === 'image' || media.kind === 'video') && Boolean(remote || (id && onLoadMediaPreview));

  useEffect(() => () => { openCtl.current?.abort(); }, []);

  useEffect(() => {
    setThumbFailed(false);
    if (!isMedia) {
      setThumbUrl(undefined);
      return;
    }
    if (remote && media.kind === 'image') {
      setThumbUrl(remote);
      return;
    }
    if (!id || !onLoadMediaPreview) {
      setThumbUrl(undefined);
      return;
    }
    let objectUrl: string | undefined;
    const assignBlob = (blob: Blob) => {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        objectUrl = URL.createObjectURL(blob);
        setThumbUrl(objectUrl);
      }
    };
    const warm = peekMediaPreview?.(id);
    if (warm) {
      assignBlob(warm.blob);
      return () => {
        if (objectUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl);
      };
    }
    setThumbUrl(undefined);
    const ctl = new AbortController();
    void onLoadMediaPreview(id, { signal: ctl.signal }).then(
      preview => {
        if (ctl.signal.aborted) return;
        if (preview) assignBlob(preview.blob);
        else setThumbFailed(true);
      },
      () => {
        if (!ctl.signal.aborted) setThumbFailed(true);
      },
    );
    return () => {
      ctl.abort();
      if (objectUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl);
    };
  }, [id, isMedia, media.kind, onLoadMediaPreview, peekMediaPreview, remote]);

  if (isMedia && !(media.kind === 'image' && thumbFailed)) {
    const canOpen = Boolean(remote || (id && onOpenMediaUrl) || (media.kind === 'image' && thumbUrl));
    const openPreview = async () => {
      if (!canOpen || opening) return;
      openCtl.current?.abort();
      const ctl = new AbortController();
      openCtl.current = ctl;
      setOpening(true);
      setFailed(false);
      try {
        if (id && onOpenMediaUrl) {
          const signed = await onOpenMediaUrl(id, { signal: ctl.signal });
          if (ctl.signal.aborted) return;
          if (signed?.url) {
            setModalUrl(signed.url);
            return;
          }
        }
        const fallback = remote ?? (media.kind === 'image' ? thumbUrl : undefined);
        if (fallback) setModalUrl(fallback);
      } catch {
        if (!ctl.signal.aborted) setFailed(true);
      } finally {
        if (openCtl.current === ctl) setOpening(false);
      }
    };
    return <>
      <div className="bot-media-card" data-media-kind={media.kind}>
        <button
          type="button"
          className="bot-media-preview"
          disabled={!canOpen || opening}
          aria-label={filename}
          onClick={() => void openPreview()}
        >
          {thumbUrl && <img src={thumbUrl} alt={filename} loading="lazy" />}
          {media.kind === 'video' && <span className="bot-media-play" aria-hidden="true">
            <Icon name={opening ? 'spinner' : 'play'} width="14" height="14" />
          </span>}
        </button>
        {id && onDownloadFile && <button
          type="button"
          className="bot-media-download"
          disabled={busy}
          aria-label={labels.downloadFile + ' ' + filename}
          onClick={async () => {
            setBusy(true);
            setFailed(false);
            try { await onDownloadFile(id, filename, ...actionSource(message)); }
            catch { setFailed(true); }
            finally { setBusy(false); }
          }}
        >
          <Icon name="down" width="14" height="14" />
        </button>}
      </div>
      {failed && <span role="alert">{labels.requestFailed}</span>}
      {modalUrl && <div className="bot-media-lightbox" role="dialog" aria-label={filename} onClick={() => setModalUrl(undefined)}>
        <div className="bot-media-lightbox-body" onClick={event => event.stopPropagation()}>
          {media.kind === 'video'
            ? <video src={modalUrl} controls autoPlay />
            : <img src={modalUrl} alt={filename} />}
          <button
            type="button"
            className="bot-media-lightbox-close"
            aria-label={labels.closeAnchors ?? 'Close'}
            onClick={() => setModalUrl(undefined)}
          >
            <Icon name="close" width="16" height="16" />
          </button>
        </div>
      </div>}
    </>;
  }

  const content = <><Icon name="file" /><span>{part.name || part.mediaType || labels.attachment}</span></>;
  if (!id || !onDownloadFile) return <span className="bot-file">{content}</span>;
  return <><button className="bot-file" type="button" disabled={busy} aria-label={labels.downloadFile + ' ' + filename} onClick={async () => {
    setBusy(true);
    setFailed(false);
    try { await onDownloadFile(id, filename, ...actionSource(message)); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }}>{content}<Icon name="down" /></button>{failed && <span role="alert">{labels.requestFailed}</span>}</>;
}

interface QuestionDraft {
  selected: string[];
  otherSelected: boolean;
  otherText: string;
  freeText: string;
}

function normalizeQuestionItems(part: Extract<BotMessagePart, { type: 'question' }>) {
  if (part.questions && part.questions.length > 0) return part.questions;
  return [{
    question: part.question,
    options: part.options,
    multiSelect: Boolean(part.multiSelect),
    allowOther: Boolean(part.allowOther),
  }];
}

function createInitialDrafts(count: number): QuestionDraft[] {
  return Array.from({ length: count }, () => ({ selected: [], otherSelected: false, otherText: '', freeText: '' }));
}

function collectQuestionAnswer(
  item: { options: readonly string[]; multiSelect: boolean; allowOther: boolean },
  draft: QuestionDraft | undefined,
): string[] {
  if (!draft) return [];
  if (item.options.length === 0) {
    const trimmed = draft.freeText.trim();
    return trimmed ? [trimmed] : [];
  }
  const values = [...draft.selected];
  if (item.allowOther && draft.otherSelected) {
    const trimmed = draft.otherText.trim();
    if (!trimmed) return [];
    if (!values.includes(trimmed)) values.push(trimmed);
  }
  return values;
}

function isDraftComplete(
  item: { options: readonly string[]; multiSelect: boolean; allowOther: boolean },
  draft: QuestionDraft | undefined,
): boolean {
  if (!draft) return false;
  if (item.options.length === 0) return Boolean(draft.freeText.trim());
  if (item.allowOther && draft.otherSelected && !draft.otherText.trim()) return false;
  return draft.selected.length > 0 || (item.allowOther && draft.otherSelected && Boolean(draft.otherText.trim()));
}

function formatSubmittedAnswers(
  items: readonly { question: string }[],
  answers: readonly (readonly string[])[],
): string {
  if (items.length === 1) return answers[0]?.join(', ') ?? '';
  return items
    .map((item, index) => `${index + 1}. ${item.question}\n   - ${(answers[index] ?? []).join(', ')}`)
    .join('\n');
}

function QuestionCard({ part, message, labels, onAnswer }: {
  part: Extract<BotMessagePart, { type: 'question' }>;
  message: BotMessage;
  labels: BotUILabels;
  onAnswer?: BotMessageRenderers['onAnswerQuestion'];
}) {
  const items = normalizeQuestionItems(part);
  const isInstantSingleSelect =
    items.length === 1 && items[0]!.options.length > 0 && !items[0]!.multiSelect && !items[0]!.allowOther;
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => createInitialDrafts(items.length));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [validationError, setValidationError] = useState(false);

  const effectiveDrafts = drafts.length === items.length ? drafts : createInitialDrafts(items.length);

  const updateDraft = (index: number, updater: (draft: QuestionDraft) => QuestionDraft) => {
    setValidationError(false);
    setError(false);
    setDrafts(current => {
      const base = current.length === items.length ? current : createInitialDrafts(items.length);
      const next = base.slice();
      next[index] = updater(base[index]!);
      return next;
    });
  };

  const submitInstant = async (answer: string) => {
    if (!onAnswer || !answer.trim() || busy) return;
    setBusy(true);
    setError(false);
    try { await onAnswer(part.questionId, answer, ...actionSource(message)); }
    catch { setError(true); }
    finally { setBusy(false); }
  };

  const submitSkip = async () => {
    if (!onAnswer || busy) return;
    setBusy(true);
    setError(false);
    setValidationError(false);
    const skipText = labels.questionSkipped ?? 'Skipped';
    try { await onAnswer(part.questionId, skipText, message.groupId ? message : undefined, { skipped: true }); }
    catch { setError(true); }
    finally { setBusy(false); }
  };

  const submitForm = async () => {
    if (!onAnswer || busy) return;
    const allComplete = items.every((item, index) => isDraftComplete(item, effectiveDrafts[index]));
    if (!allComplete) {
      setValidationError(true);
      return;
    }
    const answers = items.map((item, index) => collectQuestionAnswer(item, effectiveDrafts[index]));
    const formatted = formatSubmittedAnswers(items, answers);
    setBusy(true);
    setError(false);
    setValidationError(false);
    try {
      await onAnswer(
        part.questionId,
        formatted,
        message.groupId ? message : undefined,
        { answers },
      );
      setDrafts(createInitialDrafts(items.length));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  if (part.answered) {
    return <div className="bot-connector bot-question">
      <strong>{part.question}</strong>
      <div role="status">{part.skipped ? (labels.questionSkipped ?? 'Skipped') : labels.questionAnswered}</div>
    </div>;
  }

  if (isInstantSingleSelect) {
    const single = items[0]!;
    return <div className="bot-connector bot-question">
      <strong>{single.question}</strong>
      <div className="bot-question-options">{single.options.map(option =>
        <button className="bot-question-option" type="button" key={option} disabled={busy || !onAnswer} onClick={() => void submitInstant(option)}>
          <span>{option}</span><Icon name="chevron" />
        </button>)}</div>
      {onAnswer && <div className="bot-question-actions">
        <button className="bot-quiet-button" type="button" disabled={busy} onClick={() => void submitSkip()}>
          {labels.skipQuestion ?? 'Skip'}
        </button>
      </div>}
      {error && <div role="alert">{labels.requestUnknown}</div>}
    </div>;
  }

  const allComplete = items.every((item, index) => isDraftComplete(item, effectiveDrafts[index]));
  const singleFreeTextOnly = items.length === 1 && items[0]!.options.length === 0;

  return <form className="bot-connector bot-question" onSubmit={event => { event.preventDefault(); void submitForm(); }}>
    <div className="bot-question-list">
      {items.map((item, index) => {
        const draft = effectiveDrafts[index]!;
        return <section className="bot-question-section" key={`${index}:${item.question}`}>
          <div className="bot-question-header">
            <strong>{items.length > 1 ? `${index + 1}. ${item.question}` : item.question}</strong>
            {item.multiSelect && <span className="bot-question-hint">{labels.multiSelectHint ?? 'Multi-select'}</span>}
          </div>
          {item.options.length === 0 ? (
            <input
              className="bot-question-input"
              aria-label={item.question}
              placeholder={labels.otherPlaceholder ?? 'Type your answer…'}
              value={draft.freeText}
              onChange={event => updateDraft(index, current => ({ ...current, freeText: event.target.value }))}
              disabled={busy || !onAnswer}
            />
          ) : (
            <div className="bot-question-options" role={item.multiSelect ? 'group' : 'radiogroup'} aria-label={item.question}>
              {item.options.map(option => {
                const selected = draft.selected.includes(option);
                return <button
                  className={`bot-question-option bot-question-choice${selected ? ' is-selected' : ''}`}
                  type="button"
                  key={option}
                  role={item.multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={selected}
                  disabled={busy || !onAnswer}
                  onClick={() => updateDraft(index, current => {
                    if (!item.multiSelect) {
                      return { ...current, selected: [option], otherSelected: false };
                    }
                    const exists = current.selected.includes(option);
                    return {
                      ...current,
                      selected: exists ? current.selected.filter(val => val !== option) : [...current.selected, option],
                    };
                  })}
                >
                  <span className={`bot-question-control${item.multiSelect ? ' is-checkbox' : ' is-radio'}${selected ? ' is-selected' : ''}`} aria-hidden="true" />
                  <span className="bot-question-option-label">{option}</span>
                </button>;
              })}
              {item.allowOther && <>
                <button
                  className={`bot-question-option bot-question-choice${draft.otherSelected ? ' is-selected' : ''}`}
                  type="button"
                  role={item.multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={draft.otherSelected}
                  disabled={busy || !onAnswer}
                  onClick={() => updateDraft(index, current => ({
                    ...current,
                    selected: item.multiSelect ? current.selected : [],
                    otherSelected: !current.otherSelected,
                  }))}
                >
                  <span className={`bot-question-control${item.multiSelect ? ' is-checkbox' : ' is-radio'}${draft.otherSelected ? ' is-selected' : ''}`} aria-hidden="true" />
                  <span className="bot-question-option-label">{labels.otherOption ?? 'Other'}</span>
                </button>
                {draft.otherSelected && <input
                  className="bot-question-input"
                  aria-label={`${item.question} - ${labels.otherOption ?? 'Other'}`}
                  placeholder={labels.otherPlaceholder ?? 'Type your answer…'}
                  value={draft.otherText}
                  onChange={event => updateDraft(index, current => ({ ...current, otherText: event.target.value }))}
                  disabled={busy || !onAnswer}
                />}
              </>}
            </div>
          )}
        </section>;
      })}
    </div>
    {onAnswer && <div className="bot-question-actions">
      <button className="bot-quiet-button" type="button" disabled={busy} onClick={() => void submitSkip()}>
        {labels.skipQuestion ?? 'Skip'}
      </button>
      <button className="bot-connector-primary bot-question-submit" type="submit" disabled={busy || !allComplete}>
        {singleFreeTextOnly ? labels.answerQuestion : (labels.submitAnswers ?? 'Submit')}
      </button>
    </div>}
    {validationError && <div className="bot-question-error" role="alert">{labels.questionRequired ?? 'Please answer all questions before submitting.'}</div>}
    {error && <div className="bot-question-error" role="alert">{labels.requestUnknown}</div>}
  </form>;
}

function isAttachment(part?: BotMessagePart): part is Extract<BotMessagePart, { type: 'image' | 'document' }> {
  return part?.type === 'image' || part?.type === 'document';
}

function actionSource(message: BotMessage): [] | [BotMessage] {
  return message.groupId ? [message] : [];
}

export interface BotMessageViewProps extends BotMessageRenderers {
  message: BotMessage;
  labels?: Partial<BotUILabels>;
  senderProfile?: BotProfile;
  senderName?: string;
  recipientName?: string;
  onReply?: (message: BotMessage) => void;
}

function shouldBypassTypewriterSmoothing(): boolean {
  if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return true;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return true;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
  return false;
}

function useStreamingTypewriter(targetText: string, active: boolean): { text: string; typing: boolean } {
  const bypass = shouldBypassTypewriterSmoothing();
  const [displayedLen, setDisplayedLen] = useState(() => (bypass || !active ? targetText.length : 0));
  const everStreamedRef = useRef(active);
  if (active) everStreamedRef.current = true;

  useEffect(() => {
    if (bypass || !everStreamedRef.current) {
      if (displayedLen !== targetText.length) setDisplayedLen(targetText.length);
      return;
    }
    if (displayedLen > targetText.length) {
      setDisplayedLen(targetText.length);
      return;
    }
    if (displayedLen === targetText.length) return;

    const frame = requestAnimationFrame(() => {
      setDisplayedLen(current => {
        if (current >= targetText.length) return targetText.length;
        const backlog = targetText.length - current;
        const step = active
          ? Math.max(1, Math.ceil(backlog / 6))
          : Math.max(2, Math.ceil(backlog / 4));
        return Math.min(targetText.length, current + step);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, bypass, displayedLen, targetText]);

  if (bypass || !everStreamedRef.current) {
    return { text: targetText, typing: active };
  }
  const safeLen = Math.min(displayedLen, targetText.length);
  return {
    text: safeLen >= targetText.length ? targetText : targetText.slice(0, safeLen),
    typing: active || safeLen < targetText.length,
  };
}

function AssistantStreamingMarkdown({
  text, active, isLastTextPart, components, labels, onCopy, renderText, message,
}: {
  text: string;
  active: boolean;
  isLastTextPart: boolean;
  components?: BotMessageRenderers['markdownComponents'];
  labels: ReturnType<typeof uiLabels>;
  onCopy?: BotMessageRenderers['onCopy'];
  renderText?: BotMessageRenderers['renderText'];
  message: BotMessage;
}) {
  const smoothed = useStreamingTypewriter(text, active);
  if (renderText) {
    const viewMessage = smoothed.typing && message.complete ? { ...message, complete: false } : message;
    return <>{renderText(smoothed.text, viewMessage)}</>;
  }
  return <BotMarkdown
    text={smoothed.text}
    streaming={smoothed.typing && isLastTextPart}
    components={components}
    labels={labels}
    onCopy={onCopy}
  />;
}

export function BotMessageView({ message, labels, senderProfile, senderName, recipientName, onReply, onCopy, ...renderers }: BotMessageViewProps) {
  const copy = uiLabels(labels);
  const text = message.parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const isToolOnly = !senderName && message.parts.length > 0 && message.parts.every(part => part.type === 'tool' || part.type === 'connector');
  const canCopy = onCopy && message.role === 'assistant' && message.complete && text;
  const canReply = onReply && message.messageId;
  return <article className={`bot-message bot-message--${message.role}${isToolOnly ? ' bot-message--activity' : ''}`} data-message-id={message.id} data-streaming={!message.complete ? 'true' : undefined} aria-label={senderName || (message.role === 'user' ? copy.you : copy.assistant)}>
    {message.role === 'assistant' && !isToolOnly && <BotAvatar className="bot-avatar" appearance={profileAvatar(senderProfile)} />}
    <div className="bot-message-body">
      {(senderName || recipientName) && <div className="bot-message-attribution">
        {senderName && <strong>{senderName}</strong>}{recipientName && <span>{copy.recipient} {recipientName}</span>}
      </div>}
      <BotMessageContent message={message} labels={copy} onCopy={onCopy} {...renderers} />
      {(canCopy || canReply) && <div className="bot-message-actions">
        {canCopy && <CopyButton text={text} onCopy={onCopy} labels={copy} />}
        {canReply && <button type="button" className="bot-quiet-button bot-reply-button" onClick={() => onReply(message)}>{copy.reply}</button>}
      </div>}
    </div>
  </article>;
}

/** Standard message parts for hosts that supply their own conversation bubble. */
export function BotMessageContent({ message, labels, renderText, renderQuestionRecord, renderTool, renderAttachment, renderAttachments,
  renderConnector, onAuthorizeConnector, onFinishConnector, onLoadConnectorAction, onSubmitConnectorSecrets, onCopyConnectorCode,
  onDownloadFile, peekMediaPreview, onLoadMediaPreview, onOpenMediaUrl, onAnswerQuestion, markdownComponents, onCopy }: BotMessageRenderers & Pick<BotMessageViewProps, 'message' | 'labels'>) {
  const copy = uiLabels(labels);
  let lastTextPartIndex = -1;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    if (message.parts[i]?.type === 'text') {
      lastTextPartIndex = i;
      break;
    }
  }
  return <>{message.parts.map((part, index) => {
        if (part.type === 'text' && message.role === 'user') {
          return renderText
            ? <Fragment key={index}>{renderText(part.text, message)}</Fragment>
            : <div className="bot-user-text" key={index}>{part.text}</div>;
        }
        if (part.type === 'text') {
          return <AssistantStreamingMarkdown
            key={index}
            text={part.text}
            active={!message.complete}
            isLastTextPart={index === lastTextPartIndex}
            components={markdownComponents}
            labels={copy}
            onCopy={onCopy}
            renderText={renderText}
            message={message}
          />;
        }
        if (part.type === 'tool') return <div key={part.toolCallId}>{renderTool ? renderTool(part) : <BotToolCall part={part} labels={copy} />}</div>;
        if (part.type === 'question') {
          const record = renderQuestionRecord?.(part, message);
          if (record !== undefined) return <Fragment key={part.questionId}>{record}</Fragment>;
          return <QuestionCard key={part.questionId} part={part} message={message} labels={copy} onAnswer={onAnswerQuestion} />;
        }
        if (part.type === 'connector') return renderConnector
          ? <div key={part.card.id}>{renderConnector(part.card)}</div>
          : <ConnectorCard key={part.card.actionId ?? part.card.id} card={part.card} message={message} labels={copy}
            onAuthorizeConnector={onAuthorizeConnector} onFinishConnector={onFinishConnector} onLoadConnectorAction={onLoadConnectorAction}
            onSubmitConnectorSecrets={onSubmitConnectorSecrets} onCopyConnectorCode={onCopyConnectorCode ?? onCopy} />;
        if (renderAttachments) {
          if (isAttachment(message.parts[index - 1])) return null;
          const attachments = [part];
          for (let i = index + 1; i < message.parts.length; i++) {
            const next = message.parts[i];
            if (!isAttachment(next)) break;
            attachments.push(next);
          }
          return <Fragment key={index}>{renderAttachments(attachments)}</Fragment>;
        }
        return <div className="bot-message-attachment" key={index}>{renderAttachment ? renderAttachment(part) : <FileCard part={part} message={message} labels={copy} onDownloadFile={onDownloadFile} peekMediaPreview={peekMediaPreview} onLoadMediaPreview={onLoadMediaPreview} onOpenMediaUrl={onOpenMediaUrl} />}</div>;
      })}</>;
}

import { createContext, useContext, useId, useRef, useState } from 'react';
import { useBrowserLayoutEffect } from './use-browser-layout-effect.js';
import type { ReactNode } from 'react';
import { getBotClipboardFiles } from '../core/text-attachments.js';
import { stageFiles } from './draft.js';
import type { BotSuggestion } from '../core/types.js';
import { BotFileDropOverlay, useBotFileDropZone } from './file-drop.js';
import { Icon } from './icons.js';
import { uiLabels } from './types.js';
import type { BotComposerAttachment, BotUILabels } from './types.js';

export interface BotComposerProps {
  value: string;
  onValueChange: (value: string) => void;
  onSubmit: () => void | Promise<void>;
  onStop?: () => void | Promise<void>;
  onAttach?: () => void;
  onDropFiles?: (files: File[]) => void;
  onRemoveAttachment?: (id: string) => void;
  attachments?: readonly BotComposerAttachment[];
  suggestions?: readonly BotSuggestion[];
  onSelectSuggestion?: (suggestion: BotSuggestion) => void | Promise<void>;
  onDismissSuggestions?: () => void;
  /** Allow clicking Send while attachments are uploading; Send enters a loading state while `onSubmit` awaits upload completion. */
  allowSubmitWhileUploading?: boolean;
  running?: boolean;
  sending?: boolean;
  disabled?: boolean;
  submitOnEnter?: boolean;
  labels?: Partial<BotUILabels>;
  footer?: ReactNode;
}

// Bound chats own the outer drop zone. Reuse its handler for paste without nesting drop targets.
export const ChatFileHandler = createContext<BotComposerProps['onDropFiles']>(undefined);

const suggestionIconName = {
  send: 'arrow',
  prefill: 'edit',
  upload: 'upload',
} as const;

export function BotComposer({
  value, onValueChange, onSubmit, onStop, onAttach, onDropFiles, onRemoveAttachment, attachments = [],
  suggestions = [], onSelectSuggestion, onDismissSuggestions,
  allowSubmitWhileUploading = false, running = false, sending = false, disabled = false,
  submitOnEnter = true, labels, footer,
}: BotComposerProps) {
  const copy = uiLabels(labels);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const inheritedFiles = useContext(ChatFileHandler);
  const onPasteFiles = onDropFiles ?? inheritedFiles;
  const composing = useRef(false);
  const lock = useRef(false);
  const alive = useRef(true);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState(false);
  const id = useId();
  const busy = sending || pending;
  const fileDropZone = useBotFileDropZone({
    disabled: disabled || busy,
    onDropFiles,
  });
  const blockedAttachment = allowSubmitWhileUploading
    ? attachments.some(file => file.status === 'failed')
    : attachments.some(file => file.status !== 'ready');
  const canSend = !disabled && !busy && !running && !blockedAttachment && (!!value.trim() || attachments.length > 0);
  const showSuggestions = suggestions.length > 0 && !value && attachments.length === 0 && !disabled && !busy && !running;
  const sendingLabel = copy.sending || copy.send;
  useBrowserLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useBrowserLayoutEffect(() => {
    const node = textarea.current;
    if (node) { node.style.height = 'auto'; node.style.height = `${Math.min(node.scrollHeight, 200)}px`; }
  }, [value]);
  async function perform(action: (() => void | Promise<void>) | undefined) {
    if (!action || lock.current) return;
    lock.current = true; setPending(true); setFailure(false);
    try { await action(); }
    catch { if (alive.current) setFailure(true); }
    finally { lock.current = false; if (alive.current) setPending(false); }
  }
  function handleSuggestionClick(suggestion: BotSuggestion) {
    if (onSelectSuggestion) {
      void perform(async () => {
        await onSelectSuggestion(suggestion);
        if (suggestion.action !== 'send') textarea.current?.focus();
      });
      return;
    }
    onValueChange(suggestion.text);
    if (suggestion.action === 'upload') onAttach?.();
    textarea.current?.focus();
  }
  return <form className="bot-composer" aria-label={copy.composer} onSubmit={event => { event.preventDefault(); if (canSend) void perform(onSubmit); }}>
    {failure && <p className="bot-inline-error" role="alert">{copy.requestFailed}</p>}
    {showSuggestions && <div className="bot-suggestions" role="group" aria-label={copy.suggestions}>
      {suggestions.map(item => (
        <button
          key={item.label}
          type="button"
          className="bot-suggestion-chip"
          data-action={item.action}
          disabled={disabled || busy}
          onClick={() => handleSuggestionClick(item)}
        >
          <Icon name={suggestionIconName[item.action]} width="14" height="14" />
          <span>{item.label}</span>
        </button>
      ))}
      {onDismissSuggestions && (
        <button
          type="button"
          className="bot-icon-button bot-suggestion-dismiss"
          aria-label={copy.dismissSuggestions}
          title={copy.dismissSuggestions}
          onClick={() => {
            onDismissSuggestions();
            textarea.current?.focus();
          }}
        >
          <Icon name="close" width="14" height="14" />
        </button>
      )}
    </div>}
    <div
      className="bot-composer-surface"
      data-dragging={fileDropZone.isDragging ? 'true' : undefined}
      {...(onDropFiles ? fileDropZone.dropZoneProps : undefined)}
    >
      <BotFileDropOverlay active={fileDropZone.isDragging} label={copy.dropFiles} compact />
      {attachments.length > 0 && <ul className="bot-draft-files">{attachments.map(file => <li key={file.id} className="bot-draft-file" data-state={file.status}>
        <span className="bot-file-icon"><Icon name="file" /></span><span className="bot-draft-file-info"><strong>{file.name}</strong>
          {file.status !== 'ready' && <span role={file.status === 'failed' ? 'alert' : 'status'}>{file.status === 'uploading' ? copy.uploading : file.error || copy.uploadFailed}</span>}
          {file.status === 'ready' && file.size != null && <span>{file.size < 1024 ? `${file.size} B` : `${Math.ceil(file.size / 1024)} KB`}</span>}
        </span>{onRemoveAttachment && <button className="bot-icon-button" type="button" disabled={busy} aria-label={copy.removeAttachment(file.name)} onClick={() => onRemoveAttachment(file.id)}><Icon name="close" width="14" height="14" /></button>}
      </li>)}</ul>}
      <label className="bot-sr-only" htmlFor={id}>{copy.composer}</label>
      <textarea ref={textarea} id={id} value={value} placeholder={copy.placeholder} disabled={disabled} rows={2}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onPaste={event => {
          if (event.defaultPrevented || disabled || busy || !onPasteFiles) return;
          const files = getBotClipboardFiles(event.clipboardData, composing.current);
          if (files.length && stageFiles(onPasteFiles, files) !== false) event.preventDefault();
        }}
        onChange={event => onValueChange(event.target.value)} onKeyDown={event => {
          if (submitOnEnter && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault(); if (canSend) void perform(onSubmit);
          }
        }} />
      <div className="bot-composer-toolbar"><div>{onAttach && <button className="bot-icon-button" type="button" aria-label={copy.attach} title={copy.attach} disabled={disabled || busy} onClick={onAttach}><Icon name="plus" /></button>}</div>
        {running && onStop ? <button className="bot-send-button" type="button" aria-label={copy.stop} title={copy.stop} disabled={busy} onClick={() => void perform(onStop)}><Icon name="stop" width="16" height="16" /></button>
          : <button className="bot-send-button" type="submit" aria-label={busy ? sendingLabel : copy.send} title={busy ? sendingLabel : copy.send} aria-busy={busy || undefined} disabled={!canSend}>
            {busy ? <Icon name="spinner" className="bot-spin" /> : <Icon name="arrow" />}
          </button>}
      </div>
    </div>{footer && <div className="bot-composer-footer">{footer}</div>}
  </form>;
}

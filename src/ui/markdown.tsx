import { Children, isValidElement, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Markdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Icon } from './icons.js';
import { uiLabels } from './types.js';
import type { BotCopyHandler, BotUILabels } from './types.js';

export function CopyButton({ text, onCopy, labels }: { text: string; onCopy: BotCopyHandler; labels?: Partial<BotUILabels> }) {
  const copy = uiLabels(labels);
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const alive = useRef(true);
  const currentText = useRef(text);
  currentText.current = text;
  const request = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { setState('idle'); }, [text]);
  const label = state === 'copied' ? copy.copied : state === 'failed' ? copy.copyFailed : copy.copy;
  return <button type="button" className="bot-copy bot-quiet-button" aria-label={label} title={label} onClick={async () => {
    const id = ++request.current;
    const active = () => alive.current && currentText.current === text && request.current === id;
    try { await onCopy(text); if (active()) setState('copied'); }
    catch { if (active()) setState('failed'); }
  }}><Icon name={state === 'copied' ? 'check' : 'copy'} /><span>{label}</span></button>;
}

export interface BotMarkdownProps {
  text: string;
  streaming?: boolean;
  components?: Components;
  onCopy?: BotCopyHandler;
  labels?: Partial<BotUILabels>;
}

export function BotMarkdown({ text, streaming, components, onCopy, labels }: BotMarkdownProps) {
  const copy = uiLabels(labels);
  const defaults = useMemo<Components>(() => ({
    pre({ children }) {
      const code = Children.toArray(children).find(isValidElement);
      const props = code?.props as { className?: string; children?: ReactNode } | undefined;
      const language = /language-([\w-]+)/.exec(props?.className ?? '')?.[1];
      const value = typeof props?.children === 'string' ? props.children : undefined;
      return <div className="bot-codeblock"><div className="bot-codebar"><span>{language || copy.code}</span>
        {onCopy && value !== undefined && <CopyButton text={value} onCopy={onCopy} labels={copy} />}
      </div><pre>{children}</pre></div>;
    },
    a({ node: _node, ...props }) { return <a {...props} rel="noopener noreferrer" />; },
    table({ node: _node, ...props }) { return <div className="bot-table-scroll" tabIndex={0}><table {...props} /></div>; },
    img({ node: _node, ...props }) { return <img {...props} loading="lazy" />; },
  }), [onCopy, copy.code, copy.copy, copy.copied, copy.copyFailed]);
  return <div className="bot-markdown" data-streaming={streaming ? 'true' : undefined}><Markdown remarkPlugins={[remarkGfm]} skipHtml components={{ ...defaults, ...components }}>{text}</Markdown></div>;
}

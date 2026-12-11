import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useBrowserLayoutEffect } from './use-browser-layout-effect.js';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react';
import type { BotMessageAnchor } from '../core/types.js';
import { Icon } from './icons.js';
import { uiLabels } from './types.js';
import type { BotUILabels } from './types.js';

const TICK_PITCH = 8;
const FISHEYE_RADIUS = 3.8;
const LEAVE_GRACE_MS = 90;

export interface BotAnchorContextValue {
  anchors: readonly BotMessageAnchor[];
  activeAnchorId?: string;
  loadingAnchorId?: string;
  onSelectAnchor: (anchorId: string) => void;
  labels: BotUILabels;
  register: () => () => void;
}

export const BotAnchorContext = createContext<BotAnchorContextValue | null>(null);

export interface BotAnchorsProps {
  /** Override anchors when using BotAnchors standalone outside BotChat / BotMessageList. */
  anchors?: readonly BotMessageAnchor[];
  activeAnchorId?: string;
  loadingAnchorId?: string;
  onSelectAnchor?: (anchorId: string) => void;
  labels?: Partial<BotUILabels>;
  /** Desktop rail side within the message timeline (default: 'left'). */
  placement?: 'left' | 'right';
  /** Class name on the desktop anchor layer container. */
  className?: string;
  /** Inline style or CSS custom properties (e.g. --bot-anchor-tick-hover-color) on the desktop layer. */
  style?: CSSProperties;
  railClassName?: string;
  tickClassName?: string;
  previewClassName?: string;
  triggerClassName?: string;
  sheetClassName?: string;
  /** Custom content renderer for the floating preview capsule. */
  renderPreview?: (anchor: BotMessageAnchor, index: number) => ReactNode;
}

export type BotAnchorRailProps = BotAnchorsProps;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function resolvePreview(anchor: BotMessageAnchor, fallbackAttachment: string): string {
  return anchor.preview || anchor.attachmentName || fallbackAttachment;
}

function joinClass(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base;
}

export function BotAnchors({
  anchors: propAnchors,
  activeAnchorId: propActiveAnchorId,
  loadingAnchorId: propLoadingAnchorId,
  onSelectAnchor: propOnSelectAnchor,
  labels: propLabels,
  placement = 'left',
  className,
  style,
  railClassName,
  tickClassName,
  previewClassName,
  triggerClassName,
  sheetClassName,
  renderPreview,
}: BotAnchorsProps) {
  const context = useContext(BotAnchorContext);
  const register = propAnchors === undefined ? context?.register : undefined;
  useBrowserLayoutEffect(() => register?.(), [register]);

  const anchors = propAnchors ?? context?.anchors ?? [];
  const activeAnchorId = propActiveAnchorId ?? context?.activeAnchorId;
  const loadingAnchorId = propLoadingAnchorId ?? context?.loadingAnchorId;
  const onSelectAnchor = propOnSelectAnchor ?? context?.onSelectAnchor;
  const copy = uiLabels(propLabels ?? context?.labels);

  const layerRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sheetListRef = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [hoverState, setHoverState] = useState<{ floatIndex: number; previewTop: number } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const activeIndex = activeAnchorId ? anchors.findIndex(anchor => anchor.id === activeAnchorId) : -1;

  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  }, []);

  useEffect(() => {
    if (hoverState || activeIndex < 0) return;
    const list = listRef.current;
    if (!list || list.scrollHeight <= list.clientHeight) return;
    const ratio = anchors.length > 1 ? activeIndex / (anchors.length - 1) : 0;
    list.scrollTop = ratio * (list.scrollHeight - list.clientHeight);
  }, [activeIndex, anchors.length, hoverState]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    const activeNode = sheetListRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeNode?.scrollIntoView?.({ block: 'nearest' });
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  if (!onSelectAnchor || anchors.length < 2) return null;

  const clearLeaveTimer = () => {
    if (leaveTimer.current) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const scheduleLeave = () => {
    clearLeaveTimer();
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null;
      setHoverState(null);
    }, LEAVE_GRACE_MS);
  };

  const computePreviewTop = (targetButton?: HTMLElement | null, fallbackY?: number): number => {
    const layerRect = layerRef.current?.getBoundingClientRect();
    if (!layerRect || layerRect.height <= 0) return 12;
    const centerY = targetButton
      ? targetButton.getBoundingClientRect().top + targetButton.getBoundingClientRect().height / 2 - layerRect.top
      : (fallbackY ?? layerRect.top + 28) - layerRect.top;
    return clamp(centerY - 19, 10, Math.max(10, layerRect.height - 48));
  };

  const updateFromPointer = (clientY: number) => {
    clearLeaveTimer();
    const list = listRef.current;
    const rail = railRef.current;
    if (!list || !rail) return;
    const listRect = list.getBoundingClientRect();
    if (listRect.height <= 0) return;

    let floatIndex: number;
    if (list.scrollHeight > list.clientHeight + 1) {
      const ratio = clamp((clientY - listRect.top) / listRect.height, 0, 1);
      list.scrollTop = ratio * (list.scrollHeight - list.clientHeight);
      floatIndex = ratio * (anchors.length - 1);
    } else {
      floatIndex = clamp((clientY - listRect.top) / TICK_PITCH - 0.5, 0, anchors.length - 1);
    }
    const nearestIdx = clamp(Math.round(floatIndex), 0, anchors.length - 1);
    const btn = list.querySelector<HTMLElement>(`[data-anchor-index="${nearestIdx}"]`);
    setHoverState({
      floatIndex,
      previewTop: computePreviewTop(btn, clientY),
    });
  };

  const focusIndex = (index: number, button?: HTMLElement | null) => {
    clearLeaveTimer();
    const clamped = clamp(index, 0, anchors.length - 1);
    const target = button ?? listRef.current?.querySelector<HTMLElement>(`[data-anchor-index="${clamped}"]`);
    setHoverState({
      floatIndex: clamped,
      previewTop: computePreviewTop(target),
    });
  };

  const handleRailPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    updateFromPointer(event.clientY);
  };

  const handleTickKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = -1;
    if (event.key === 'ArrowDown') next = Math.min(anchors.length - 1, index + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = anchors.length - 1;
    else if (event.key === 'Escape') {
      setHoverState(null);
      event.currentTarget.blur();
      return;
    }
    if (next >= 0 && next !== index) {
      event.preventDefault();
      const btn = listRef.current?.querySelector<HTMLButtonElement>(`[data-anchor-index="${next}"]`);
      btn?.focus();
      focusIndex(next, btn);
    }
  };

  const hoveredIndex = hoverState !== null ? clamp(Math.round(hoverState.floatIndex), 0, anchors.length - 1) : -1;
  const hoveredAnchor = hoveredIndex >= 0 ? anchors[hoveredIndex] : undefined;
  const hoveredPreview = hoveredAnchor ? resolvePreview(hoveredAnchor, copy.attachment) : '';

  return <>
    <nav
      ref={layerRef}
      className={joinClass('bot-anchor-layer', className)}
      data-placement={placement}
      style={style}
      aria-label={copy.anchors}
    >
      <div
        ref={railRef}
        className={joinClass('bot-anchor-rail', railClassName)}
        onPointerEnter={handleRailPointerMove}
        onPointerMove={handleRailPointerMove}
        onPointerLeave={scheduleLeave}
      >
        <div ref={listRef} className="bot-anchor-list">
          {anchors.map((anchor, index) => {
            const preview = resolvePreview(anchor, copy.attachment);
            const isActive = anchor.id === activeAnchorId;
            const isHovered = index === hoveredIndex;
            let scale = isActive ? 2.15 : 1;
            if (hoverState !== null) {
              const distance = Math.abs(index - hoverState.floatIndex);
              if (distance < FISHEYE_RADIUS) {
                const factor = 0.5 * (1 + Math.cos((Math.PI * distance) / FISHEYE_RADIUS));
                scale = 1 + 3 * factor;
              } else {
                scale = isActive ? 1.5 : 1;
              }
            }
            return <button
              key={anchor.id}
              type="button"
              className="bot-anchor-item"
              data-anchor-index={index}
              data-active={isActive || undefined}
              data-hovered={isHovered || undefined}
              aria-label={copy.jumpToMessage(preview)}
              aria-current={isActive ? 'location' : undefined}
              onMouseEnter={event => {
                const listRect = listRef.current?.getBoundingClientRect();
                if (!listRect || listRect.height <= 0) focusIndex(index, event.currentTarget);
              }}
              onFocus={event => focusIndex(index, event.currentTarget)}
              onBlur={scheduleLeave}
              onKeyDown={event => handleTickKeyDown(event, index)}
              onClick={() => onSelectAnchor(anchor.id)}
            >
              <span
                className={joinClass('bot-anchor-tick', tickClassName)}
                style={{ transform: `scaleX(${scale.toFixed(3)})` }}
              />
            </button>;
          })}
        </div>
      </div>
      {hoveredAnchor && hoverState && <button
        type="button"
        className={joinClass('bot-anchor-preview', previewClassName)}
        style={{ top: `${hoverState.previewTop}px` }}
        onPointerEnter={clearLeaveTimer}
        onPointerLeave={scheduleLeave}
        onClick={() => onSelectAnchor(hoveredAnchor.id)}
      >
        {renderPreview ? renderPreview(hoveredAnchor, hoveredIndex) : <>
          {loadingAnchorId === hoveredAnchor.id
            ? <span className="bot-progress-dot" aria-hidden="true" />
            : <Icon name="clock" className="bot-anchor-preview-icon" width="15" height="15" />}
          <span className="bot-anchor-preview-text">{hoveredPreview}</span>
        </>}
      </button>}
    </nav>

    <button
      type="button"
      className={joinClass('bot-anchor-trigger', triggerClassName)}
      style={style}
      aria-label={copy.anchors}
      aria-expanded={drawerOpen}
      onClick={() => setDrawerOpen(open => !open)}
    >
      <Icon name="toc" width="14" height="14" />
      <span>{activeIndex >= 0 ? `${activeIndex + 1}/${anchors.length}` : anchors.length}</span>
    </button>

    {drawerOpen && <div className="bot-anchor-sheet-root">
      <div className="bot-anchor-backdrop" aria-hidden="true" onClick={() => setDrawerOpen(false)} />
      <div className={joinClass('bot-anchor-sheet', sheetClassName)} role="dialog" aria-modal="true" aria-label={copy.anchors}>
        <div className="bot-anchor-sheet-header">
          <strong>{copy.anchors}</strong>
          <button
            type="button"
            className="bot-icon-button"
            aria-label={copy.closeAnchors}
            onClick={() => setDrawerOpen(false)}
          >
            <Icon name="close" width="15" height="15" />
          </button>
        </div>
        <div ref={sheetListRef} className="bot-anchor-sheet-list">
          {anchors.map((anchor, index) => {
            const preview = resolvePreview(anchor, copy.attachment);
            const isActive = anchor.id === activeAnchorId;
            return <button
              key={anchor.id}
              type="button"
              className="bot-anchor-sheet-item"
              data-active={isActive || undefined}
              aria-current={isActive ? 'location' : undefined}
              onClick={() => {
                setDrawerOpen(false);
                onSelectAnchor(anchor.id);
              }}
            >
              <span className="bot-anchor-sheet-index">{index + 1}</span>
              <span className="bot-anchor-sheet-text">{preview}</span>
              {loadingAnchorId === anchor.id && <span className="bot-progress-dot" aria-hidden="true" />}
            </button>;
          })}
        </div>
      </div>
    </div>}
  </>;
}

export const BotAnchorRail = BotAnchors;

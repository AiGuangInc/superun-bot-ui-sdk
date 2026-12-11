import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';

interface FileSystemEntryLike {
  isFile?: boolean;
  isDirectory?: boolean;
  name?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: FileSystemEntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
}

interface DataTransferItemWithEntry {
  webkitGetAsEntry?: () => FileSystemEntryLike | null;
}

export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  const types = dataTransfer.types;
  if (types && Array.from(types).includes('Files')) return true;
  if (dataTransfer.items && Array.from(dataTransfer.items).some(item => item.kind === 'file')) return true;
  return (dataTransfer.files?.length ?? 0) > 0;
}

function attachRelativePath(file: File, relativePath: string): File {
  if (!relativePath || file.webkitRelativePath === relativePath) return file;
  try {
    Object.defineProperty(file, 'webkitRelativePath', {
      value: relativePath,
      configurable: true,
    });
  } catch {
    // Fallback to native file if webkitRelativePath cannot be redefined.
  }
  return file;
}

function readAllDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  return new Promise(resolve => {
    const reader = entry.createReader?.();
    if (!reader) {
      resolve([]);
      return;
    }
    const collected: FileSystemEntryLike[] = [];
    const readBatch = () => {
      reader.readEntries(
        batch => {
          if (!batch.length) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readBatch();
        },
        () => resolve(collected),
      );
    };
    readBatch();
  });
}

async function readEntryFiles(entry: FileSystemEntryLike, parentPath: string): Promise<File[]> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File | null>(resolve => {
      entry.file!(
        value => resolve(value),
        () => resolve(null),
      );
    });
    if (!file) return [];
    const relativePath = parentPath ? `${parentPath}/${file.name}` : '';
    return [relativePath ? attachRelativePath(file, relativePath) : file];
  }
  if (entry.isDirectory && entry.createReader) {
    const dirName = entry.name?.trim();
    const nextParent = parentPath && dirName ? `${parentPath}/${dirName}` : dirName || parentPath;
    const children = await readAllDirectoryEntries(entry);
    const nested = await Promise.all(children.map(child => readEntryFiles(child, nextParent)));
    return nested.flat();
  }
  return [];
}

function snapshotEntries(dataTransfer: DataTransfer): FileSystemEntryLike[] {
  if (!dataTransfer.items?.length) return [];
  const entries: FileSystemEntryLike[] = [];
  for (const rawItem of Array.from(dataTransfer.items)) {
    const item = rawItem as DataTransferItemWithEntry;
    if (typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

export function extractDroppedFiles(
  dataTransfer: DataTransfer,
  options?: { allowDirectories?: boolean },
): File[] | Promise<File[]> {
  const allowDirectories = Boolean(options?.allowDirectories);
  const fallbackFiles = Array.from(dataTransfer.files ?? []);
  const entries = snapshotEntries(dataTransfer);
  if (!entries.length) return fallbackFiles;

  const hasDirectory = entries.some(entry => Boolean(entry.isDirectory));
  if (!hasDirectory) return fallbackFiles;

  if (allowDirectories) {
    return Promise.all(entries.map(entry => readEntryFiles(entry, ''))).then(groups => groups.flat());
  }

  const fileEntries = entries.filter(entry => entry.isFile && !entry.isDirectory);
  if (!fileEntries.length) return [];
  return Promise.all(fileEntries.map(entry => readEntryFiles(entry, ''))).then(groups => groups.flat());
}

export interface UseBotFileDropZoneOptions {
  disabled?: boolean;
  multiple?: boolean;
  allowDirectories?: boolean;
  onDropFiles?: (files: File[]) => void;
}

export interface BotFileDropZoneProps {
  onDragEnter: (event: DragEvent<HTMLElement>) => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}

export interface BotFileDropZoneState {
  isDragging: boolean;
  dropZoneProps: BotFileDropZoneProps;
}

export function useBotFileDropZone({
  disabled = false,
  multiple = true,
  allowDirectories = false,
  onDropFiles,
}: UseBotFileDropZoneOptions): BotFileDropZoneState {
  const active = Boolean(onDropFiles) && !disabled;
  const [isDragging, setIsDragging] = useState(false);
  const isDraggingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const onDropRef = useRef(onDropFiles);
  onDropRef.current = onDropFiles;

  const resetDragging = () => {
    dragDepthRef.current = 0;
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      setIsDragging(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) resetDragging();
  }, [active]);

  useEffect(() => {
    if (!isDragging || typeof window === 'undefined') return;
    const handleWindowReset = () => resetDragging();
    window.addEventListener('dragend', handleWindowReset);
    window.addEventListener('drop', handleWindowReset);
    return () => {
      window.removeEventListener('dragend', handleWindowReset);
      window.removeEventListener('drop', handleWindowReset);
    };
  }, [isDragging]);

  const deliver = (files: File[]) => {
    if (!mountedRef.current || !files.length || !onDropRef.current) return;
    onDropRef.current(multiple ? files : [files[0]!]);
  };

  const dropZoneProps: BotFileDropZoneProps = {
    onDragEnter(event) {
      if (!onDropRef.current || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (!active) return;
      dragDepthRef.current += 1;
      if (!isDraggingRef.current) {
        isDraggingRef.current = true;
        setIsDragging(true);
      }
    },
    onDragOver(event) {
      if (!onDropRef.current || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      try {
        event.dataTransfer.dropEffect = active ? 'copy' : 'none';
      } catch {
        // Ignore read-only dropEffect in synthetic events.
      }
      if (active && !isDraggingRef.current) {
        isDraggingRef.current = true;
        setIsDragging(true);
      }
    },
    onDragLeave() {
      if (!isDraggingRef.current) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        isDraggingRef.current = false;
        setIsDragging(false);
      }
    },
    onDrop(event) {
      if (!onDropRef.current || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      resetDragging();
      if (!active) return;
      const extracted = extractDroppedFiles(event.dataTransfer, { allowDirectories });
      if (extracted instanceof Promise) {
        void extracted.then(deliver);
      } else {
        deliver(extracted);
      }
    },
  };

  return { isDragging, dropZoneProps };
}

export interface BotFileDropOverlayProps {
  active: boolean;
  label: string;
  compact?: boolean;
  className?: string;
}

export function BotFileDropOverlay({ active, label, compact = false, className = '' }: BotFileDropOverlayProps) {
  if (!active) return null;
  return (
    <div
      className={`bot-drop-overlay${compact ? ' bot-drop-overlay--compact' : ''}${className ? ` ${className}` : ''}`}
      data-bot-drop-overlay=""
      aria-hidden="true"
    >
      <div className="bot-drop-overlay-inner">
        <svg
          width={compact ? 16 : 22}
          height={compact ? 16 : 22}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <span>{label}</span>
      </div>
    </div>
  );
}

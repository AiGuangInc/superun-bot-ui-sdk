// Keep draft contents out of events, serialized attachment metadata and ordinary user files.
const originals = new WeakMap<File, string>();

/** The browser composer counts UTF-16 code units, including spaces and line breaks. */
export function createBotTextAttachment(text: string): File | undefined {
  if (text.length < 5_000 || !text.trim() || typeof File === 'undefined') return;
  const file = new File([text], 'pasted.txt', { type: 'text/plain' });
  originals.set(file, text);
  return file;
}

/** Only files created by this composer carry editable draft text. */
export function getBotAttachmentText(file: File): string | undefined {
  return originals.get(file);
}

/** Empty means leave the paste to the browser. A file clipboard can also carry a text representation. */
export function getBotClipboardFiles(clipboard: DataTransfer, composing = false): File[] {
  const files = Array.from(clipboard.files ?? []);
  if (files.length) return files;
  const items = Array.from(clipboard.items ?? []).filter(item => item.kind === 'file');
  if (items.length) return items.flatMap(item => item.getAsFile() ?? []);
  if (composing) return [];
  const file = createBotTextAttachment(clipboard.getData('text/plain'));
  return file ? [file] : [];
}

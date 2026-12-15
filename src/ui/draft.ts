import type { BotAttachmentPrepareResult } from '../core/attachments.js';
import { createBotTextAttachment } from '../core/text-attachments.js';
import type { BotComposerAttachment } from './types.js';

// Existing drop handlers may return queue.add(), a boolean, or nothing.
export function stageFiles(add: (files: File[]) => void, files: File[]): boolean | undefined {
  const result: unknown = add(files);
  if (result && typeof result === 'object' && 'accepted' in result) return result.accepted === true;
  return typeof result === 'boolean' ? result : undefined;
}

export function readyChatDraft(text: string, attachments: readonly BotComposerAttachment[]) {
  const ready = attachments.filter(item => item.status === 'ready');
  return { text, ids: ready.map(item => item.id), attachments: ready.map(item => item.attachment) };
}

export async function prepareChatDraft(
  text: string,
  add: ((files: File[]) => void) | undefined,
  prepare: () => Promise<BotAttachmentPrepareResult>,
  clearText: () => void,
) {
  const file = add && createBotTextAttachment(text);
  const accepted = file && add ? stageFiles(add, [file]) : undefined;
  if (accepted === false) return;
  // An explicit acceptance transfers the draft to the queue even if uploading fails.
  if (accepted) clearText();
  const prepared = await prepare();
  if (prepared.status !== 'ready') return;
  if (file) {
    if (!prepared.items.some(item => item.file === file)) return;
    // A legacy void callback gives no proof of acceptance until preparation completes.
    if (!accepted) clearText();
  }
  return { text: file ? '' : text, ids: prepared.ids, attachments: prepared.attachments };
}

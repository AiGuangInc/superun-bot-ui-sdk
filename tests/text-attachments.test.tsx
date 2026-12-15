// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import {
  createBotAttachmentQueue, createBotClient, createBotTextAttachment, getBotAttachmentText, getBotClipboardFiles,
} from '../src/core/index.js';
import { BotProvider, useBotAttachments } from '../src/react/index.js';
import { BotChat, BotGroupChat, BotGroupMemberChat } from '../src/ui/index.js';
import { deferred, liveStream, stubTransport } from './fixtures.js';

afterEach(cleanup);
const body = '  ' + '🌿'.repeat(2498) + '\r\n';
const clipboard = (text: string, files: File[] = [], items: Partial<DataTransferItem>[] = []) =>
  ({ files, items, getData: () => text } as unknown as DataTransfer);

describe('text attachments', () => {
  it('counts UTF-16 units without trimming the stored text and keeps ordinary files distinct', async () => {
    expect(body).toHaveLength(5000);
    expect(createBotTextAttachment(body.slice(1))).toBeUndefined();
    expect(createBotTextAttachment(' '.repeat(5000))).toBeUndefined();
    const file = createBotTextAttachment(body)!;
    expect([file.name, file.type, file.size]).toEqual(['pasted.txt', 'text/plain', new TextEncoder().encode(body).length]);
    expect(getBotAttachmentText(file)).toBe(body);
    expect(getBotAttachmentText(new File(['regular'], 'pasted.txt'))).toBeUndefined();
    const reader = new FileReader();
    const text = new Promise(resolve => { reader.onload = () => resolve(reader.result); });
    reader.readAsText(file);
    expect(await text).toBe(body);
  });

  it('prefers real files and does not consume text during composition or for unavailable file items', () => {
    const real = new File(['a'], 'example.pdf');
    const item = { kind: 'file', getAsFile: () => real };
    expect(getBotClipboardFiles(clipboard(body, [real], [item]))).toEqual([real]);
    expect(getBotClipboardFiles(clipboard(body, [], [item]))).toEqual([real]);
    expect(getBotClipboardFiles(clipboard(body, [], [{ ...item, getAsFile: () => null }]))).toEqual([]);
    expect(getBotClipboardFiles(clipboard(body), true)).toEqual([]);
    expect(getBotClipboardFiles(clipboard('short'))).toEqual([]);
    expect(getBotAttachmentText(getBotClipboardFiles(clipboard(body))[0]!)).toBe(body);
  });
});

type Mode = 'single' | 'group' | 'member';
async function setup(mode: Mode, maxCount?: number) {
  const upload = vi.fn(async (_file: File) => ({ file_id: 'long' }));
  const sendGroupMessage = vi.fn(async () => ({ message_id: 'msg-1', conversation_id: 'conv-1', delivery_status: 'accepted' as const, data: [] }));
  const transport = stubTransport({
    listGroupEvents: vi.fn(async () => ({ data: [], next_page: null })),
    openGroupStream: vi.fn(async () => liveStream().connection),
    sendGroupMessage,
  });
  const client = createBotClient({ transport });
  const add = vi.fn((_files: File[], _target?: string) => {});
  function Host() {
    const queue = useBotAttachments({ upload, maxCount });
    const props = {
      attachments: queue.composerAttachments,
      onDropFiles: (files: File[], target?: string) => { add(files, target); return queue.add(files); },
      onPrepareAttachments: queue.prepareForSend,
      onRemoveAttachment: queue.remove,
      onAttachmentsSent: queue.markSent,
    };
    return <BotProvider client={client} botId="bot-a">
      {mode === 'single' ? <BotChat {...props} conversationId="conversation-a" />
        : mode === 'group' ? <BotGroupChat {...props} groupId="grp-a" />
        : <BotGroupMemberChat {...props} groupId="grp-a" botId="bot-b" />}
      <button onClick={() => void queue.retry(queue.items[0]!.id)}>retry</button>
    </BotProvider>;
  }
  const view = render(<Host />);
  const input = view.getByRole('textbox') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  const send = mode === 'single' ? transport.sendMessage : sendGroupMessage;
  const payload = () => (vi.mocked(send).mock.calls[0] as unknown[])[mode === 'single' ? 2 : 1];
  return { view, input, upload, add, send, payload };
}

describe.each<Mode>(['single', 'group', 'member'])('%s composer', mode => {
  it('pastes into the queue without discarding a short draft or consuming IME input', async () => {
    const { input, upload, add, view, send, payload } = await setup(mode);
    fireEvent.change(input, { target: { value: 'check' } });
    fireEvent.compositionStart(input);
    expect(fireEvent.paste(input, { clipboardData: clipboard(body) })).toBe(true);
    fireEvent.compositionEnd(input);
    expect(upload).not.toHaveBeenCalled();
    expect(fireEvent.paste(input, { clipboardData: clipboard(body) })).toBe(false);
    expect(input.value).toBe('check');
    expect(add.mock.calls[0]?.[1]).toBe(mode === 'member' ? 'bot-b' : undefined);
    expect(getBotAttachmentText(upload.mock.calls[0]![0])).toBe(body);
    fireEvent.click(view.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(payload()).toMatchObject({ text: 'check', attachments: [{ file_id: 'long' }] });
    expect(upload).toHaveBeenCalledOnce();
  });

  it('converts an accumulated draft at submit, waits, and preserves edits made during upload', async () => {
    const { input, upload, send, payload } = await setup(mode);
    const result = deferred<{ file_id: string }>();
    upload.mockReturnValueOnce(result.promise);
    fireEvent.change(input, { target: { value: body + 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(upload).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'next draft' } });
    await act(async () => result.resolve({ file_id: 'long' }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(payload()).toMatchObject({ text: '', attachments: [{ file_id: 'long' }] });
    expect(input.value).toBe('next draft');
  });
});

it('preserves the draft on rejection and never sends unrelated attachments', async () => {
  const { input, upload, send } = await setup('single', 0);
  expect(fireEvent.paste(input, { clipboardData: clipboard(body) })).toBe(true);
  fireEvent.change(input, { target: { value: body + 'x' } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  expect(input.value).toBe(body.replace('\r\n', '\n') + 'x');
  expect(upload).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('keeps one card on failure and reuses it on explicit retry', async () => {
  const { input, upload, send, view, payload } = await setup('group');
  upload.mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(input, { target: { value: 'x'.repeat(5100) } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await view.findByText('Upload failed');
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe('');
  fireEvent.click(view.getByText('retry'));
  await waitFor(() => expect(view.queryByText('Upload failed')).toBeNull());
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[0]![0]).toBe(upload.mock.calls[1]![0]);
  expect(payload()).toEqual({ text: '', attachments: [{ file_id: 'long' }] });
});

it('leaves programmatic sends and hosts without attachment support unchanged', async () => {
  const transport = stubTransport();
  const client = createBotClient({ transport });
  const view = render(<BotProvider client={client} botId="bot-a"><BotChat conversationId="conversation-a" /></BotProvider>);
  const input = view.getByRole('textbox') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(fireEvent.paste(input, { clipboardData: clipboard(body) })).toBe(true);
  const text = 'y'.repeat(5200);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
  expect(vi.mocked(transport.sendMessage).mock.calls[0]?.[2]).toEqual({ text, attachments: [] });
});

it('does not clear or submit a long draft if a legacy handler silently drops it', async () => {
  const transport = stubTransport();
  const client = createBotClient({ transport });
  const queue = createBotAttachmentQueue({ upload: async () => ({ file_id: 'other' }) });
  queue.add([new File(['a'], 'other')]);
  const view = render(<BotProvider client={client} botId="bot-a">
    <BotChat conversationId="conversation-a" onDropFiles={() => {}} onPrepareAttachments={() => queue.prepareForSend()} />
  </BotProvider>);
  const input = view.getByRole('textbox') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  const text = 'z'.repeat(5000);
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  expect(input.value).toBe(text);
  expect(transport.sendMessage).not.toHaveBeenCalled();
  queue.dispose();
});

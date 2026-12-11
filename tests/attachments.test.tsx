// @vitest-environment jsdom
import { StrictMode, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { createBotAttachmentQueue, createBotClient } from '../src/core/index.js';
import type { BotAttachment, BotFile } from '../src/core/index.js';
import { BotProvider, useBotAttachments } from '../src/react/index.js';
import { BotChat, BotGroupChat } from '../src/ui/index.js';
import { deferred, liveStream, stubTransport } from './fixtures.js';

afterEach(cleanup);

describe('createBotAttachmentQueue', () => {
  it('starts uploading multiple files concurrently and resolves prepareForSend once all finish', async () => {
    const alpha = deferred<BotFile>();
    const beta = deferred<BotAttachment>();
    const upload = vi.fn((file: File) => file.name === 'alpha.pdf' ? alpha.promise : beta.promise);
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const queue = createBotAttachmentQueue({
      upload,
      maxCount: 10,
      createPreviewUrl: file => {
        if (!file.type.startsWith('image/')) return undefined;
        const url = `blob:${file.name}`;
        createdUrls.push(url);
        return url;
      },
      revokePreviewUrl: url => revokedUrls.push(url),
    });

    const added = queue.add([
      new File(['a'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['b'], 'beta.png', { type: 'image/png' }),
    ], { uploadScope: 'conv-1' });
    expect(added.accepted).toBe(true);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(queue.getSnapshot().uploading).toBe(true);
    expect(queue.getSnapshot().waiting).toBe(false);
    expect(createdUrls).toEqual(['blob:beta.png']);

    const preparing = queue.prepareForSend({ uploadScope: 'conv-1' });
    expect(queue.getSnapshot().waiting).toBe(true);

    // Resolve beta BEFORE alpha to verify fast-finishing items are not uploaded twice.
    beta.resolve({ file_id: 'file_beta' });
    await Promise.resolve();
    alpha.resolve({ id: 'file_alpha', filename: 'alpha.pdf', mime_type: 'application/pdf', size_bytes: 1 });

    const prepared = await preparing;
    expect(prepared.status).toBe('ready');
    expect(prepared.attachments).toEqual([{ file_id: 'file_alpha' }, { file_id: 'file_beta' }]);
    expect(queue.getSnapshot().waiting).toBe(false);
    expect(queue.getSnapshot().uploading).toBe(false);
    expect(upload).toHaveBeenCalledTimes(2);

    // A second prepareForSend while already ready reuses cached references without re-uploading.
    const cached = await queue.prepareForSend({ uploadScope: 'conv-1' });
    expect(cached.status).toBe('ready');
    expect(cached.attachments).toEqual([{ file_id: 'file_alpha' }, { file_id: 'file_beta' }]);
    expect(upload).toHaveBeenCalledTimes(2);

    queue.markSent(prepared.ids);
    expect(queue.getSnapshot().items).toHaveLength(0);
    expect(revokedUrls).toEqual(['blob:beta.png']);
    queue.dispose();
  });

  it('aborts removed uploads, keeps other files usable, and retries only failed files when requested', async () => {
    const signals = new Map<string, AbortSignal>();
    const first = deferred<BotAttachment>();
    const second = deferred<BotAttachment>();
    const upload = vi.fn((file: File, { signal }: { signal: AbortSignal }) => {
      signals.set(file.name, signal);
      if (file.name === 'first.pdf') return first.promise;
      if (file.name === 'second.pdf') {
        if (upload.mock.calls.filter(call => call[0].name === 'second.pdf').length === 1) {
          return second.promise;
        }
        return Promise.resolve({ file_id: 'file_second_retry' });
      }
      return new Promise<BotAttachment>(() => {});
    });

    const queue = createBotAttachmentQueue({ upload, createPreviewUrl: false });
    const res = queue.add([
      new File(['1'], 'first.pdf'),
      new File(['2'], 'second.pdf'),
      new File(['3'], 'removed.pdf'),
    ], { uploadScope: 'conv-1' });
    if (!res.accepted) throw new Error('Expected accepted');

    queue.remove(res.items[2]!.id);
    expect(signals.get('removed.pdf')?.aborted).toBe(true);

    const preparing = queue.prepareForSend({ uploadScope: 'conv-1' });
    first.resolve({ file_id: 'file_first' });
    second.reject(new Error('network down'));

    expect((await preparing).status).toBe('failed');
    expect(queue.getSnapshot().waiting).toBe(false);
    expect(queue.getSnapshot().hasFailed).toBe(true);

    // Without retryFailed, prepareForSend fails immediately.
    expect((await queue.prepareForSend({ uploadScope: 'conv-1' })).status).toBe('failed');
    expect(upload).toHaveBeenCalledTimes(3);

    // With retryFailed, only the failed file is retried; the ready file is reused.
    const retried = await queue.prepareForSend({ uploadScope: 'conv-1', retryFailed: true });
    expect(retried.status).toBe('ready');
    expect(retried.attachments).toEqual([{ file_id: 'file_first' }, { file_id: 'file_second_retry' }]);
    expect(upload).toHaveBeenCalledTimes(4);
    queue.dispose();
  });

  it('cancels waiting cleanly when prepareForSend signal aborts and enforces maxCount', async () => {
    const never = new Promise<BotAttachment>(() => {});
    const queue = createBotAttachmentQueue({ upload: vi.fn(() => never), maxCount: 2, createPreviewUrl: false });

    expect(queue.add([new File(['1'], '1.txt'), new File(['2'], '2.txt'), new File(['3'], '3.txt')])).toEqual({
      accepted: false,
      reason: 'limit',
    });
    expect(queue.add([new File(['1'], '1.txt')]).accepted).toBe(true);

    const waitAbort = new AbortController();
    const preparing = queue.prepareForSend({ signal: waitAbort.signal });
    expect(queue.getSnapshot().waiting).toBe(true);
    waitAbort.abort();
    expect((await preparing).status).toBe('aborted');
    expect(queue.getSnapshot().waiting).toBe(false);
    queue.dispose();
  });
});

describe('useBotAttachments with BotChat and BotGroupChat', () => {
  it('keeps Send clickable while uploading, shows loading state on click, and sends automatically once uploads finish', async () => {
    const alpha = deferred<BotFile>();
    const beta = deferred<BotFile>();
    const transport = stubTransport();
    const client = createBotClient({ transport });
    const upload = vi.fn((file: File) => file.name === 'alpha.pdf' ? alpha.promise : beta.promise);

    function Harness() {
      const inputRef = useRef<HTMLInputElement>(null);
      const attachments = useBotAttachments({ upload });
      return <>
        <input ref={inputRef} data-testid="picker" type="file" multiple onChange={e => {
          if (e.target.files?.length) attachments.add(e.target.files);
          e.target.value = '';
        }} />
        <BotProvider client={client} botId="bot-a">
          <BotChat
            conversationId="conversation-a"
            attachments={attachments.composerAttachments}
            onAttach={() => inputRef.current?.click()}
            onRemoveAttachment={attachments.remove}
            onPrepareAttachments={attachments.prepareForSend}
            onAttachmentsSent={attachments.markSent}
          />
        </BotProvider>
      </>;
    }

    const view = render(<StrictMode><Harness /></StrictMode>);
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));

    const picker = view.getByTestId('picker') as HTMLInputElement;
    fireEvent.change(picker, {
      target: { files: [new File(['a'], 'alpha.pdf'), new File(['b'], 'beta.txt')] },
    });
    expect(upload).toHaveBeenCalledTimes(2);

    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Review both files' } });
    const sendButton = view.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);

    // Clicking Send while uploads are in progress puts Send in loading state without transmitting yet.
    fireEvent.click(sendButton);
    await waitFor(() => {
      const busyButton = view.getByRole('button', { name: 'Sending…' }) as HTMLButtonElement;
      expect(busyButton.getAttribute('aria-busy')).toBe('true');
      expect(busyButton.disabled).toBe(true);
    });
    expect(transport.sendMessage).not.toHaveBeenCalled();

    // Resolving all uploads automatically sends text + both attachments and clears composer.
    await act(async () => {
      alpha.resolve({ id: 'file_alpha', filename: 'alpha.pdf', mime_type: 'application/pdf', size_bytes: 1 });
      beta.resolve({ id: 'file_beta', filename: 'beta.txt', mime_type: 'text/plain', size_bytes: 1 });
    });
    await waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
    expect(vi.mocked(transport.sendMessage).mock.calls[0]?.slice(0, 3)).toEqual([
      'bot-a',
      'conversation-a',
      { text: 'Review both files', attachments: [{ file_id: 'file_alpha' }, { file_id: 'file_beta' }] },
    ]);
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe(''));
    client.dispose();
  });

  it('cancels pending group send and keeps draft when an attachment fails while Send is loading', async () => {
    const failing = deferred<BotFile>();
    const transport = stubTransport({
      listGroupEvents: vi.fn(async () => ({ data: [], next_page: null })),
      openGroupStream: vi.fn(async () => liveStream().connection),
      sendGroupMessage: vi.fn(async () => ({ message_id: 'msg-1', conversation_id: 'conv-1', delivery_status: 'accepted' as const, data: [] })),
    });
    const client = createBotClient({ transport });

    function GroupHarness() {
      const inputRef = useRef<HTMLInputElement>(null);
      const attachments = useBotAttachments({ upload: () => failing.promise });
      return <>
        <input ref={inputRef} data-testid="group-picker" type="file" multiple onChange={e => {
          if (e.target.files?.length) attachments.add(e.target.files);
          e.target.value = '';
        }} />
        <BotProvider client={client}>
          <BotGroupChat
            groupId="grp-1"
            memberBotIds={['bot-a', 'bot-b']}
            attachments={attachments.composerAttachments}
            onAttach={() => inputRef.current?.click()}
            onRemoveAttachment={attachments.remove}
            onPrepareAttachments={attachments.prepareForSend}
            onAttachmentsSent={attachments.markSent}
          />
        </BotProvider>
      </>;
    }

    const view = render(<GroupHarness />);
    await waitFor(() => expect((view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(view.getByTestId('group-picker'), { target: { files: [new File(['x'], 'bad.pdf')] } });
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Keep my group draft' } });

    const sendButton = view.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => expect(view.getByRole('button', { name: 'Sending…' }).getAttribute('aria-busy')).toBe('true'));

    await act(async () => { failing.reject(new Error('upload failed')); });
    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('Upload failed'));
    expect(transport.sendGroupMessage).not.toHaveBeenCalled();
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep my group draft');
    client.dispose();
  });
});

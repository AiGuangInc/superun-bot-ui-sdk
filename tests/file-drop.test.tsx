// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotClient } from '../src/core/client.js';
import type { BotTransport } from '../src/core/types.js';
import { BotProvider } from '../src/react/index.js';
import {
  BotChat,
  BotComposer,
  BotFileDropOverlay,
  BotGroupChat,
  BotGroupMemberChat,
  botUIChinese,
  useBotFileDropZone,
} from '../src/ui/index.js';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function createDragEvent(type: string, dataTransfer: Partial<DataTransfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: DataTransfer };
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: [],
      files: [],
      items: [],
      dropEffect: 'none',
      ...dataTransfer,
    },
    configurable: true,
  });
  return event;
}

function makeReadyClient() {
  const closed = new Promise<void>(() => {});
  const noopConnection = async () => ({ close: () => {}, consume: () => closed });
  const transport: BotTransport = {
    prepare: vi.fn(async () => ({})),
    listConversations: vi.fn(async () => ({ data: [{ id: 'conv-1', botId: 'bot-1' }] })),
    createConversation: vi.fn(async () => ({ id: 'conv-1', botId: 'bot-1' })),
    getConversation: vi.fn(async () => ({ id: 'conv-1', botId: 'bot-1' })),
    listEvents: vi.fn(async () => ({ data: [], has_more: false })),
    listBotEvents: vi.fn(async () => ({ data: [], has_more: false })),
    sendMessage: vi.fn(async () => ({ data: [] })),
    interrupt: vi.fn(async () => ({ data: [] })),
    openBotStream: vi.fn(noopConnection),
    openEventStream: vi.fn(noopConnection),
    listGroupEvents: vi.fn(async () => ({ data: [], has_more: false })),
    openGroupStream: vi.fn(noopConnection),
    sendGroupMessage: vi.fn(async () => ({
      message_id: 'gm-1',
      conversation_id: 'conv-1',
      delivery_status: 'accepted' as const,
      data: [],
    })),
  };
  return createBotClient({ transport });
}

describe('useBotFileDropZone', () => {
  it('handles nested dragenter/dragleave without flickering and delivers dropped files', () => {
    const onDropFiles = vi.fn();
    function Zone() {
      const { isDragging, dropZoneProps } = useBotFileDropZone({ onDropFiles });
      return (
        <div className="bot-ui" data-testid="zone" data-dragging={isDragging ? 'true' : undefined} {...dropZoneProps}>
          <BotFileDropOverlay active={isDragging} label="Drop files" />
          <span data-testid="child">child</span>
        </div>
      );
    }

    const view = render(<Zone />);
    const zone = view.getByTestId('zone');
    const child = view.getByTestId('child');
    const file = new File(['hello'], 'report.pdf', { type: 'application/pdf' });

    act(() => {
      zone.dispatchEvent(createDragEvent('dragenter', { types: ['Files'] }));
    });
    expect(zone.dataset.dragging).toBe('true');
    expect(view.container.querySelector('[data-bot-drop-overlay]')).not.toBeNull();

    act(() => {
      child.dispatchEvent(createDragEvent('dragenter', { types: ['Files'] }));
      child.dispatchEvent(createDragEvent('dragleave', { types: ['Files'] }));
    });
    expect(zone.dataset.dragging).toBe('true');

    act(() => {
      zone.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(zone.dataset.dragging).toBeUndefined();
    expect(onDropFiles).toHaveBeenCalledWith([file]);
  });

  it('extracts nested directory files when allowDirectories is true and filters directories when false', async () => {
    const nestedFile = new File(['guide'], 'guide.md', { type: 'text/markdown' });
    const rootFile = new File(['note'], 'note.txt', { type: 'text/plain' });
    const makeItems = () => {
      let readOnce = false;
      const dirEntry = {
        isFile: false,
        isDirectory: true,
        name: 'docs',
        createReader: () => ({
          readEntries: (cb: (entries: unknown[]) => void) => {
            if (readOnce) {
              cb([]);
              return;
            }
            readOnce = true;
            cb([{ isFile: true, isDirectory: false, name: 'guide.md', file: (ok: (f: File) => void) => ok(nestedFile) }]);
          },
        }),
      };
      const fileEntry = {
        isFile: true,
        isDirectory: false,
        name: 'note.txt',
        file: (ok: (f: File) => void) => ok(rootFile),
      };
      return [
        { kind: 'file', webkitGetAsEntry: () => dirEntry },
        { kind: 'file', webkitGetAsEntry: () => fileEntry },
      ] as unknown as DataTransferItemList;
    };

    const onAllow = vi.fn();
    function Zone({ allowDirectories, cb }: { allowDirectories: boolean; cb: (files: File[]) => void }) {
      const { dropZoneProps } = useBotFileDropZone({ allowDirectories, onDropFiles: cb });
      return <div data-testid="zone" {...dropZoneProps} />;
    }

    const view = render(<Zone allowDirectories cb={onAllow} />);
    await act(async () => {
      view.getByTestId('zone').dispatchEvent(createDragEvent('drop', { types: ['Files'], items: makeItems() }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect((onAllow.mock.calls[0]![0] as File[])[0]!.webkitRelativePath).toBe('docs/guide.md');

    const onDeny = vi.fn();
    view.rerender(<Zone allowDirectories={false} cb={onDeny} />);
    await act(async () => {
      view.getByTestId('zone').dispatchEvent(createDragEvent('drop', { types: ['Files'], items: makeItems() }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect((onDeny.mock.calls[0]![0] as File[]).map(f => f.name)).toEqual(['note.txt']);
  });
});

describe('SDK chat & composer drag-and-drop', () => {
  it('delivers dropped files on BotComposer and respects disabled state', () => {
    const onDropFiles = vi.fn();
    const file = new File(['abc'], 'spec.txt', { type: 'text/plain' });
    const view = render(
      <div className="bot-ui">
        <BotComposer value="" onValueChange={() => {}} onSubmit={() => {}} onDropFiles={onDropFiles} labels={botUIChinese} />
      </div>,
    );
    const surface = view.container.querySelector<HTMLElement>('.bot-composer-surface')!;
    act(() => {
      surface.dispatchEvent(createDragEvent('dragenter', { types: ['Files'] }));
    });
    expect(surface.dataset.dragging).toBe('true');
    act(() => {
      surface.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(onDropFiles).toHaveBeenCalledWith([file]);

    onDropFiles.mockClear();
    view.rerender(
      <div className="bot-ui">
        <BotComposer value="" onValueChange={() => {}} onSubmit={() => {}} onDropFiles={onDropFiles} disabled labels={botUIChinese} />
      </div>,
    );
    act(() => {
      surface.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(onDropFiles).not.toHaveBeenCalled();
  });

  it('delivers dropped files on BotChat, BotGroupChat, and BotGroupMemberChat', async () => {
    const client = makeReadyClient();
    const file = new File(['data'], 'brief.pdf', { type: 'application/pdf' });
    const onChatDrop = vi.fn();

    const chatView = render(
      <BotProvider client={client} botId="bot-1">
        <BotChat conversationId="conv-1" onDropFiles={onChatDrop} labels={botUIChinese} />
      </BotProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const chatSection = chatView.container.querySelector<HTMLElement>('section.bot-chat')!;
    act(() => {
      chatSection.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(onChatDrop).toHaveBeenCalledWith([file]);
    chatView.unmount();

    const onGroupDrop = vi.fn();
    const groupView = render(
      <BotProvider client={client}>
        <BotGroupChat groupId="grp-1" memberBotIds={['bot-1', 'bot-2']} onDropFiles={onGroupDrop} labels={botUIChinese} />
      </BotProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const groupSection = groupView.container.querySelector<HTMLElement>('section.bot-chat')!;
    act(() => {
      groupSection.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(onGroupDrop).toHaveBeenCalledWith([file], undefined);
    groupView.unmount();

    const onMemberDrop = vi.fn();
    const memberView = render(
      <BotProvider client={client}>
        <BotGroupMemberChat groupId="grp-1" botId="bot-2" onDropFiles={onMemberDrop} labels={botUIChinese} />
      </BotProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const memberSection = memberView.container.querySelector<HTMLElement>('section.bot-chat')!;
    act(() => {
      memberSection.dispatchEvent(createDragEvent('drop', { types: ['Files'], files: [file] as unknown as FileList }));
    });
    expect(onMemberDrop).toHaveBeenCalledWith([file], 'bot-2');
    memberView.unmount();
    client.dispose();
  });
});

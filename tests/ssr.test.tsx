// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { BotAnchors, BotChatView, BotComposer } from '../src/ui/index.js';

// React 18 warns about this hook even when its callback never runs on the server.
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useLayoutEffect() { throw new Error('Unexpected layout hook during server rendering'); },
}));

it('renders the conversation, avatar, anchor slot and composer without a browser layout', () => {
  const html = renderToString(<BotChatView title="Demo" messages={[]}
    composer={<BotComposer value="" onValueChange={() => {}} onSubmit={() => {}} />}>
    <BotAnchors />
  </BotChatView>);
  expect(html).toContain('Demo');
  expect(html).toContain('data-bot-avatar="default"');
  expect(html).toContain('<textarea');
});

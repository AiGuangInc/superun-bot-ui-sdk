import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotClient, createBotHttpTransport } from '../src/core/index.js';

const origin = 'https://6080-instance.sandbox.example';
const view = { url: origin + '/vnc.html?token=view', viewerToken: 'view', expiresInSeconds: 3600 };
const control = { url: view.url + '#control=first', grant: 'first', claimWithinSeconds: 60, leaseSeconds: 60 };

function fixture() {
  const gateway = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(view));
  const transport = createBotHttpTransport({
    baseUrl: '/bot-runtime', credentials: 'include', headers: { Authorization: 'Bearer gateway-only' }, fetch: gateway,
  });
  const conversation = createBotClient({ transport }).botConversation('a/b', 'c/d', 'g/h');
  const sandbox = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', sandbox);
  return { gateway, sandbox, conversation };
}

afterEach(() => vi.unstubAllGlobals());

describe('conversation desktop', () => {
  it('retains the conversation scope and isolates sandbox requests from Gateway credentials', async () => {
    const { gateway, sandbox, conversation } = fixture();
    gateway.mockResolvedValueOnce(Response.json(control));
    const desktop = await conversation.openDesktop();
    expect(desktop.url).toBe(view.url);
    expect(desktop.webSocketUrl).toBe('wss://6080-instance.sandbox.example/websockify?token=view');
    const claim = await desktop.requestControl();
    expect(claim.url).toBe(control.url);
    expect(claim.webSocketUrl).toBe(desktop.webSocketUrl + '&grant=first');
    const path = '/bot-runtime/bots/a%2Fb/conversations/c%2Fd/desktop';
    expect(gateway.mock.calls.map(([url]) => url)).toEqual([path + '/access?group_id=g%2Fh', path + '/control?group_id=g%2Fh']);
    expect(gateway.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ viewerToken: 'view' }));
    expect(sandbox).not.toHaveBeenCalled();

    sandbox.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await claim.release();
    const [url, options] = sandbox.mock.calls[0]!;
    expect(String(url)).toBe(origin + '/release?token=view');
    expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    expect([...new Headers(options?.headers)]).toEqual([['x-desktop-grant', 'first']]);
  });

  it('observes server states across chunk boundaries; incomplete frames and heartbeats are ignored', async () => {
    const { sandbox, conversation } = fixture();
    const desktop = await conversation.openDesktop();
    const stream = new ReadableStream({ start(controller) {
      for (const part of ['data: bot\n\n: heartbeat\n\nda', 'ta: pending\r\n\r', '\ndata: human\n\ndata: returning\n\ndata: bot\n']) {
        controller.enqueue(new TextEncoder().encode(part));
      }
      controller.close();
    } });
    sandbox.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    const states: string[] = [];
    const signal = new AbortController().signal;
    await desktop.watchState(state => states.push(state), { signal });
    expect(states).toEqual(['bot', 'pending', 'human', 'returning']);
    const [url, init] = sandbox.mock.calls[0]!;
    expect(String(url)).toBe(origin + '/events?token=view');
    expect(init?.signal).toBe(signal);
    expect(init?.credentials).toBe('omit');
    expect([...new Headers(init?.headers)]).toEqual([['accept', 'text/event-stream']]);
  });

  it('cancels an open SSE body when the return-to-Bot callback aborts the subscription', async () => {
    const { sandbox, conversation } = fixture();
    const desktop = await conversation.openDesktop();
    const cancel = vi.fn();
    // No EOF: the server keeps serving the desktop after one viewer stops observing.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: human\n\ndata: bot\n\n'));
      },
      cancel,
    });
    sandbox.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    const stop = new AbortController();
    const states: string[] = [];
    await desktop.watchState(state => {
      states.push(state);
      if (state === 'bot') stop.abort();
    }, { signal: stop.signal });
    expect(states).toEqual(['human', 'bot']);
    expect(cancel).toHaveBeenCalledOnce();
    expect(sandbox).toHaveBeenCalledTimes(1);
  });

  it('ending an observation issues no writes and a lost release is never automatically repeated', async () => {
    const { gateway, sandbox, conversation } = fixture();
    gateway.mockResolvedValueOnce(Response.json(control));
    const desktop = await conversation.openDesktop();
    const abort = new AbortController();
    sandbox.mockImplementationOnce((_, init) => new Promise((_, reject) =>
      init!.signal!.addEventListener('abort', () => reject(new Error('request aborted')), { once: true })));
    const watch = desktop.watchState(() => {}, { signal: abort.signal });
    abort.abort();
    await watch;
    expect(sandbox).toHaveBeenCalledTimes(1);
    const claim = await desktop.requestControl();
    sandbox.mockRejectedValueOnce(new TypeError('network failure'));
    await expect(claim.release()).rejects.toMatchObject({ operation: 'releaseDesktopControl', outcome: 'unknown' });
    expect(sandbox).toHaveBeenCalledTimes(2);
  });

  it('rejects an unrelated grant and preserves a sandbox rejection for an unused or expired grant', async () => {
    const { gateway, sandbox, conversation } = fixture();
    const desktop = await conversation.openDesktop();
    gateway.mockResolvedValueOnce(Response.json({ ...control, url: control.url.replace(origin, 'https://other.example') }));
    await expect(desktop.requestControl()).rejects.toMatchObject({ operation: 'requestDesktopControl' });
    expect(sandbox).not.toHaveBeenCalled();
    gateway.mockResolvedValueOnce(Response.json(control));
    const claim = await desktop.requestControl();
    sandbox.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(claim.release()).rejects.toMatchObject({ status: 403, outcome: 'rejected' });
  });
});

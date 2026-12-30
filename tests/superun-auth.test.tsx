// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://orders.example.com/"}
import { createHash, webcrypto } from 'node:crypto';
import { StrictMode } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBotClient, createBotHttpTransport, createBotIdentityTransport } from '../src/core/index.js';
import type { BotConnectorCard, BotMessage } from '../src/core/types.js';
import { MessageProjection } from '../src/core/projection.js';
import { BotProvider } from '../src/react/index.js';
import { BotMessageContent } from '../src/ui/message.js';

const supabaseUrl = 'https://orders.db.example.com';
const redirectUri = 'https://sga.superun.com/v1/oma/oauth/callback';
const state = 'opaque-state-123456789';
const botId = 'member';
const projectSessionId = 'project-A';
const key = 'bot-superun-app-' + createHash('sha256').update('superun:project-A').digest('hex').slice(0, 20) + '-mcp';
const authParams = {
  client_id: 'client', redirect_uri: redirectUri, state, scope: 'email', response_type: 'code',
  code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
  resource: 'http://gateway.internal/internal/v1/bots/member/mcp/superun/project-A',
};
const consent = {
  client: { id: 'client' }, user: { id: 'alex' }, redirect_uri: redirectUri, authorization_id: 'auth-id', scope: 'email',
};
const approved = { redirect_url: redirectUri + '?code=oauth-code&state=' + state };
const connected = { status: 'connected', vaultId: 'vault-1' };
const body = (data: unknown) => ({ data, error: null });
const json = (data: unknown) => new Response(JSON.stringify(data));

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(changes: Partial<typeof authParams> = {}) {
  const auth = {
    getUser: vi.fn(async () => body({ user: { id: 'alex', is_anonymous: false, role: 'authenticated' } })),
    oauth: {
      getAuthorizationDetails: vi.fn(async () => body(consent)),
      approveAuthorization: vi.fn(async () => body(approved)),
    },
  };
  const supabase = { supabaseUrl, auth };
  const action = {
    type: 'bot.connector.oauth/v1', key, attemptToken: 'sealed', expiresAt: '2099-01-01T00:00:00Z',
    authorizationUrl: supabaseUrl + '/auth/v1/oauth/authorize?' + new URLSearchParams({ ...authParams, ...changes }),
  };
  const token = { key: 'bot_ik_123', identityId: '42', expiresAt: Date.now() + 60_000 };
  const fetch = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path).split('?')[0]!;
    if (url.endsWith('/keys')) return json(token);
    if (url.endsWith('/connectors/' + key)) return json({ key, status: 'not_checked', authStatus: 'not_logged_in' });
    if (url.endsWith('/authorize')) return json({ authorization: action });
    if (url.endsWith('/oauth-result')) return json(connected);
    if (url.endsWith('/card/action')) return json(init?.method === 'GET'
      ? { type: action.type, authorizationUrl: action.authorizationUrl } : connected);
    throw new Error('Unexpected Bot request');
  });
  const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('<html/>'));
  vi.stubGlobal('fetch', network);
  const transport = createBotIdentityTransport({
    baseUrl: '/runtime', identity: { externalId: 'alex' }, getTemporaryToken: async () => token, fetch,
  });
  const input = { botId, projectSessionId, supabase };
  return { input, fetch, network, auth, supabase, transport, action };
}

function consentPage(target = location.origin + '/oauth/consent?authorization_id=auth-id') {
  const network = globalThis.fetch;
  const page = vi.fn(async () => Object.defineProperties(new Response(), {
    url: { value: target }, redirected: { value: true },
  }));
  vi.stubGlobal('fetch', (url: RequestInfo | URL, opts?: RequestInit) => {
    if (!String(url).startsWith(supabaseUrl + '/auth/v1/oauth/authorize?')) return network(url, opts);
    expect(opts).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow' });
    return page();
  });
  return page;
}

describe('Superun project OAuth', () => {
  it.each(['sbp_project-A.superun.com/test', 'spj-v1_header.' + btoa('{"sub":"project-A"}') + '.sig'])(
    'uses only the standard identity and connector endpoints with %s', async pat => {
      const { fetch, network, supabase, auth } = fixture();
      consentPage();
      const server = createBotHttpTransport({ baseUrl: '/runtime', headers: { Authorization: 'Bearer ' + pat }, fetch });
      expect(await server.ensureSuperunAuthorization({ botId, supabase, identityId: '42' })).toEqual(connected);
      const base = '/runtime/bots/member';
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        '/runtime/identities/42/keys', base + '/connectors/' + key,
        base + '/connectors/' + key + '/authorize', base + '/oauth-result',
      ]);
      expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization')))
        .toEqual(['Bearer ' + pat, 'Bearer bot_ik_123', 'Bearer bot_ik_123', 'Bearer bot_ik_123']);
      expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([undefined, undefined, undefined, '{"attemptToken":"sealed"}']);
      expect(auth.oauth.approveAuthorization).toHaveBeenCalledWith('auth-id', { skipBrowserRedirect: true });
      expect(network).toHaveBeenCalledTimes(1);
      expect(String(network.mock.calls[0]![0])).toBe(approved.redirect_url);
      const callback = new Request(...network.mock.calls[0]!);
      expect(callback).toMatchObject({ mode: 'no-cors', credentials: 'omit', redirect: 'follow', referrerPolicy: 'no-referrer' });
    });

  it('shares one first grant, including the Identity exchange, then checks status again', async () => {
    const { fetch, input, auth } = fixture();
    const server = createBotHttpTransport({
      baseUrl: '/runtime', headers: { Authorization: 'Bearer sbp_project-A.superun.com/test' }, fetch,
    });
    const check = () => server.ensureSuperunAuthorization({ ...input, identityId: '42' });
    const page = consentPage();
    let release!: () => void;
    auth.oauth.getAuthorizationDetails.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(body(consent));
    }));
    const results = Promise.all([check(), check()]);
    await waitFor(() => expect(auth.oauth.getAuthorizationDetails).toHaveBeenCalledOnce());
    release();
    expect(await results).toEqual([connected, connected]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(page).toHaveBeenCalledOnce();
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(json({ key: 'bot_ik_new', identityId: '42' }))
      .mockResolvedValueOnce(json({ ...connected, authStatus: 'valid' }));
    expect(await check()).toEqual(connected);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('isolates Identity grants and does not override the project selected by the PAT', async () => {
    const { input, fetch } = fixture();
    const server = createBotHttpTransport({
      baseUrl: '/runtime', headers: { Authorization: 'Bearer sbp_project-A.superun.com/test' }, fetch,
    });
    expect(await server.ensureSuperunAuthorization({ ...input, identityId: '42', projectSessionId: 'project-B' }))
      .toEqual({ status: 'authorization_required', reason: 'project_required' });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockImplementation(async (path, init) => {
      const id = String(path).split('/').at(-2);
      if (String(path).endsWith('/keys')) return json({ key: 'bot_ik_' + id, identityId: id });
      const token = new Headers(init?.headers).get('Authorization');
      return json({ ...connected, authStatus: 'valid', vaultId: 'vault-' + token?.slice(-2) });
    });
    const results = await Promise.all(['42', '43'].map(identityId =>
      server.ensureSuperunAuthorization({ ...input, identityId })));
    expect(results).toEqual([{ ...connected, vaultId: 'vault-42' }, { ...connected, vaultId: 'vault-43' }]);
  });

  it('keeps an ongoing grant for another caller after cancellation', async () => {
    const { transport, input, auth } = fixture();
    const ctl = new AbortController();
    const page = consentPage();
    let release!: () => void;
    auth.oauth.getAuthorizationDetails.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(body(consent));
    }));
    const first = transport.ensureSuperunAuthorization({ ...input, signal: ctl.signal });
    const second = transport.ensureSuperunAuthorization(input);
    await waitFor(() => expect(auth.oauth.getAuthorizationDetails).toHaveBeenCalledOnce());
    ctl.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    release();
    expect(await second).toEqual(connected);
    expect(page).toHaveBeenCalledOnce();
  });

  it('supports Node 18 ESM with no global Web Crypto', async () => {
    const { input, transport, network, auth } = fixture();
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('crypto', undefined);
    vi.spyOn(URLSearchParams.prototype, 'size', 'get').mockReturnValue(undefined!);
    network.mockResolvedValueOnce(new Response(null, { status: 302, headers: {
      Location: 'https://orders.example.com/oauth/consent?authorization_id=auth-id',
    } }));
    expect(await transport.ensureSuperunAuthorization(input)).toEqual(connected);
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledOnce();
  });

  it.each(['yun', 'app'])('allows the matching canonical project consent host under superun.%s', async domain => {
    const { transport, input } = fixture();
    consentPage('https://id--project-a.superun.' + domain + '/superun/consent?authorization_id=auth-id');
    expect(await transport.ensureSuperunAuthorization(input)).toEqual(connected);
  });

  it.each(['id--other.superun.yun', 'id--project-a.superun.yun.other.example'])('rejects consent from %s', async host => {
    const { transport, input, auth } = fixture();
    consentPage('https://' + host + '/superun/consent?authorization_id=auth-id');
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(auth.oauth.getAuthorizationDetails).not.toHaveBeenCalled();
  });

  it('uses the public Supabase redirect server-side and never follows the consent URL', async () => {
    const { network, transport, input, auth } = fixture();
    vi.stubGlobal('document', undefined);
    auth.oauth.getAuthorizationDetails.mockResolvedValueOnce(body(approved));
    network.mockResolvedValueOnce(new Response(null, { status: 302, headers: {
      Location: 'https://orders.example.com/oauth/consent?authorization_id=auth-id',
    } }));
    expect(await transport.ensureSuperunAuthorization(input)).toEqual(connected);
    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.calls[0]![1]).toMatchObject({ redirect: 'manual', credentials: 'omit' });
    expect(String(network.mock.calls[1]![0])).toBe(approved.redirect_url);
    expect(network.mock.calls[1]![1]).toMatchObject({ redirect: 'error', credentials: 'omit' });
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
  });

  it('reuses a valid credential and leaves manual account selection alone', async () => {
    const { fetch, transport, input, auth } = fixture();
    fetch.mockResolvedValueOnce(json({ ...connected, authStatus: 'valid' }));
    expect(await transport.ensureSuperunAuthorization(input)).toEqual(connected);
    fetch.mockResolvedValueOnce(json({ status: 'selection_required' }));
    expect(await transport.ensureSuperunAuthorization(input)).toEqual({ status: 'authorization_required', reason: 'selection_required' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(auth.oauth.getAuthorizationDetails).not.toHaveBeenCalled();
  });

  it.each([{ scope: 'email profile' }, { redirect_uri: 'https://other.example' }, { client: { id: 'other' } },
    { user: { id: 'guest' } }, { authorization_id: 'copied' }])('rejects changed details %j', async mismatch => {
    const { transport, input, auth, network } = fixture();
    consentPage();
    auth.oauth.getAuthorizationDetails.mockResolvedValueOnce(body({ ...consent, ...mismatch }));
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it.each([{ redirect_uri: 'https://other.example/callback' }, { resource: authParams.resource + '-copy' },
    { code_challenge_method: 'plain' }, { scope: 'other' }])('rejects unsafe OAuth requests %j', async changes => {
    const { transport, input, auth } = fixture(changes);
    const page = consentPage();
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(page).not.toHaveBeenCalled();
    expect(auth.oauth.getAuthorizationDetails).not.toHaveBeenCalled();
  });

  it('requires a current personal user before requesting a new grant', async () => {
    const { fetch, input, auth, transport } = fixture();
    auth.getUser.mockResolvedValueOnce(body({ user: { id: 'guest', is_anonymous: true } }));
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks the active account again immediately before approval', async () => {
    const { transport, input, auth } = fixture();
    consentPage();
    auth.getUser.mockResolvedValueOnce(body({ user: { id: 'alex' } })).mockResolvedValue(body({ user: { id: 'other' } }));
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
  });

  it('never starts OAuth for a different pinned project', async () => {
    const { fetch, input, transport } = fixture();
    expect(await transport.ensureSuperunAuthorization({ ...input, connectorKey: key, projectSessionId: 'other' }))
      .toEqual({ status: 'authorization_required', reason: 'project_required' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['?code=code&state=wrong', '?state=' + state + '&code=a&code=b', '?state=' + state + '&code=a#bad'])(
    'rejects an invalid callback %s', async query => {
      const { transport, input, auth, network } = fixture();
      consentPage();
      auth.oauth.approveAuthorization.mockResolvedValueOnce(body({ redirect_url: redirectUri + query }));
      expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
      expect(network).not.toHaveBeenCalled();
    });

  it('sends the web AT only to project Auth, without following redirects or calling refresh', async () => {
    const { transport, fetch, network } = fixture();
    consentPage();
    const project = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toMatch(/^https:\/\/orders\.db\.example\.com\/auth\/v1\/(user|oauth\/authorizations\/auth-id(\/consent)?)$/);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer web-at');
      return json(String(url).endsWith('/user') ? { id: 'alex' } : init?.method === 'POST' ? approved : consent);
    });
    const supabase = { supabaseUrl, anonKey: 'anon-key', getAccessToken: () => 'web-at', fetch: project };
    expect(await transport.ensureSuperunAuthorization({ botId, projectSessionId, supabase })).toEqual(connected);
    expect(JSON.stringify([fetch.mock.calls, network.mock.calls])).not.toMatch(/web-at|anon-key|refresh_token|access_token/);
    expect(project).toHaveBeenCalledTimes(5);
  });
});

describe('BotProvider automatic card handling', () => {
  function message(overrides: Partial<BotConnectorCard>): BotMessage {
    return { id: 'card', role: 'assistant', complete: true, parts: [{ type: 'connector', card: {
      id: 'card', key, actionId: 'action', status: 'authorization_required', ...overrides,
    } }] };
  }

  it.each([undefined, 'grp_team'])('reuses just the live action for group %s in StrictMode', async groupId => {
    const { transport, supabase, fetch, auth } = fixture();
    const page = consentPage();
    const client = createBotClient({ transport });
    const load = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const msg = message({ liveTarget: { botId, groupId, conversationId: 'member-session' } });
    const ui = () => <StrictMode><BotProvider client={client} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={msg} onLoadConnectorAction={load} />
    </BotProvider></StrictMode>;
    const view = render(ui());
    view.rerender(ui());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const url = '/runtime/bots/member/conversations/member-session/connector-cards/card/action';
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      url + '?action_id=action' + (groupId ? '&group_id=' + groupId : ''), url + (groupId ? '?group_id=' + groupId : ''),
    ]);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toMatchObject({ actionId: 'action' });
    expect(page).toHaveBeenCalledOnce();
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('checks a member in the originating group and completes the original leader card', async () => {
    const member = 'bot_' + 'a'.repeat(32);
    const { transport, supabase, fetch, auth } = fixture({ resource: authParams.resource.replace('/member/', '/' + member + '/') });
    consentPage();
    const input = { botId: 'leader', supabase, connectorKey: key, card: { conversationId: 'chat', cardId: 'card', actionId: 'action' } };
    expect((await transport.ensureSuperunAuthorization(input)).status).toBe('authorization_required');
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
    fetch.mockClear();
    expect(await transport.ensureSuperunAuthorization({ ...input, groupId: 'grp_team' })).toEqual(connected);
    const path = '/runtime/bots/leader/conversations/chat/connector-cards/card/action';
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      path + '?action_id=action&group_id=grp_team',
      '/runtime/bots/' + member + '/connectors/' + key + '?group_id=grp_team',
      path + '?group_id=grp_team',
    ]);
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledOnce();
  });

  it.each(['invalid', 'valid', 'unknown', 'selection_required'])('checks member status %s before consent', async status => {
    const member = 'bot_' + 'b'.repeat(32);
    const { transport, supabase, auth } = fixture({ resource: authParams.resource.replace('/member/', '/' + member + '/') });
    consentPage();
    vi.spyOn(transport, 'getConnectorStatus').mockResolvedValue(status === 'selection_required'
      ? { key, status } : { key, status: 'verification_failed', authStatus: status as 'valid' | 'invalid' | 'unknown' });
    const result = await transport.ensureSuperunAuthorization({
      botId: 'leader', groupId: 'grp_team', supabase, projectSessionId,
      card: { conversationId: 'chat', cardId: 'card', actionId: 'action' },
    });
    expect(result.status).toBe(status === 'invalid' ? 'connected' : 'authorization_required');
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledTimes(status === 'invalid' ? 1 : 0);
  });

  it('uses the latest token without restarting when a parent recreates its public config', async () => {
    const { transport } = fixture();
    const page = consentPage();
    const client = createBotClient({ transport });
    const finish = vi.spyOn(transport, 'finishConnectorCardAction');
    let release!: () => void;
    const details = new Promise<Response>(resolve => { release = () => resolve(json(consent)); });
    const project = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) =>
      String(url).endsWith('/user') ? json({ id: 'alex' }) : opts?.method === 'POST' ? json(approved) : details);
    const ui = (token: string) => <BotProvider client={client} superunAuth={{ mode: 'silent', projectSessionId,
      supabase: { supabaseUrl, anonKey: 'anon', getAccessToken: () => token, fetch: project },
    }}>
      <BotMessageContent message={message({ liveTarget: { botId, conversationId: 'chat' } })} />
    </BotProvider>;
    const view = render(ui('first'));
    await waitFor(() => expect(project).toHaveBeenCalledTimes(2));
    view.rerender(ui('refreshed'));
    release();
    await waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(page).toHaveBeenCalledOnce();
    const approval = project.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(new Headers(approval?.[1]?.headers).get('Authorization')).toBe('Bearer refreshed');
  });

  it('only confirms a pending action, even after the card is projected again', async () => {
    const { transport, supabase, auth } = fixture();
    const page = consentPage();
    const finish = vi.spyOn(transport, 'finishConnectorCardAction')
      .mockResolvedValueOnce({ status: 'pending' }).mockResolvedValue(connected);
    const client = createBotClient({ transport });
    const ui = (status: string) => <BotProvider client={client} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={message({ status, liveTarget: { botId, conversationId: 'chat' } })} />
    </BotProvider>;
    const view = render(ui('authorization_required'));
    await waitFor(() => expect(finish).toHaveBeenCalledOnce());
    view.rerender(ui('pending'));
    await waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
    expect(page).toHaveBeenCalledOnce();
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledOnce();
  });

  it('confirms the same applying card once at idle without another consent', async () => {
    const { transport, supabase, auth, network } = fixture();
    const finish = vi.spyOn(transport, 'finishConnectorCardAction')
      .mockResolvedValueOnce({ ...connected, status: 'applying' }).mockResolvedValue(connected);
    const page = consentPage();
    const client = createBotClient({ transport });
    const feed = client.botConversation(botId, 'chat');
    const original = feed.getSnapshot();
    const state = vi.spyOn(feed, 'getSnapshot').mockReturnValue({ ...original, sessionStatus: 'running' });
    const listener = vi.spyOn(feed, 'subscribe');
    const ui = (status: string) => <StrictMode><BotProvider client={client} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={message({ status, liveTarget: { botId, conversationId: 'chat' } })} />
    </BotProvider></StrictMode>;
    const view = render(ui('authorization_required'));
    await waitFor(() => expect(finish).toHaveBeenCalledOnce());
    view.unmount();
    render(ui('applying'));
    await waitFor(() => expect(listener).toHaveBeenCalledOnce());
    expect(finish).toHaveBeenCalledOnce();
    state.mockReturnValue({ ...original, sessionStatus: 'idle' });
    listener.mock.calls[0]![0]();
    await waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
    expect(finish.mock.calls.map(call => call.slice(0, 5))).toEqual([
      [botId, 'chat', 'card', 'action', false], [botId, 'chat', 'card', 'action', false],
    ]);
    expect(page).toHaveBeenCalledOnce();
    expect(auth.oauth.approveAuthorization).toHaveBeenCalledOnce();
    expect(network).toHaveBeenCalledOnce();
  });

  it('releases an applying group card when its session terminates', async () => {
    const { transport, supabase, fetch } = fixture();
    const client = createBotClient({ transport });
    const group = client.group('team');
    const snapshot = group.getSnapshot();
    const state = (status: string) => ({
      ...snapshot, botStatuses: { [botId]: { botId, conversationId: 'chat', status } },
    });
    const read = vi.spyOn(group, 'getSnapshot').mockReturnValue(state('running'));
    const stop = vi.fn();
    const subscribe = vi.spyOn(group, 'subscribe').mockReturnValue(stop);
    const liveTarget = { botId, groupId: 'team', conversationId: 'chat' };
    const view = render(<BotProvider client={client} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={message({ status: 'applying', liveTarget })} />
    </BotProvider>);
    await waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    read.mockReturnValue(state('terminated'));
    subscribe.mock.calls[0]![0]();
    await waitFor(() => expect(view.container.querySelector('.bot-connector-card')).not.toBeNull());
    expect(stop).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'another project'])('stops the old approval when the host switches to %s', async next => {
    const { transport, supabase, auth, fetch, network } = fixture();
    consentPage();
    const client = createBotClient({ transport });
    const ensure = vi.spyOn(client, 'ensureSuperunAuthorization');
    let release!: () => void;
    auth.oauth.getAuthorizationDetails.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(body(consent));
    }));
    const msg = message({ liveTarget: { botId, conversationId: 'session' } });
    const ui = (project?: string) => <BotProvider client={client}
      superunAuth={project ? { mode: 'silent', supabase, projectSessionId: project } : undefined}>
      <BotMessageContent message={msg} />
    </BotProvider>;
    const view = render(ui(projectSessionId));
    await waitFor(() => expect(auth.oauth.getAuthorizationDetails).toHaveBeenCalledOnce());
    view.rerender(ui(next === 'disabled' ? undefined : 'project-B'));
    release();
    await expect(ensure.mock.results[0]!.value).rejects.toMatchObject({ name: 'AbortError' });
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
  });

  it.each([undefined, 'project-B'])('requires an independent host project pin (%s) even for the same issuer', async project => {
    const { transport, supabase, auth, fetch } = fixture();
    const load = vi.fn();
    const client = createBotClient({ transport });
    // Untyped JavaScript callers may omit the pin.
    const config = { mode: 'silent' as const, supabase, projectSessionId: project! };
    render(<BotProvider client={client} superunAuth={config}>
      <BotMessageContent message={message({ liveTarget: { botId, conversationId: 'chat' } })} onLoadConnectorAction={load} />
    </BotProvider>);
    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(fetch).not.toHaveBeenCalled();
    expect(auth.oauth.approveAuthorization).not.toHaveBeenCalled();
  });

  it('never approves replayed, third-party or disabled cards', async () => {
    const { transport, supabase, fetch } = fixture();
    const client = createBotClient({ transport });
    const load = vi.fn();
    const history = new MessageProjection();
    history.apply({ id: 'be_1', type: 'bot.connector', card_id: 'old', action_id: 'old-action',
      bot_id: 'member', conversation_id: 'session', connector_key: key, status: 'authorization_required' });
    const liveTarget = { botId, conversationId: 'session' };
    render(<><BotProvider client={client} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={history.snapshot()[0]!} onLoadConnectorAction={load} />
      <BotMessageContent message={message({ key: 'third-party', liveTarget })} onLoadConnectorAction={load} />
    </BotProvider><BotProvider client={client}>
      <BotMessageContent message={message({ liveTarget })} onLoadConnectorAction={load} />
    </BotProvider></>);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the manual card if the consent redirect is for a different host', async () => {
    const { transport, supabase, auth } = fixture();
    consentPage('https://other.example/oauth/consent?authorization_id=bad');
    const load = vi.fn();
    render(<BotProvider client={createBotClient({ transport })} superunAuth={{ mode: 'silent', supabase, projectSessionId }}>
      <BotMessageContent message={message({ liveTarget: { botId, conversationId: 's' } })}
        onLoadConnectorAction={load} />
    </BotProvider>);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(auth.oauth.getAuthorizationDetails).not.toHaveBeenCalled();
  });
});

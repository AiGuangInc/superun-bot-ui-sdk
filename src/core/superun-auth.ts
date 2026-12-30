import type { BotHttpTransport } from './http.js';
import type { BotConnectorOAuthAction, BotConnectorStatus, ConversationRequestOptions } from './types.js';

type AuthResponse = { data: unknown; error: unknown };

/** Use the application's existing user client, or supply its public config and a per-request access token. */
export type SuperunSupabase = {
  auth: {
    getUser(): Promise<AuthResponse>;
    oauth: {
      getAuthorizationDetails(id: string): Promise<AuthResponse>;
      approveAuthorization(id: string, options: { skipBrowserRedirect: true }): Promise<AuthResponse>;
    };
  };
} | {
  supabaseUrl: string;
  anonKey: string;
  getAccessToken(): Promise<string | null> | string | null;
  fetch?: typeof globalThis.fetch;
};

export interface BotSuperunAuth {
  mode: 'silent';
  supabase: SuperunSupabase;
  /** Pin the exact published Superun project when projects share an Auth origin. */
  projectSessionId?: string;
}

export interface SuperunAuthorizationOptions extends ConversationRequestOptions {
  botId: string;
  /** Project server only. A browser using an Identity token already selects its user. */
  identityId?: string;
  supabase: SuperunSupabase;
  /** The project's session ID, not a chat ID. Inferred from SUPERUN_PAT on the server. */
  projectSessionId?: string;
  /** Alternatively, supply the existing published app connector key. */
  connectorKey?: string;
  /** Only for an existing conversation action. Never start a second grant for that action. */
  card?: { conversationId: string; cardId: string; actionId: string; expiresAt?: string };
}

export type SuperunAuthorizationResult =
  | { status: 'connected' | 'applying'; vaultId: string }
  | { status: 'authorization_required'; reason: string };

function manual(reason: string) {
  return { status: 'authorization_required' as const, reason };
}

// The public project locator only selects a connector. The existing Identity exchange authenticates the PAT.
export function projectSessionFromKey(header: string | null): string | undefined {
  const token = header?.replace(/^Bearer +/i, '');
  const legacy = token?.match(/^sbp_([\w-]+)\.superun\.(?:com|ai)\//);
  if (legacy) return legacy[1];
  if (!token?.startsWith('spj-v1_')) return;
  try {
    const payload = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const { sub } = JSON.parse(atob(payload));
    if (typeof sub === 'string') return sub;
  } catch { /* No project locator. */ }
}

async function connectorKey(sessionId: string) {
  if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(sessionId)) return;
  const payload = new TextEncoder().encode('superun:' + sessionId);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', payload));
  const suffix = Array.from(hash.slice(0, 10), b => b.toString(16).padStart(2, '0')).join('');
  return 'bot-superun-app-' + suffix + '-mcp';
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Auth response');
  return value as Record<string, unknown>;
}

function unwrap(response: AuthResponse) {
  if (response.error) throw new Error('Supabase OAuth unavailable');
  return object(response.data);
}

function adapter(source: SuperunSupabase, signal?: AbortSignal) {
  // SupabaseClient declares supabaseUrl as protected. Never derive the destination of a bearer token from a card.
  const url = Reflect.get(source, 'supabaseUrl');
  if (typeof url !== 'string' || !url.startsWith('https://') ||
      new URL(url).origin !== url.replace(/\/$/, '')) throw new Error('Invalid Supabase URL');
  const issuer = new URL(url).origin + '/auth/v1';
  if ('auth' in source) {
    const { auth } = source;
    return {
      issuer,
      user: async () => object(unwrap(await auth.getUser()).user),
      details: async (id: string) => unwrap(await auth.oauth.getAuthorizationDetails(id)),
      approve: async (id: string) => unwrap(await auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })),
    };
  }
  const request = async (path: string, approve = false) => {
    const token = await source.getAccessToken();
    if (!token || !source.anonKey) throw new Error('Supabase login required');
    const response = await (source.fetch ?? globalThis.fetch)(issuer + '/' + path, {
      method: approve ? 'POST' : 'GET', signal, credentials: 'omit', redirect: 'error',
      headers: { apikey: source.anonKey, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(approve && { body: JSON.stringify({ action: 'approve' }) }),
    });
    if (!response.ok) throw new Error('Supabase OAuth unavailable');
    return object(await response.json());
  };
  return {
    issuer,
    user: () => request('user'),
    details: (id: string) => request('oauth/authorizations/' + id),
    approve: (id: string) => request('oauth/authorizations/' + id + '/consent', true),
  };
}

async function currentUser(auth: ReturnType<typeof adapter>) {
  const user = await auth.user();
  if (typeof user.id !== 'string' || !user.id || user.is_anonymous || user.role === 'service_role' ||
      user.role === 'anon') throw new Error('Personal login required');
  return user.id;
}

async function checkAction(action: BotConnectorOAuthAction, issuer: string, key: string) {
  const url = new URL(action.authorizationUrl);
  const params = url.searchParams;
  const client = params.get('client_id');
  const callback = params.get('redirect_uri');
  const state = params.get('state');
  const resource = new URL(params.get('resource') ?? '');
  const target = /^\/internal\/v1\/bots\/([\w-]+)\/mcp\/superun\/([\w-]+)$/.exec(resource.pathname);
  const sessionId = target?.[2];
  const resourceBot = target?.[1];
  if ((action.type && action.type !== 'bot.connector.oauth/v1') || url.origin + url.pathname !== issuer + '/oauth/authorize' ||
      url.username || url.password || url.hash || params.size !== 8 || params.get('response_type') !== 'code' ||
      params.get('scope') !== 'email' || params.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(params.get('code_challenge') ?? '') || !client || !state || state.length < 16 ||
      !callback || !/^https:\/\/sga\.superun\.(com|ai)\/v1\/oma\/oauth\/callback$/.test(callback) ||
      !sessionId || !resourceBot || resource.search || resource.hash ||
      await connectorKey(sessionId) !== key) return;
  return { url, callback, client, state, sessionId, resourceBot };
}

// Browsers hide cross-origin 302 headers. Read the final URL without executing the consent page.
// Server-side callers can read Location directly and never need to fetch the target.
async function getAuthorizationId(url: URL, sessionId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const browser = typeof document !== 'undefined';
  const response = await fetch(url, {
    redirect: browser ? 'follow' : 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal, cache: 'no-store',
  });
  void response.body?.cancel().catch(() => {});
  if (browser ? !response.redirected : ![302, 303, 307].includes(response.status)) return;
  const location = browser ? response.url : response.headers.get('location');
  if (!location) return;
  const consent = new URL(location);
  const id = consent.searchParams.get('authorization_id');
  const projectHost = 'id--' + sessionId.toLowerCase() + '.superun.';
  if (consent.hostname.startsWith('id--')) {
    if (consent.port || ![projectHost + 'yun', projectHost + 'app'].includes(consent.hostname)) return;
  } else if (browser && consent.origin !== window.location.origin) return;
  if (consent.protocol !== 'https:' || consent.username || consent.password ||
      consent.hash || !['/oauth/consent', '/superun/consent'].includes(consent.pathname) ||
      consent.searchParams.size !== 1 || !id || !/^[\w-]+$/.test(id)) return;
  return id;
}

async function consent(
  auth: ReturnType<typeof adapter>, userId: string, action: BotConnectorOAuthAction,
  api: BotHttpTransport, input: SuperunAuthorizationOptions, key: string,
) {
  const { botId, groupId, signal } = input;
  const fresh = () => !action.expiresAt || Date.parse(action.expiresAt) > Date.now();
  if (!fresh()) return false;
  const expected = await checkAction(action, auth.issuer, key);
  if (!expected) return false;
  if (expected.resourceBot !== botId) {
    // The leader owns the card. Verify the member's project through the same group before approving.
    if (!groupId || !/^bot_[a-f0-9]{32}$/.test(expected.resourceBot)) return false;
    const member = await api.getConnectorStatus(expected.resourceBot, undefined, key, { groupId, signal });
    if (member.key !== key || member.authStatus !== 'not_logged_in') return false;
  }
  const id = await getAuthorizationId(expected.url, expected.sessionId, signal);
  if (!id) return false;
  signal?.throwIfAborted();
  const details = await auth.details(id);
  signal?.throwIfAborted();
  let redirect = details.redirect_url;
  if (!redirect) {
    if (details.authorization_id !== id || object(details.client).id !== expected.client ||
        object(details.user).id !== userId || details.redirect_uri !== expected.callback ||
        details.scope !== 'email' || await currentUser(auth) !== userId || !fresh()) return false;
    signal?.throwIfAborted();
    redirect = (await auth.approve(id)).redirect_url;
  }
  signal?.throwIfAborted();
  if (typeof redirect !== 'string') return false;
  const callback = new URL(redirect);
  const params = callback.searchParams;
  if (callback.origin + callback.pathname !== expected.callback || callback.username || callback.password || callback.hash ||
      params.size !== 2 || params.get('state') !== expected.state || !params.get('code') ||
      await currentUser(auth) !== userId || !fresh()) return false;
  signal?.throwIfAborted();
  // OPMA returns HTML. Confirm success through the normal Bot result endpoint, including after a lost response.
  try {
    await fetch(callback, {
      // Browsers reject no-cors requests before sending unless redirect is 'follow'.
      ...(typeof document === 'undefined' ? { redirect: 'error' } : { mode: 'no-cors' }),
      credentials: 'omit', referrerPolicy: 'no-referrer', signal, cache: 'no-store',
    });
  } catch { signal?.throwIfAborted(); }
  return true;
}

function connected(status: BotConnectorStatus): SuperunAuthorizationResult {
  if ((status.status === 'connected' || status.status === 'applying') && status.vaultId) {
    return { status: status.status, vaultId: status.vaultId };
  }
  return manual(status.reason || status.status);
}

export async function authorizeSuperun(
  api: BotHttpTransport, input: SuperunAuthorizationOptions,
): Promise<SuperunAuthorizationResult> {
  const { botId, groupId, card, projectSessionId, signal } = input;
  const opts = { groupId, signal };
  signal?.throwIfAborted();
  let auth, userId;
  try {
    auth = adapter(input.supabase, signal);
    userId = await currentUser(auth);
  } catch {
    signal?.throwIfAborted();
    return manual('login_required');
  }
  const key = projectSessionId ? await connectorKey(projectSessionId) : input.connectorKey;
  if (!key || !/^bot-superun-app-[0-9a-f]{20}-mcp$/.test(key) || (input.connectorKey && key !== input.connectorKey)) {
    return manual('project_required');
  }

  let action: BotConnectorOAuthAction;
  let finish: () => Promise<BotConnectorStatus>;
  if (card) {
    if (!api.getConnectorCardAction || !api.finishConnectorCardAction) return manual('unsupported');
    const args = [botId, card.conversationId, card.cardId, card.actionId] as const;
    const current = await api.getConnectorCardAction(...args, opts);
    if (!('authorizationUrl' in current)) return manual('unsupported');
    action = { ...current, expiresAt: card.expiresAt ?? current.expiresAt };
    finish = () => api.finishConnectorCardAction!(...args, false, opts);
  } else {
    const status = await api.getConnectorStatus(botId, undefined, key, opts);
    if (status.authStatus === 'valid' && status.vaultId) return connected(status);
    if (status.authStatus !== 'not_logged_in' || status.status === 'selection_required') return manual(status.status);
    const { authorization } = await api.authorizeConnector(botId, undefined, key, opts);
    if (authorization.key !== key || !authorization.attemptToken) return manual('untrusted_request');
    action = authorization;
    finish = () => api.completeConnectorAuthorization(botId, undefined, authorization.attemptToken, opts);
  }
  try {
    if (!await consent(auth, userId, action, api, input, key)) return manual('untrusted_request');
  } catch {
    signal?.throwIfAborted();
    return manual('consent_required');
  }
  return connected(await finish());
}

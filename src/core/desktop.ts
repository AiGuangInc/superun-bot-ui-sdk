import { BotSdkError } from './errors.js';
import { readSseFrames } from './sse.js';
import type { BotDesktopView, RequestOptions } from './types.js';

export interface DesktopAccessResponse {
  url: string;
  viewerToken: string;
  expiresInSeconds: number;
}
export interface DesktopControlResponse {
  url: string;
  grant: string;
  claimWithinSeconds: number;
  leaseSeconds: number;
}

function sandboxUrl(value: string, operation: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new BotSdkError('Invalid desktop URL', { operation }); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new BotSdkError('Invalid desktop URL', { operation });
  }
  return url;
}

function socketUrl(view: URL, grant?: string) {
  const url = new URL('/websockify', view);
  url.protocol = 'wss:';
  url.search = view.search;
  if (grant) url.searchParams.set('grant', grant);
  return url.href;
}

// A custom Gateway fetch may attach host credentials. Sandbox requests use their own
// capability tokens and deliberately use the platform fetch without Gateway middleware.
async function sandboxRequest(url: URL, operation: string, init: RequestInit) {
  const write = init.method === 'POST';
  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new BotSdkError('The desktop did not return a response', {
      operation, retryable: !write, ...(write && { outcome: 'unknown' as const }),
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new BotSdkError(`Desktop HTTP ${response.status}`, {
      operation, status: response.status,
      retryable: !write && (response.status === 429 || response.status >= 500),
      ...(write && { outcome: response.status >= 500 ? 'unknown' as const : 'rejected' as const }),
    });
  }
  return response;
}

export function createDesktopView(
  access: DesktopAccessResponse,
  requestGrant: (options?: RequestOptions) => Promise<DesktopControlResponse>,
): BotDesktopView {
  const view = sandboxUrl(access?.url, 'openDesktop');
  if (!access.viewerToken || view.searchParams.get('token') !== access.viewerToken || view.hash) {
    throw new BotSdkError('Invalid desktop viewing link', { operation: 'openDesktop' });
  }
  function endpoint(path: string) {
    const url = new URL(path, view);
    url.searchParams.set('token', access.viewerToken);
    return url;
  }
  return {
    url: view.href, webSocketUrl: socketUrl(view), expiresInSeconds: access.expiresInSeconds,
    async requestControl(options) {
      const control = await requestGrant(options);
      const url = sandboxUrl(control?.url, 'requestDesktopControl');
      if (url.origin !== view.origin || url.searchParams.get('token') !== access.viewerToken ||
          !control.grant || new URLSearchParams(url.hash.slice(1)).get('control') !== control.grant) {
        throw new BotSdkError('Control grant did not match the desktop', { operation: 'requestDesktopControl' });
      }
      return {
        url: url.href, webSocketUrl: socketUrl(view, control.grant),
        claimWithinSeconds: control.claimWithinSeconds, leaseSeconds: control.leaseSeconds,
        async release(opts) {
          const response = await sandboxRequest(endpoint('/release'), 'releaseDesktopControl', {
            method: 'POST', signal: opts?.signal, headers: { 'X-Desktop-Grant': control.grant },
          });
          if (response.status !== 204) {
            await response.body?.cancel().catch(() => {});
            throw new BotSdkError('Unexpected desktop release response', {
              operation: 'releaseDesktopControl', status: response.status, outcome: 'unknown',
            });
          }
        },
      };
    },
    async watchState(onState, { signal }) {
      const operation = 'watchDesktopState';
      try {
        const response = await sandboxRequest(endpoint('/events'), operation, {
          signal, headers: { Accept: 'text/event-stream' },
        });
        if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
          await response.body?.cancel().catch(() => {});
          throw new BotSdkError('The desktop did not return a status stream', { operation, status: response.status });
        }
        for await (const { data } of readSseFrames(response.body.getReader(), signal)) {
          if (signal.aborted) break;
          if (data === 'bot' || data === 'pending' || data === 'human' || data === 'returning') onState(data);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    },
  };
}

import { createSuperunAuthorizer, projectSessionFromKey } from './superun-auth.js';
import type { SuperunAuthorizationOptions, SuperunAuthorizationResult } from './superun-auth.js';
import { BotSdkError } from './errors.js';
import { createDesktopView, type DesktopAccessResponse, type DesktopControlResponse } from './desktop.js';
import { assertSignedOssUrl, fetchSignedOssFile, uploadToOss, type OssUploadAuthorization } from './oss-upload.js';
import { eventConnection } from './sse.js';
import type {
  BotArchivedConversation, BotArchivedGroupConversations,
  BotAsset, BotAssetType, BotCloudComputer, BotCloudComputerInput, BotConnectorAuthorization, BotConnectorStatus,
  BotEvent, BotFile, BotFileDownloadUrl, BotFileDownloadUrlOptions, BotFileUploadInput, BotFileUploadOptions,
  BotGroupDelivery, BotGroupMessageInput, BotGroupSendOptions, BotIdentity, BotIdentityAccess, BotIdentityKey,
  BotIdentitySelection, BotMemory, BotMemoryStore, BotPage, BotTransport, ConversationRequestOptions, EventPageOptions,
  IssueIdentityKeyOptions, PageOptions, RequestOptions, StreamOptions,
} from './types.js';

export interface BotHttpTransportOptions {
  /** Gateway runtime URL or a same-origin path served by the host application. */
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  /** Optional fetch for signed OSS requests. It must send requests without account credentials. */
  ossFetch?: typeof globalThis.fetch;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  credentials?: RequestCredentials;
  /** Optional Identity selection for an owner-key transport. A temporary key already selects its Identity. */
  identity?: BotIdentitySelection;
}

export type BotTemporaryToken = Pick<BotIdentityKey, 'key' | 'expiresAt'>;

export interface BotIdentityTransportOptions {
  baseUrl: string;
  identity: BotIdentitySelection;
  /** Call the host's authenticated backend to obtain a fresh temporary token. */
  getTemporaryToken: (identity: BotIdentitySelection) => Promise<BotTemporaryToken>;
  fetch?: typeof globalThis.fetch;
  ossFetch?: BotHttpTransportOptions['ossFetch'];
}

/** Transport for browsers that use a temporary key to call Bot runtime directly. */
export function createBotIdentityTransport({ baseUrl, identity, getTemporaryToken, fetch, ossFetch }: BotIdentityTransportOptions) {
  const selection = { ...identity };
  let cached: { key: string; refreshAt: number } | undefined;
  let pending: Promise<{ key: string; refreshAt: number }> | undefined;

  return createBotHttpTransport({
    baseUrl, fetch, ossFetch, credentials: 'omit',
    async headers() {
      if (!cached || cached.refreshAt <= Date.now()) {
        pending ??= Promise.resolve()
          .then(() => getTemporaryToken({ ...selection }))
          .then(({ key, expiresAt }) => {
            const remaining = expiresAt - Date.now();
            if (typeof key !== 'string' || !key.startsWith('bot_ik_') || !Number.isFinite(expiresAt) || remaining <= 0) {
              throw new BotSdkError('The backend returned an invalid temporary token', { operation: 'getTemporaryToken' });
            }
            cached = { key, refreshAt: expiresAt - Math.min(30_000, remaining / 2) };
            return cached;
          })
          .finally(() => { pending = undefined; });
        const token = await pending;
        return { Authorization: `Bearer ${token.key}` };
      }
      return { Authorization: `Bearer ${cached.key}` };
    },
  });
}

export function createBotHttpTransport(options: BotHttpTransportOptions) {
  const base = options.baseUrl.replace(/\/$/, '');
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const identity = options.identity && { ...options.identity };
  const segment = (id: string) => {
    if (!id) throw new BotSdkError('An ID is required', { operation: 'request' });
    return encodeURIComponent(id);
  };
  const bot = (id: string) => `/bots/${segment(id)}`;
  const group = (id: string) => `/group/${segment(id)}`;
  const conversation = (id: string, cid: string) => `${bot(id)}/conversations/${segment(cid)}`;
  const identityPath = (id: string) => `/identities/${segment(id)}`;
  const store = (botId: string, id: string) => `${bot(botId)}/memory-stores/${segment(id)}`;
  const memory = (botId: string, storeId: string, id: string) => `${store(botId, storeId)}/memories/${segment(id)}`;
  const file = (botId: string, id: string) => `${bot(botId)}/files/${segment(id)}`;
  const grantPath = (id: string, cid?: string) => cid === undefined ? bot(id) : conversation(id, cid);
  const connector = (botId: string, cid: string | undefined, key: string) =>
    `${grantPath(botId, cid)}/connectors/${segment(key)}`;
  const computer = (botId: string, id: string) => `${bot(botId)}/cloud-computers/${segment(id)}`;
  function fileForm({ file, filename }: { file: Blob; filename?: string }) {
    const form = new FormData();
    if (filename === undefined) form.append('file', file);
    else form.append('file', file, filename);
    return form;
  }
  const readHeaders = async () => new Headers(typeof options.headers === 'function' ? await options.headers() : options.headers);
  async function request(
    path: string, operation: string, method: string, opts?: BotGroupSendOptions, body?: unknown, binary = false,
    scopedHeaders?: Headers,
  ) {
    const headers = scopedHeaders ? new Headers(scopedHeaders) : await readHeaders();
    if (opts?.idempotencyKey !== undefined) headers.set('Idempotency-Key', opts.idempotencyKey);
    if (identity && !scopedHeaders) {
      headers.set('X-Bot-External-Id', encodeURIComponent(identity.externalId));
      if (identity.applicationId == null) {
        headers.delete('X-Bot-Application-Id');
      } else {
        headers.set('X-Bot-Application-Id', encodeURIComponent(identity.applicationId));
      }
    }
    headers.set('Accept', operation === 'stream' ? 'text/event-stream' : binary ? 'application/octet-stream' : 'application/json');
    const form = body instanceof FormData;
    if (form) headers.delete('Content-Type');
    else if (body !== undefined) headers.set('Content-Type', 'application/json');
    const write = method !== 'GET';
    let response: Response;
    try {
      response = await fetcher(base + path, {
        method, headers, signal: opts?.signal, credentials: scopedHeaders ? 'omit' : options.credentials,
        cache: 'no-store', ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new BotSdkError('The Bot request did not return a response', {
        operation, retryable: !write, ...(write ? { outcome: 'unknown' as const } : {}), cause,
      });
    }
    const requestId = response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined;
    if (operation === 'stream' && response.ok && response.body &&
      response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) return response;
    if (response.ok && binary) return response.blob();
    if (response.status === 204) return undefined;
    let payload: unknown;
    try { payload = await response.json(); }
    catch (cause) {
      throw new BotSdkError(`The Bot API returned an unexpected response (HTTP ${response.status})`, {
        operation, status: response.status, requestId, retryable: !write && retryableStatus(response.status),
        ...(write ? { outcome: response.ok || response.status >= 500 ? 'unknown' as const : 'rejected' as const } : {}), cause,
      });
    }
    const p = payload as Record<string, unknown> | null;
    const envelope = p && typeof p.code === 'number';
    if (!response.ok || (envelope && p.code !== 0)) {
      const detail = p?.detail;
      const error = p?.error as Record<string, unknown> | undefined;
      const detailObject = detail && typeof detail === 'object' ? detail as Record<string, unknown> : undefined;
      const message = p?.msg ?? p?.message ?? error?.message ?? detailObject?.message ??
        (typeof detail === 'string' ? detail : undefined);
      throw new BotSdkError(typeof message === 'string' ? message : `Bot API HTTP ${response.status}`, {
        operation, status: response.status, requestId,
        code: (p?.code ?? error?.type ?? detailObject?.code) as string | number | undefined,
        retryable: !write && !envelope && retryableStatus(response.status),
        ...(write ? { outcome: response.status >= 500 ? 'unknown' as const : 'rejected' as const } : {}),
      });
    }
    if (operation === 'stream') throw new BotSdkError('The Bot API did not return an event stream', { operation, status: response.status });
    return envelope ? p.data : payload;
  }
  function jsonRequests(headers?: Headers) {
    return async <T>(path: string, operation: string, method: string, opts?: BotGroupSendOptions, body?: unknown) =>
      await request(path, operation, method, opts, body, false, headers) as T;
  }
  const json = jsonRequests();
  function queryString(params: URLSearchParams, groupId?: string): string {
    if (groupId !== undefined) params.set('group_id', groupId);
    const query = params.toString();
    return query ? `?${query}` : '';
  }
  const pageQuery = (page?: string) => page ? `?page=${encodeURIComponent(page)}` : '';
  const groupQuery = (opts?: ConversationRequestOptions) => queryString(new URLSearchParams(), opts?.groupId);
  function eventQuery(opts?: EventPageOptions): string {
    const params = new URLSearchParams();
    if (opts?.page) params.set('page', opts.page);
    if (opts?.order) params.set('order', opts.order);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.after) params.set('after', opts.after);
    return queryString(params, opts?.groupId);
  }
  async function events(path: string, operation: string, method: string, opts?: RequestOptions, body?: unknown): Promise<BotPage<BotEvent>> {
    const result = await json<Record<string, unknown>>(path, operation, method, opts, body);
    const data = result?.data ?? result?.events;
    if (!Array.isArray(data)) throw new BotSdkError('Invalid Bot event page', {
      operation, ...(method === 'GET' ? {} : { outcome: 'unknown' as const }),
    });
    return { data: data as BotEvent[], next_page: (result.next_page ?? result.next ?? null) as string | null };
  }
  async function openStream(path: string, opts?: StreamOptions) {
      const ctl = new AbortController();
      const abort = () => ctl.abort();
      opts?.signal?.addEventListener('abort', abort, { once: true });
      if (opts?.signal?.aborted) ctl.abort();
      try {
        const response = await request(path, 'stream', 'GET', { signal: ctl.signal }) as Response;
        const connection = eventConnection(response.body!, abort);
        return {
          consume: connection.consume,
          async close() {
            opts?.signal?.removeEventListener('abort', abort);
            await connection.close();
          },
        };
      } catch (error) {
        opts?.signal?.removeEventListener('abort', abort);
        ctl.abort();
        throw error;
      }
    }
  function issueIdentityKey(id: string, opts?: IssueIdentityKeyOptions, send = json) {
    const additions = opts?.botIds || opts?.groupIds ? { botIds: opts.botIds, groupIds: opts.groupIds } : undefined;
    return send<BotIdentityKey>(`${identityPath(id)}/keys`, 'issueIdentityKey', 'POST', opts, additions);
  }

  // Reuse exactly the same connector routes with either the current or an exchanged Identity.
  function connectorRequests(send: typeof json) {
    const cards: Pick<BotTransport, 'getConnectorCardAction' | 'finishConnectorCardAction'> = {
      getConnectorCardAction: (id, cid, cardId, actionId, opts) =>
        send(conversation(id, cid) + '/connector-cards/' + segment(cardId) + '/action' +
          queryString(new URLSearchParams({ action_id: actionId }), opts?.groupId), 'getConnectorCardAction', 'GET', opts),
      finishConnectorCardAction: (id, cid, cardId, actionId, cancel, opts) =>
        send(conversation(id, cid) + '/connector-cards/' + segment(cardId) + '/action' + groupQuery(opts),
          'finishConnectorCardAction', 'POST', opts, {
            actionId, cancel,
            ...(!cancel && opts?.verificationCode?.trim() ? { verificationCode: opts.verificationCode.trim() } : {}),
          }),
    };
    return {
      ...cards,
      authorizeConnector: (botId: string, cid: string | undefined, key: string, opts?: ConversationRequestOptions) =>
        send<{ authorization: BotConnectorAuthorization }>(`${connector(botId, cid, key)}/authorize` + groupQuery(opts),
          'authorizeConnector', 'POST', opts),
      completeConnectorAuthorization: (botId: string, cid: string | undefined, attemptToken: string, opts?: ConversationRequestOptions) =>
        send<BotConnectorStatus>(`${grantPath(botId, cid)}/oauth-result` + groupQuery(opts),
          'completeConnectorAuthorization', 'POST', opts, { attemptToken }),
      getConnectorStatus: (botId: string, cid: string | undefined, key: string, opts?: ConversationRequestOptions) =>
        send<BotConnectorStatus>(connector(botId, cid, key) + groupQuery(opts), 'getConnectorStatus', 'GET', opts),
    };
  }
  const connectors = connectorRequests(json);
  const authorize = createSuperunAuthorizer();
  const conversations: BotTransport = {
    prepare: (id, opts) => json(bot(id) + '/prepare', 'prepare', 'POST', opts, {}),
    listConversations: (id, opts) => json(bot(id) + '/conversations' + eventQuery(opts), 'listConversations', 'GET', opts),
    createConversation: (id, opts) => json(bot(id) + '/conversations' + groupQuery(opts), 'createConversation', 'POST', opts, {
      fileIds: opts?.fileIds,
      memoryStoreIds: opts?.memoryStoreIds,
      ...(opts?.isDefault === undefined ? {} : { isDefault: opts.isDefault }),
    }),
    getConversation: (id, cid, opts) => json(conversation(id, cid) + groupQuery(opts), 'getConversation', 'GET', opts),
    archiveConversation: (id, cid, opts) =>
      json<BotArchivedConversation>(conversation(id, cid) + groupQuery(opts), 'archiveConversation', 'DELETE', opts),
    listEvents: (id, cid, opts) => events(conversation(id, cid) + '/events' + eventQuery(opts), 'listEvents', 'GET', opts),
    listBotEvents: (id, cid, opts) => events(conversation(id, cid) + '/bot-events' + eventQuery(opts), 'listBotEvents', 'GET', opts),
    sendMessage: (id, cid, message, opts) => events(conversation(id, cid) + '/messages' + groupQuery(opts), 'sendMessage', 'POST', opts, message),
    downloadConversationFile: async (id, cid, fid, opts) =>
      await request(conversation(id, cid) + '/files/' + segment(fid) + '/content' + groupQuery(opts), 'downloadConversationFile', 'GET', opts, undefined, true) as Blob,
    submitConnectorCardSecrets: (id, cid, cardId, actionId, secrets, opts) =>
      json(conversation(id, cid) + '/connector-cards/' + segment(cardId) + '/secrets' + groupQuery(opts),
        'submitConnectorCardSecrets', 'POST', opts, { actionId, secrets: { ...secrets } }),
    interrupt: (id, cid, opts) => events(conversation(id, cid) + '/stop' + groupQuery(opts), 'interrupt', 'POST', opts, {}),
    openEventStream: (id, cid, opts) => openStream(conversation(id, cid) + '/events/stream' + groupQuery(opts), opts),
    openBotStream: (id, cid, opts) => openStream(
      conversation(id, cid) + '/bot-stream' + eventQuery({ after: opts?.lastEventId, groupId: opts?.groupId }), opts,
    ),
  };
  function uploadFileDirect(input: BotFileUploadInput, opts?: BotFileUploadOptions): Promise<BotFile>;
  function uploadFileDirect(
    botId: string,
    conversationId: string,
    input: BotFileUploadInput,
    opts?: ConversationRequestOptions,
  ): Promise<BotFile>;
  async function uploadFileDirect(
    first: string | BotFileUploadInput,
    second?: string | BotFileUploadOptions,
    third?: BotFileUploadInput,
    fourth?: ConversationRequestOptions,
  ): Promise<BotFile> {
    const operation = 'uploadFileDirect';
    const ossFetcher = options.ossFetch ?? globalThis.fetch.bind(globalThis);
    if (typeof first !== 'string') {
      const opts = second as BotFileUploadOptions | undefined;
      return uploadToOss(
        first,
        body => {
          const payload = 'upload_token' in body
            ? body
            : {
                ...body,
                ...(opts?.botId ? { bot_id: opts.botId } : {}),
                ...(opts?.groupId ? { group_id: opts.groupId } : {}),
              };
          return json<OssUploadAuthorization>('/file-uploads/authorize', operation, 'POST', opts, payload);
        },
        uploadToken => json<BotFile>('/files/register', operation, 'POST', opts, { upload_token: uploadToken }),
        ossFetcher,
        opts?.signal,
      );
    }
    const botId = first;
    const conversationId = second as string;
    const input = third!;
    const opts = fourth;
    if (opts?.groupId !== undefined) {
      throw new BotSdkError('Direct attachment upload requires an individual conversation', { operation, outcome: 'rejected' });
    }
    const path = conversation(botId, conversationId);
    return uploadToOss(
      input,
      body => json<OssUploadAuthorization>(path + '/file-uploads/authorize', operation, 'POST', opts, body),
      uploadToken => json<BotFile>(path + '/files/register', operation, 'POST', opts, { upload_token: uploadToken }),
      ossFetcher,
      opts?.signal,
    );
  }
  const transport = {
    ...conversations,
    ...connectors,
    issueIdentityKey: (id: string, opts?: IssueIdentityKeyOptions) => issueIdentityKey(id, opts),
    async ensureSuperunAuthorization(input: SuperunAuthorizationOptions): Promise<SuperunAuthorizationResult> {
      const { identityId } = input;
      if (identityId === undefined) return authorize(input, () => transport);
      const headers = await readHeaders();
      const project = projectSessionFromKey(headers.get('Authorization'));
      if (project && input.projectSessionId !== undefined && input.projectSessionId !== project) {
        return { status: 'authorization_required', reason: 'project_required' };
      }
      return authorize({ ...input, projectSessionId: project ?? input.projectSessionId }, async signal => {
        const token = await issueIdentityKey(identityId, { signal }, jsonRequests(headers));
        if (!token.key?.startsWith('bot_ik_') || token.identityId !== identityId) {
          throw new BotSdkError('Invalid temporary key', { operation: 'issueIdentityKey' });
        }
        return connectorRequests(jsonRequests(new Headers({ Authorization: 'Bearer ' + token.key })));
      });
    },
    async openDesktop(botId: string, conversationId: string, opts?: ConversationRequestOptions) {
      const path = conversation(botId, conversationId) + '/desktop';
      const group = groupQuery(opts);
      const access = await json<DesktopAccessResponse>(path + '/access' + group, 'openDesktop', 'POST', opts);
      return createDesktopView(access, options =>
        json<DesktopControlResponse>(path + '/control' + group, 'requestDesktopControl', 'POST',
          options, { viewerToken: access.viewerToken }));
    },
    listGroupEvents: (id: string, opts?: EventPageOptions) =>
      events(group(id) + '/group-events' + eventQuery(opts), 'listGroupEvents', 'GET', opts),
    openGroupStream: (id: string, opts?: StreamOptions) =>
      openStream(group(id) + '/group-stream' + eventQuery({ after: opts?.lastEventId }), opts),
    async sendGroupMessage(id: string, message: BotGroupMessageInput, opts?: BotGroupSendOptions): Promise<BotGroupDelivery> {
      const operation = 'sendGroupMessage';
      const result = await json<Partial<BotGroupDelivery>>(group(id) + '/messages', operation, 'POST', opts, message);
      if (!Array.isArray(result?.data) || typeof result.message_id !== 'string' ||
          typeof result.conversation_id !== 'string' || result.delivery_status !== 'accepted') {
        throw new BotSdkError('Invalid group delivery receipt', { operation, outcome: 'unknown' });
      }
      return { ...result, data: result.data, message_id: result.message_id,
        conversation_id: result.conversation_id, delivery_status: result.delivery_status };
    },
    archiveGroupDefaultConversations: (id: string, opts?: RequestOptions) =>
      json<BotArchivedGroupConversations>(group(id) + '/conversations/default_conversation', 'archiveGroupDefaultConversations', 'DELETE', opts),
    resolveIdentity: (identity: BotIdentitySelection, opts?: RequestOptions) =>
      json<BotIdentity>('/identities/resolve', 'resolveIdentity', 'POST', opts, identity),
    ensureAdminIdentity: (opts?: RequestOptions) =>
      json<BotIdentity>('/identities/resolve', 'ensureAdminIdentity', 'POST', opts, { externalId: 'admin', applicationId: 'admin' }),
    createPublicIdentity: (identity: BotIdentitySelection, opts?: RequestOptions) =>
      json<BotIdentity>('/identities/public', 'createPublicIdentity', 'POST', opts, identity),
    getIdentity: (id: string, opts?: RequestOptions) =>
      json<BotIdentity>(identityPath(id), 'getIdentity', 'GET', opts),
    getIdentityAccess: (id: string, opts?: RequestOptions) =>
      json<BotIdentityAccess>(`${identityPath(id)}/access`, 'getIdentityAccess', 'GET', opts),
    replaceIdentityAccess: (id: string, access: BotIdentityAccess, opts?: RequestOptions) =>
      json<void>(`${identityPath(id)}/access`, 'replaceIdentityAccess', 'PUT', opts, access),
    revokeIdentityKey: (id: string, opts?: RequestOptions) =>
      json<void>(`/identity-keys/${segment(id)}`, 'revokeIdentityKey', 'DELETE', opts),
    listAssets: (botId: string, opts?: RequestOptions) =>
      json<BotPage<BotAsset>>(`${bot(botId)}/assets`, 'listAssets', 'GET', opts),
    unlinkAsset: (botId: string, type: BotAssetType, id: string, opts?: RequestOptions) =>
      json<void>(`${bot(botId)}/assets/${segment(type)}/${segment(id)}`, 'unlinkAsset', 'DELETE', opts),
    uploadFile: (botId: string, conversationId: string, input: { file: Blob; filename?: string }, opts?: ConversationRequestOptions) =>
      json<BotFile>(`${conversation(botId, conversationId)}/files` + groupQuery(opts), 'uploadFile', 'POST', opts, fileForm(input)),
    uploadFileDirect,
    async getFileDownloadUrl(fileId: string, opts?: BotFileDownloadUrlOptions): Promise<BotFileDownloadUrl> {
      const params = new URLSearchParams();
      if (opts?.disposition) params.set('disposition', opts.disposition);
      if (opts?.variant) params.set('variant', opts.variant);
      const query = params.toString();
      const result = await json<BotFileDownloadUrl>(
        `/files/${segment(fileId)}/download-url${query ? `?${query}` : ''}`,
        'getFileDownloadUrl',
        'GET',
        opts,
      );
      if (typeof result?.url !== 'string' || typeof result?.expires_at !== 'string') {
        throw new BotSdkError('Invalid file download URL response', { operation: 'getFileDownloadUrl' });
      }
      assertSignedOssUrl(result.url, 'getFileDownloadUrl');
      return result;
    },
    fetchSignedFile: (url: string, opts?: RequestOptions): Promise<Blob> =>
      fetchSignedOssFile(url, options.ossFetch ?? globalThis.fetch.bind(globalThis), opts?.signal),
    uploadAssetFile: (botId: string, input: { file: Blob; filename?: string }, opts?: RequestOptions) =>
      json<BotFile>(`${bot(botId)}/files`, 'uploadAssetFile', 'POST', opts, fileForm(input)),
    getFile: (botId: string, id: string, opts?: RequestOptions) =>
      json<BotFile>(file(botId, id), 'getFile', 'GET', opts),
    downloadFile: async (botId: string, id: string, opts?: RequestOptions) =>
      await request(`${file(botId, id)}/content`, 'downloadFile', 'GET', opts, undefined, true) as Blob,
    deleteFile: (botId: string, id: string, opts?: RequestOptions) =>
      json<void>(file(botId, id), 'deleteFile', 'DELETE', opts),
    createMemoryStore: (botId: string, name: string, opts?: RequestOptions) =>
      json<BotMemoryStore>(`${bot(botId)}/memory-stores`, 'createMemoryStore', 'POST', opts, { name }),
    getMemoryStore: (botId: string, id: string, opts?: RequestOptions) =>
      json<BotMemoryStore>(store(botId, id), 'getMemoryStore', 'GET', opts),
    renameMemoryStore: (botId: string, id: string, name: string, opts?: RequestOptions) =>
      json<BotMemoryStore>(store(botId, id), 'renameMemoryStore', 'POST', opts, { name }),
    deleteMemoryStore: (botId: string, id: string, opts?: RequestOptions) =>
      json<void>(store(botId, id), 'deleteMemoryStore', 'DELETE', opts),
    listMemories: (botId: string, storeId: string, opts?: PageOptions) =>
      json<BotPage<BotMemory>>(`${store(botId, storeId)}/memories${pageQuery(opts?.page)}`, 'listMemories', 'GET', opts),
    createMemory: (botId: string, storeId: string, content: string, opts?: RequestOptions) =>
      json<BotMemory>(`${store(botId, storeId)}/memories`, 'createMemory', 'POST', opts, { content }),
    getMemory: (botId: string, storeId: string, id: string, opts?: RequestOptions) =>
      json<BotMemory>(memory(botId, storeId, id), 'getMemory', 'GET', opts),
    updateMemory: (botId: string, storeId: string, id: string, input: { content: string; expectedContentSha256: string }, opts?: RequestOptions) =>
      json<BotMemory>(memory(botId, storeId, id), 'updateMemory', 'POST', opts, input),
    deleteMemory: (botId: string, storeId: string, id: string, opts?: RequestOptions) =>
      json<void>(memory(botId, storeId, id), 'deleteMemory', 'DELETE', opts),
    listConnections: (botId: string, opts?: RequestOptions) =>
      json<BotPage<string>>(`${bot(botId)}/connections`, 'listConnections', 'GET', opts),
    selectConnectorVault: (botId: string, cid: string, key: string, vaultId: string, opts?: RequestOptions) =>
      json<void>(`${connector(botId, cid, key)}/select`, 'selectConnectorVault', 'POST', opts, { vaultId }),
    unlinkConnection: (botId: string, vaultId: string, opts?: RequestOptions) =>
      json<void>(`${bot(botId)}/connections/${segment(vaultId)}`, 'unlinkConnection', 'DELETE', opts),
    createCloudComputer: (botId: string, input: BotCloudComputerInput, opts?: RequestOptions) =>
      json<BotCloudComputer>(`${bot(botId)}/cloud-computers`, 'createCloudComputer', 'POST', opts, input),
    getCloudComputer: (botId: string, id: string, opts?: RequestOptions) =>
      json<BotCloudComputer>(computer(botId, id), 'getCloudComputer', 'GET', opts),
    connectCloudComputer: (botId: string, id: string, opts?: RequestOptions) =>
      json<{ connectPath: string }>(`${computer(botId, id)}/connection`, 'connectCloudComputer', 'POST', opts),
    startCloudComputer: (botId: string, id: string, input: { timeout?: number } = {}, opts?: RequestOptions) =>
      json<BotCloudComputer>(`${computer(botId, id)}/start`, 'startCloudComputer', 'POST', opts, input),
    stopCloudComputer: (botId: string, id: string, opts?: RequestOptions) =>
      json<BotCloudComputer>(`${computer(botId, id)}/stop`, 'stopCloudComputer', 'POST', opts),
    deleteCloudComputer: (botId: string, id: string, opts?: RequestOptions) =>
      json<{ sandboxId: string; deleted: boolean }>(computer(botId, id), 'deleteCloudComputer', 'DELETE', opts),
  };
  return transport;
}

export type BotHttpTransport = ReturnType<typeof createBotHttpTransport>;

function retryableStatus(status: number) {
  return [408, 425, 429].includes(status) || status >= 500;
}

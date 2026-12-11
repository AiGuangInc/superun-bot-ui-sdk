import { BotSdkError } from './errors.js';
import type { BotFile } from './types.js';

interface SignedOssRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface OssUploadAuthorization {
  upload_token: string;
  part_size: number;
  parts: Array<SignedOssRequest & { part_number: number }>;
  complete: SignedOssRequest;
  abort: SignedOssRequest;
}

export type OssAuthorizeInput = { filename: string; mime_type: string; size_bytes: number } |
  { upload_token: string; part_numbers: number[] };

const operation = 'uploadFileDirect';
const batchSize = 32;
const parallelParts = 4;
const refreshAfterMs = 14 * 60 * 1000;
const ossHostPattern = /^[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/;

export function isSignedFileEndpointUnsupported(error: unknown): boolean {
  return error instanceof BotSdkError && (error.status === 404 || error.status === 501);
}

export function isBotThumbnailUnsupported(error: unknown): boolean {
  return error instanceof BotSdkError && (
    error.status === 400 || error.status === 422 || error.code === 'thumbnail_unsupported'
  );
}

export function assertSignedOssUrl(rawUrl: string, op: string): URL {
  let url: URL;
  try { url = new URL(rawUrl); }
  catch { throw new BotSdkError('Invalid signed OSS URL', { operation: op, outcome: 'rejected' }); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !ossHostPattern.test(url.hostname)) {
    throw new BotSdkError('Invalid signed OSS URL', { operation: op, outcome: 'rejected' });
  }
  return url;
}

export async function fetchSignedOssFile(
  rawUrl: string,
  fetchOss: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  signal?: AbortSignal,
): Promise<Blob> {
  const op = 'fetchSignedFile';
  assertSignedOssUrl(rawUrl, op);
  let response: Response;
  try {
    response = await fetchOss(rawUrl, {
      method: 'GET',
      signal,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  } catch (cause) {
    signal?.throwIfAborted();
    throw new BotSdkError('The signed file request did not return a response', { operation: op, retryable: true, cause });
  }
  if (!response.ok) {
    throw new BotSdkError(`Signed file fetch failed (HTTP ${response.status})`, {
      operation: op,
      status: response.status,
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    });
  }
  return response.blob();
}

async function registerWithRetry(
  register: (uploadToken: string) => Promise<BotFile>,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<BotFile> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await register(uploadToken);
    } catch (error) {
      const retryable = error instanceof BotSdkError && (
        error.status === 409 || (error.status !== undefined && error.status >= 500) ||
        (error.status === undefined && error.outcome === 'unknown')
      );
      if (!retryable || attempt === 2 || signal?.aborted) throw error;
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
}

export async function uploadToOss(
  { file, filename }: { file: Blob; filename?: string },
  authorize: (input: OssAuthorizeInput) => Promise<OssUploadAuthorization>,
  register: (uploadToken: string) => Promise<BotFile>,
  fetchOss: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<BotFile> {
  if (file.size === 0) throw new BotSdkError('The attachment is empty', { operation, outcome: 'rejected' });
  signal?.throwIfAborted();
  const name = filename ?? ('name' in file && typeof file.name === 'string' ? file.name : 'blob');
  let signedAt = Date.now();
  let authorization = await authorize({ filename: name, mime_type: file.type || 'application/octet-stream', size_bytes: file.size });
  const { upload_token: uploadToken, part_size: partSize } = authorization;
  const partCount = Math.ceil(file.size / partSize);
  const refresh = async (numbers: number[]) => {
    signal?.throwIfAborted();
    signedAt = Date.now();
    authorization = await authorize({ upload_token: uploadToken, part_numbers: numbers });
  };
  const manifest: string[] = [];

  try {
    if (!Number.isSafeInteger(partSize) || partSize <= 0 || partCount > 10_000) {
      throw new BotSdkError('Invalid OSS part size', { operation, outcome: 'rejected' });
    }
    for (let first = 1; first <= partCount; first += batchSize) {
      let pending = Array.from({ length: Math.min(batchSize, partCount - first + 1) }, (_, index) => first + index);
      for (let attempt = 0; pending.length > 0; attempt++) {
        if (first !== 1 || attempt !== 0) await refresh(pending);
        const requests = new Map(authorization.parts.map(part => [part.part_number, part]));
        const failed: number[] = [];
        for (let offset = 0; offset < pending.length; offset += parallelParts) {
          signal?.throwIfAborted();
          const numbers = pending.slice(offset, offset + parallelParts);
          const results = await Promise.allSettled(numbers.map(async number => {
            const signed = requests.get(number);
            if (!signed) throw new BotSdkError('Missing signed OSS part', { operation, outcome: 'rejected' });
            const startByte = (number - 1) * partSize;
            const response = await fetchSignedOss(fetchOss, 'PUT', signed, file.slice(startByte, startByte + partSize), signal);
            const etag = response.headers.get('ETag');
            if (!etag || !/^(?:"[0-9a-f]{32}"|[0-9a-f]{32})$/i.test(etag)) {
              throw new BotSdkError('Missing or invalid OSS part ETag', { operation, outcome: 'rejected' });
            }
            manifest[number - 1] = `<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag></Part>`;
          }));
          signal?.throwIfAborted();
          results.forEach((result, index) => {
            if (result.status === 'fulfilled') return;
            if (!(result.reason instanceof BotSdkError && result.reason.retryable) || attempt === 2) throw result.reason;
            failed.push(numbers[index]!);
          });
        }
        pending = failed;
      }
    }
    if (Date.now() - signedAt >= refreshAfterMs) await refresh([]);
    signal?.throwIfAborted();
  } catch (error) {
    void fetchSignedOss(fetchOss, 'DELETE', authorization.abort).catch(() => undefined);
    throw error;
  }

  try {
    const xml = `<CompleteMultipartUpload>${manifest.join('')}</CompleteMultipartUpload>`;
    const response = await fetchSignedOss(fetchOss, 'POST', authorization.complete, xml, signal);
    if (!/<CompleteMultipartUploadResult(?:[\s>])/u.test(await response.text())) {
      throw new BotSdkError('OSS did not confirm multipart completion', { operation, outcome: 'unknown' });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof BotSdkError && error.outcome === 'rejected') {
      void fetchSignedOss(fetchOss, 'DELETE', authorization.abort).catch(() => undefined);
      throw error;
    }
    // Check whether OSS accepted completion before surfacing a missing response.
    try { return await registerWithRetry(register, uploadToken, signal); }
    catch { throw error instanceof BotSdkError ? error : new BotSdkError('The OSS completion response was lost', { operation, outcome: 'unknown' }); }
  }
  return registerWithRetry(register, uploadToken, signal);
}

async function fetchSignedOss(
  fetchOss: typeof globalThis.fetch, method: 'PUT' | 'POST' | 'DELETE', signed: SignedOssRequest,
  body?: BodyInit, signal?: AbortSignal,
) {
  assertSignedOssUrl(signed.url, operation);
  const headers = new Headers();
  for (const [name, value] of Object.entries(signed.headers ?? {})) {
    if (['content-type', 'x-oss-forbid-overwrite'].includes(name.toLowerCase())) headers.set(name, value);
  }
  let response: Response;
  try {
    response = await fetchOss(signed.url, {
      method, headers, body, signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    });
  } catch {
    signal?.throwIfAborted();
    throw new BotSdkError(`OSS ${method} did not return a response`, { operation, retryable: method === 'PUT', outcome: 'unknown' });
  }
  if (!response.ok) {
    const status = response.status;
    const unavailable = status === 408 || status >= 500;
    throw new BotSdkError(`OSS ${method} failed (HTTP ${status})`, {
      operation, status, retryable: method === 'PUT' && (unavailable || status === 403 || status === 429),
      outcome: unavailable ? 'unknown' : 'rejected',
    });
  }
  return response;
}

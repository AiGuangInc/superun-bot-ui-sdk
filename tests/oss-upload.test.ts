import { expect, it, vi } from 'vitest';
import { createBotHttpTransport, createBotIdentityTransport } from '../src/core/index.js';

const objectUrl = 'https://test-bucket.oss-cn-beijing.aliyuncs.com/object?uploadId=test';
const ticket = 'upload-ticket';
const etag = '"' + 'a'.repeat(32) + '"';
const complete = '<CompleteMultipartUploadResult></CompleteMultipartUploadResult>';

function authorization(partSize: number, numbers: number[]) {
  return {
    upload_token: ticket,
    part_size: partSize,
    parts: numbers.map(number => ({
      part_number: number, url: `${objectUrl}&partNumber=${number}`,
      headers: { 'Content-Type': 'application/octet-stream', Authorization: 'should-not-be-forwarded' },
    })),
    complete: { url: objectUrl, headers: { 'Content-Type': 'application/xml', 'x-oss-forbid-overwrite': 'true' } },
    abort: { url: objectUrl },
  };
}

it('uploads large attachment bytes directly to OSS and registers only the token with Gateway', async () => {
  const partSize = 16 * 1024 ** 2;
  const size = 20 * 1024 ** 2;
  const file = new Blob([new Uint8Array(size)], { type: 'text/plain' });
  const receipt = { id: 'file-one', filename: 'large.txt', mime_type: 'text/plain', size_bytes: size };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(authorization(partSize, [1, 2])))
    .mockResolvedValueOnce(Response.json(receipt));
  const ossFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
    init?.method === 'POST' ? new Response(complete) : new Response(null, { headers: { ETag: etag } }));
  const transport = createBotIdentityTransport({
    baseUrl: '/bot-runtime', identity: { externalId: 'user', applicationId: 'app' }, fetch, ossFetch,
    getTemporaryToken: async () => ({ key: 'bot_ik_fixture', expiresAt: Date.now() + 60_000 }),
  });
  const signal = new AbortController().signal;
  await expect(transport.uploadFileDirect('bot-one', 'session/one', { file, filename: 'large.txt' }, { signal })).resolves.toEqual(receipt);
  expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/bot-runtime/bots/bot-one/conversations/session%2Fone/file-uploads/authorize',
      { filename: 'large.txt', mime_type: 'text/plain', size_bytes: size }],
    ['/bot-runtime/bots/bot-one/conversations/session%2Fone/files/register', { upload_token: ticket }],
  ]);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer bot_ik_fixture');
  for (const [, init] of ossFetch.mock.calls) {
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal });
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  }
  expect(ossFetch.mock.calls.slice(0, 2).map(([, init]) => (init?.body as Blob).size)).toEqual([partSize, size - partSize]);
  expect(ossFetch.mock.calls[2]?.[1]?.body).toBe('<CompleteMultipartUpload>' + [1, 2].map(number =>
    `<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag></Part>`).join('') + '</CompleteMultipartUpload>');
});

it('renews only failed parts and the next batch, then registers after losing the completion response', async () => {
  const firstParts = Array.from({ length: 32 }, (_, index) => index + 1);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(authorization(1, firstParts)))
    .mockResolvedValueOnce(Response.json(authorization(1, [5])))
    .mockResolvedValueOnce(Response.json(authorization(1, [33])))
    .mockResolvedValueOnce(Response.json({ id: 'completed' }));
  let fifthPartCalls = 0;
  const ossFetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (init?.method === 'POST') throw new TypeError('network response lost');
    if (String(url).endsWith('&partNumber=5') && ++fifthPartCalls === 1) return new Response(null, { status: 403 });
    return new Response(null, { headers: { ETag: etag } });
  });
  const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch, ossFetch });
  await expect(transport.uploadFileDirect('one', 'session', { file: new Blob(['a'.repeat(33)]) })).resolves.toEqual({ id: 'completed' });
  expect(fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { upload_token: ticket, part_numbers: [5] }, { upload_token: ticket, part_numbers: [33] }, { upload_token: ticket },
  ]);
  expect(ossFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  expect(ossFetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(34);
});

it('rejects an unexpected OSS destination before sending bytes and aborts the signed upload', async () => {
  const signed = authorization(1, [1]);
  signed.parts[0]!.url = 'https://test-bucket.oss-cn-beijing.aliyuncs.com.example.test/object';
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(signed));
  const ossFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
  const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch, ossFetch });
  await expect(transport.uploadFileDirect('one', 'session', { file: new Blob(['a']) })).rejects.toThrow('Invalid signed OSS URL');
  expect(fetch).toHaveBeenCalledOnce();
  expect(ossFetch).toHaveBeenCalledExactlyOnceWith(objectUrl, expect.objectContaining({ method: 'DELETE' }));
});

it('keeps the existing multipart upload available to groups and BFF transports', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: 'legacy' }));
  const transport = createBotHttpTransport({ baseUrl: '/api/bot', fetch });
  const input = { file: new Blob(['a']), filename: 'legacy.txt' };
  const options = { groupId: 'old/group' };
  await expect(transport.uploadFileDirect('one', 'session', input, options)).rejects.toMatchObject({ outcome: 'rejected' });
  await expect(transport.uploadFile('one', 'session', input, options)).resolves.toEqual({ id: 'legacy' });
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/bot/bots/one/conversations/session/files?group_id=old%2Fgroup',
    expect.objectContaining({ body: expect.any(FormData) }));
});

it('supports conversation-less direct upload with botId, groupId, or bare identity without repeating scope on resume/register', async () => {
  const receipt = { id: 'file-scoped', filename: 'video.mp4', mime_type: 'video/mp4', size_bytes: 33 };
  const fetch = vi.fn<typeof globalThis.fetch>()
    // 1. botId with resume batch + 409 register retry
    .mockResolvedValueOnce(Response.json(authorization(1, Array.from({ length: 32 }, (_, i) => i + 1))))
    .mockResolvedValueOnce(Response.json(authorization(1, [33])))
    .mockResolvedValueOnce(Response.json({ detail: 'still committing' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(receipt))
    // 2. groupId only
    .mockResolvedValueOnce(Response.json(authorization(16, [1])))
    .mockResolvedValueOnce(Response.json(receipt))
    // 3. bare identity
    .mockResolvedValueOnce(Response.json(authorization(16, [1])))
    .mockResolvedValueOnce(Response.json(receipt));
  const ossFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
    init?.method === 'POST' ? new Response(complete) : new Response(null, { headers: { ETag: etag } }));
  const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch, ossFetch });

  await expect(transport.uploadFileDirect(
    { file: new Blob(['a'.repeat(33)], { type: 'video/mp4' }), filename: 'video.mp4' },
    { botId: 'bot_1' },
  )).resolves.toEqual(receipt);
  await expect(transport.uploadFileDirect(
    { file: new Blob(['clip'], { type: 'video/mp4' }), filename: 'group.mp4' },
    { groupId: 'grp_1' },
  )).resolves.toEqual(receipt);
  await expect(transport.uploadFileDirect(
    { file: new Blob(['clip'], { type: 'video/mp4' }), filename: 'bare.mp4' },
  )).resolves.toEqual(receipt);

  expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/bot-runtime/file-uploads/authorize', { filename: 'video.mp4', mime_type: 'video/mp4', size_bytes: 33, bot_id: 'bot_1' }],
    ['/bot-runtime/file-uploads/authorize', { upload_token: ticket, part_numbers: [33] }],
    ['/bot-runtime/files/register', { upload_token: ticket }],
    ['/bot-runtime/files/register', { upload_token: ticket }],
    ['/bot-runtime/file-uploads/authorize', { filename: 'group.mp4', mime_type: 'video/mp4', size_bytes: 4, group_id: 'grp_1' }],
    ['/bot-runtime/files/register', { upload_token: ticket }],
    ['/bot-runtime/file-uploads/authorize', { filename: 'bare.mp4', mime_type: 'video/mp4', size_bytes: 4 }],
    ['/bot-runtime/files/register', { upload_token: ticket }],
  ]);
});

it('fetches single-parameter signed download URLs and validates OSS hosts on download and fetch', async () => {
  const signedUrl = 'https://test-bucket.oss-cn-beijing.aliyuncs.com/openma/managed-files/tn/file_1?x-oss-signature=abc';
  const payload = {
    url: signedUrl,
    expires_at: '2026-12-01T14:00:00.000Z',
    filename: 'report.pdf',
    mime_type: 'application/pdf',
    size_bytes: 12,
  };
  const thumbPayload = {
    url: signedUrl + '&x-oss-process=video%2Fsnapshot',
    expires_at: '2026-12-01T14:00:00.000Z',
    filename: 'clip.mp4',
    mime_type: 'image/jpeg',
    source_mime_type: 'video/mp4',
    size_bytes: 4096,
  };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(payload))
    .mockResolvedValueOnce(Response.json(thumbPayload))
    .mockResolvedValueOnce(Response.json({ ...payload, url: 'https://evil.example.com/file_1' }));
  const ossFetch = vi.fn<typeof globalThis.fetch>(async () => new Response('pdf-bytes', { status: 200 }));
  const transport = createBotHttpTransport({ baseUrl: '/bot-runtime', fetch, ossFetch });

  await expect(transport.getFileDownloadUrl('file_1', { disposition: 'inline' })).resolves.toEqual(payload);
  expect(fetch).toHaveBeenCalledWith('/bot-runtime/files/file_1/download-url?disposition=inline', expect.objectContaining({ method: 'GET' }));

  await expect(transport.getFileDownloadUrl('file_vid', { disposition: 'inline', variant: 'thumbnail' })).resolves.toEqual(thumbPayload);
  expect(fetch).toHaveBeenCalledWith(
    '/bot-runtime/files/file_vid/download-url?disposition=inline&variant=thumbnail',
    expect.objectContaining({ method: 'GET' }),
  );

  const blob = await transport.fetchSignedFile(signedUrl);
  expect(await blob.text()).toBe('pdf-bytes');
  expect(ossFetch).toHaveBeenCalledWith(signedUrl, expect.objectContaining({
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  }));

  await expect(transport.getFileDownloadUrl('file_1')).rejects.toThrow('Invalid signed OSS URL');
  await expect(transport.fetchSignedFile('https://evil.example.com/file_1')).rejects.toThrow('Invalid signed OSS URL');
});

import { WhatsappGraphError, WhatsappTemplatesGraphClient } from './whatsapp-templates-graph.client';

const CREDS = { waba_id: 'waba-1', access_token: 'secret-token', graph_version: 'v23.0' };

function respond(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
  } as Response);
}

describe('WhatsappTemplatesGraphClient', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('follows the next page only on Meta\'s Graph host (the URL carries the token)', async () => {
    fetchMock
      .mockReturnValueOnce(
        respond({ data: [{ id: '1', name: 'a' }], paging: { next: 'https://graph.facebook.com/v23.0/next?after=x' } }),
      )
      .mockReturnValueOnce(
        respond({ data: [{ id: '2', name: 'b' }], paging: { next: 'https://evil.example.com/steal' } }),
      );
    const rows = await new WhatsappTemplatesGraphClient().list(CREDS);
    expect(rows.map((row) => row.id)).toEqual(['1', '2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('https://graph.facebook.com/'))).toBe(true);
  });

  it('uploads a header file with the Resumable Upload API and returns its handle', async () => {
    fetchMock
      .mockReturnValueOnce(respond({ id: 'upload:abc' }))
      .mockReturnValueOnce(respond({ h: '4::handle' }));
    const handle = await new WhatsappTemplatesGraphClient().uploadMedia(CREDS, 'app-1', {
      buffer: Buffer.from('pdf-bytes'),
      mimetype: 'application/pdf',
      filename: 'catalogo.pdf',
    });
    expect(handle).toBe('4::handle');
    const [sessionUrl] = fetchMock.mock.calls[0];
    expect(String(sessionUrl)).toBe(
      'https://graph.facebook.com/v23.0/app-1/uploads?file_name=catalogo.pdf&file_length=9&file_type=application%2Fpdf',
    );
    const [uploadUrl, init] = fetchMock.mock.calls[1];
    expect(String(uploadUrl)).toBe('https://graph.facebook.com/v23.0/upload:abc');
    expect(init.headers).toMatchObject({ Authorization: 'OAuth secret-token', file_offset: '0' });
  });

  it('uploads a message file to the number and returns only its id', async () => {
    fetchMock.mockReturnValueOnce(respond({ id: '987' }));
    const id = await new WhatsappTemplatesGraphClient().uploadMessageMedia(CREDS, 'phone-1', {
      buffer: Buffer.from('pdf-bytes'),
      mimetype: 'application/pdf',
      filename: 'cierre.pdf',
    });
    expect(id).toBe('987');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://graph.facebook.com/v23.0/phone-1/media');
    expect(init.headers).toEqual({ Authorization: 'Bearer secret-token' });
    const file = init.body.get('file') as File;
    expect([init.body.get('messaging_product'), file.name, file.type, await file.text()]).toEqual([
      'whatsapp',
      'cierre.pdf',
      'application/pdf',
      'pdf-bytes',
    ]);
  });

  it('fails clearly when Meta does not open the upload session', async () => {
    fetchMock.mockReturnValueOnce(respond({ error: { message: 'Invalid app' } }, 400));
    await expect(
      new WhatsappTemplatesGraphClient().uploadMedia(CREDS, 'app-1', {
        buffer: Buffer.from('x'),
        mimetype: 'image/png',
        filename: 'a.png',
      }),
    ).rejects.toBeInstanceOf(WhatsappGraphError);
  });
});

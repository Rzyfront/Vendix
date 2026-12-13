import { RequestContextService } from '@common/context/request-context.service';
import { PaymentNoticeRawService } from './payment-notice-raw.service';

const STORE_ID = 7;
const BUCKET = 'vendix-email-reception-raw';

describe('PaymentNoticeRawService (D18: original del aviso)', () => {
  let notices: { findFirst: jest.Mock };
  let audit: { log: jest.Mock };
  let read: jest.Mock;
  let service: PaymentNoticeRawService;

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run({ store_id: STORE_ID, organization_id: 1, user_id: 9, is_super_admin: false, is_owner: true }, fn);
  const future = () => new Date(Date.now() + 10 * 24 * 3_600_000);
  const row = (over: Record<string, unknown> = {}) => ({
    id: 5,
    raw_bucket: BUCKET,
    raw_key: 'inbound/abc',
    raw_expires_at: future(),
    ...over,
  });

  beforeEach(() => {
    notices = { findFirst: jest.fn() };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    read = jest.fn().mockResolvedValue(Buffer.from('From: alertas@bancolombia.com\r\n\r\nhola'));
    const config: any = { get: (key: string, fallback: string) => (key === 'EMAIL_RECEPTION_RAW_BUCKET' ? BUCKET : fallback) };
    service = new PaymentNoticeRawService({ bank_payment_notices: notices } as any, audit as any, config);
    service.storage = { read };
  });

  it('entrega el .eml del aviso de la tienda, con su vencimiento, y lo audita', async () => {
    const expires = future();
    notices.findFirst.mockResolvedValue(row({ raw_expires_at: expires }));
    const out = await run(() => service.download(5));
    expect(notices.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 5, store_id: STORE_ID } }));
    expect(read).toHaveBeenCalledWith(BUCKET, 'inbound/abc');
    expect(out.filename).toBe('aviso-banco-5.eml');
    expect(out.contents.toString()).toContain('hola');
    expect(out.expires_at).toBe(expires.toISOString());
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'payment_notice.raw_downloaded', storeId: STORE_ID, userId: 9, resourceId: 5 }),
    );
  });

  it('aviso de otra tienda o inexistente: 404 sin leer el bucket', async () => {
    notices.findFirst.mockResolvedValue(null);
    await expect(run(() => service.download(99))).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_NOT_FOUND' });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['vencido', { raw_expires_at: new Date(Date.now() - 1000) }],
    ['descartado (sin llave)', { raw_bucket: null, raw_key: null, raw_expires_at: null }],
    ['llave fuera del bucket de recepción', { raw_bucket: 'otro-bucket' }],
  ])('%s: 410 PAYVAL_NOTICE_RAW_UNAVAILABLE sin leer el bucket', async (_name, over) => {
    notices.findFirst.mockResolvedValue(row(over));
    await expect(run(() => service.download(5))).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_RAW_UNAVAILABLE' });
    expect(read).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('el objeto ya no existe en S3 (ciclo de vida): 410', async () => {
    notices.findFirst.mockResolvedValue(row());
    read.mockRejectedValue(Object.assign(new Error('gone'), { name: 'NoSuchKey' }));
    await expect(run(() => service.download(5))).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_RAW_UNAVAILABLE' });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('falla del almacenamiento: 503 reintentable, sin auditar descarga', async () => {
    notices.findFirst.mockResolvedValue(row());
    read.mockRejectedValue(new Error('timeout'));
    await expect(run(() => service.download(5))).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_RAW_STORAGE_ERROR' });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('sin contexto de tienda: no consulta nada', async () => {
    const noStore = RequestContextService.run(
      { organization_id: 1, user_id: 9, is_super_admin: false, is_owner: true } as any,
      () => service.download(5),
    );
    await expect(noStore).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
    expect(notices.findFirst).not.toHaveBeenCalled();
  });
});

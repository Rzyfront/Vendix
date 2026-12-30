import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { DINER_RECEIPT_MAX_BYTES, PaymentReceiptUploadService, STORE_RECEIPT_MAX_BYTES } from './payment-receipt-upload.service';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const PDF = Buffer.from('%PDF-1.7 fake pdf body');
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1heic')]);
const EXE_AS_JPG = Buffer.from('MZ\x90\x00 this is a windows binary');

const file = (buffer: Buffer, originalname = 'foto.jpg') =>
  ({ buffer, size: buffer.length, originalname, mimetype: 'image/jpeg' }) as Express.Multer.File;

const STORE = { id: 100, slug: 'tienda', organization_id: 1, organizations: { id: 1, slug: 'org' } };

function payment(over: Record<string, unknown> = {}) {
  return {
    id: 55,
    order_id: 9,
    state: 'pending',
    receipt_s3_key: null as string | null,
    receipt_uploaded_at: null as Date | null,
    orders: { store_id: 100, stores: STORE },
    ...over,
  };
}

function build(opts: { settings?: Record<string, unknown>; pending?: boolean; row?: unknown; count?: number } = {}) {
  const tx: any = { payments: { updateMany: jest.fn().mockResolvedValue({ count: opts.count ?? 1 }) } };
  const prisma: any = {
    payments: { findFirst: jest.fn().mockResolvedValue(opts.row === undefined ? payment() : opts.row) },
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  };
  const s3: any = { uploadFile: jest.fn().mockResolvedValue(undefined), deleteFile: jest.fn().mockResolvedValue(undefined) };
  const history: any = { record: jest.fn().mockResolvedValue({ id: 1 }) };
  const matching: any = {
    getSettings: jest.fn().mockResolvedValue({ enabled: false, ai_enabled: false, ...opts.settings }),
    isPendingValidation: jest.fn().mockResolvedValue(opts.pending ?? true),
  };
  const reuse: any = {
    recordImage: jest.fn().mockResolvedValue(undefined),
    find: jest.fn().mockResolvedValue({ reused: false, reasons: [], matches: [] }),
  };
  const events: any = { emit: jest.fn() };
  const service = new PaymentReceiptUploadService(prisma, s3, history, matching, reuse, events);
  return { service, events, prisma, tx, s3, history, matching, reuse };
}

beforeEach(() => mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 }));
afterEach(() => jest.restoreAllMocks());

describe('PaymentReceiptUploadService (QUI-1197, comprobante que sube la tienda)', () => {
  describe('aislamiento por tienda', () => {
    it('busca el pago SOLO en la tienda del contexto y en la orden indicada', async () => {
      const { service, prisma } = build();
      await service.uploadForOrderPayment(9, 55, file(PNG));
      expect(prisma.payments.findFirst.mock.calls[0][0].where).toEqual({ id: 55, order_id: 9, orders: { store_id: 100 } });
    });

    it('pago de otra tienda (o de otra orden): 404 y no sube nada', async () => {
      const { service, s3 } = build({ row: null });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_PAYMENT_NOT_FOUND',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('aunque el cliente de BD devolviera una fila de otra tienda, la rechaza', async () => {
      const { service, s3 } = build({ row: payment({ orders: { store_id: 200, stores: STORE } }) });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_PAYMENT_NOT_FOUND',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('sin tienda en el contexto no hace nada', async () => {
      mockRequestContext({ store_id: undefined as unknown as number });
      const { service, prisma } = build();
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
      expect(prisma.payments.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('archivo: tipo real y tamaño', () => {
    it('un ejecutable renombrado a .jpg se rechaza por su firma, no por el nombre', async () => {
      const { service, s3 } = build();
      await expect(service.uploadForOrderPayment(9, 55, file(EXE_AS_JPG, 'comprobante.jpg'))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_FILE_TYPE',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('más de 10 MB: rechazo con mensaje claro y sin subir', async () => {
      const { service, s3 } = build();
      const big = Buffer.concat([PNG, Buffer.alloc(STORE_RECEIPT_MAX_BYTES)]);
      await expect(service.uploadForOrderPayment(9, 55, file(big))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_TOO_LARGE',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('sin archivo: pide adjuntarlo', async () => {
      const { service } = build();
      await expect(service.uploadForOrderPayment(9, 55, undefined)).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_FILE_REQUIRED',
      });
    });

    it.each([
      ['PNG', PNG, 'image/png', 'png'],
      ['PDF', PDF, 'application/pdf', 'pdf'],
      ['HEIC (iPhone)', HEIC, 'image/heic', 'heic'],
    ])('%s: guarda con el tipo y la extensión de la firma', async (_label, buffer, mime, ext) => {
      const { service, s3 } = build();
      const out = await service.uploadForOrderPayment(9, 55, file(buffer, 'mi foto (1).jpg'));
      const [, key, contentType] = s3.uploadFile.mock.calls[0];
      expect(contentType).toBe(mime);
      expect(key).toMatch(new RegExp(`^organizations/.+/receipts/\\d{4}/\\d{2}/[0-9a-f-]{36}-mi_foto__1_\\.${ext}$`));
      expect(out.receipt_content_type).toBe(mime);
    });
  });

  it('QUI-1519: si lo que se guarda junto falla, el comprobante no queda y se borra el archivo', async () => {
    const { service, tx, s3 } = build();
    const alongside = jest.fn().mockRejectedValue(new Error('ya no cabe'));
    await expect(service.uploadForOrderPayment(9, 55, file(PNG), alongside)).rejects.toThrow('ya no cabe');
    expect(alongside).toHaveBeenCalledWith(tx);
    expect(tx.payments.updateMany).not.toHaveBeenCalled();
    expect(s3.deleteFile).toHaveBeenCalledTimes(1);
  });

  describe('QUI-1351: comprobante que sube el comensal desde su mesa', () => {
    it('queda en el pago pendiente, a nombre de «Comensal», y avisa a las pantallas de la orden', async () => {
      mockRequestContext({ store_id: 100, organization_id: 1, user_id: undefined });
      const { service, tx, history, events } = build();
      await service.uploadForDiner(9, 55, file(PNG));
      expect(tx.payments.updateMany.mock.calls[0][0].where.state).toBe('pending');
      expect(tx.payments.updateMany.mock.calls[0][0].data).not.toHaveProperty('state');
      expect(history.record.mock.calls[0][1]).toMatchObject({
        type: 'payment_receipt_uploaded',
        actorLabel: 'Comensal',
        actorType: 'customer',
      });
      expect(events.emit).toHaveBeenCalledWith('order.payments_changed', { store_id: 100, order_id: 9 });
    });

    it('un pago ya confirmado no lo recibe y no se sube nada', async () => {
      const { service, s3 } = build({ row: payment({ state: 'succeeded' }) });
      await expect(service.uploadForDiner(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_DINER_NOT_PENDING',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('más de 5 MB: el tope de la tienda en línea, con su mensaje', async () => {
      const { service, s3 } = build();
      const big = Buffer.concat([PNG, Buffer.alloc(DINER_RECEIPT_MAX_BYTES)]);
      await expect(service.uploadForDiner(9, 55, file(big))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_DINER_TOO_LARGE',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('caja confirmó mientras subía: el archivo nuevo se descarta', async () => {
      const { service, s3 } = build({ count: 0 });
      await expect(service.uploadForDiner(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_CONFLICT',
      });
      expect(s3.deleteFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('estado del pago', () => {
    it.each(['cancelled', 'failed'])('pago %s: no recibe comprobante', async (state) => {
      const { service, s3 } = build({ row: payment({ state }) });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_PAYMENT_VOID',
      });
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('pago ya confirmado (succeeded): se puede adjuntar la evidencia', async () => {
      const { service } = build({ row: payment({ state: 'succeeded' }) });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).resolves.toMatchObject({ has_receipt: true });
    });
  });

  describe('subir y reemplazar con rastro', () => {
    it('primera subida: guarda la llave y registra «payment_receipt_uploaded»', async () => {
      const { service, tx, history } = build();
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      const update = tx.payments.updateMany.mock.calls[0][0];
      expect(update.where).toMatchObject({ id: 55, order_id: 9, receipt_s3_key: null });
      expect(update.data.receipt_s3_key).toMatch(/receipts\//);
      const evt = history.record.mock.calls[0][1];
      expect(evt).toMatchObject({ orderId: 9, storeId: 100, organizationId: 1, type: 'payment_receipt_uploaded', paymentId: 55 });
      expect(evt.payload).toMatchObject({
        content_type: 'image/png',
        size_bytes: PNG.length,
        sha256: createHash('sha256').update(PNG).digest('hex'),
      });
      expect(out).toMatchObject({ payment_id: 55, order_id: 9, replaced: false, has_receipt: true });
    });

    it('reemplazo: NO borra el archivo anterior y deja su llave en el historial', async () => {
      const previousAt = new Date('2026-12-01T10:00:00Z');
      const { service, s3, history, tx } = build({
        row: payment({ receipt_s3_key: 'organizations/org/stores/tienda/receipts/old.png', receipt_uploaded_at: previousAt }),
      });
      const out = await service.uploadForOrderPayment(9, 55, file(PDF));
      expect(s3.deleteFile).not.toHaveBeenCalled();
      expect(tx.payments.updateMany.mock.calls[0][0].where.receipt_s3_key).toBe(
        'organizations/org/stores/tienda/receipts/old.png',
      );
      const evt = history.record.mock.calls[0][1];
      expect(evt.type).toBe('payment_receipt_replaced');
      expect(evt.payload).toMatchObject({
        previous_receipt_key: 'organizations/org/stores/tienda/receipts/old.png',
        previous_uploaded_at: previousAt.toISOString(),
      });
      expect(out.replaced).toBe(true);
    });

    it('otro usuario lo cambió a la vez: 409 y se borra SOLO el archivo nuevo', async () => {
      const { service, s3, history } = build({ count: 0 });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_CONFLICT',
      });
      const uploadedKey = s3.uploadFile.mock.calls[0][1];
      expect(s3.deleteFile).toHaveBeenCalledWith(uploadedKey);
      expect(history.record).not.toHaveBeenCalled();
    });

    it('commit incierto (callback terminó): conserva el archivo nuevo para conciliar', async () => {
      const { service, s3, prisma, tx } = build();
      prisma.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => {
        await fn(tx);
        throw new Error('connection lost on commit');
      });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toThrow('connection lost on commit');
      expect(s3.deleteFile).not.toHaveBeenCalled();
    });

    it('serialización abortada (P2034): borra el archivo nuevo', async () => {
      const { service, s3, prisma, tx } = build();
      prisma.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => {
        await fn(tx);
        throw new Prisma.PrismaClientKnownRequestError('abort', { code: 'P2034', clientVersion: 'x' });
      });
      await expect(service.uploadForOrderPayment(9, 55, file(PNG))).rejects.toBeInstanceOf(
        Prisma.PrismaClientKnownRequestError,
      );
      expect(s3.deleteFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('desde Pagos (ref)', () => {
    it('order_payment:<id> busca el pago sin exigir orden', async () => {
      const { service, prisma } = build();
      await service.uploadForRef('order_payment:55', file(PNG));
      expect(prisma.payments.findFirst.mock.calls[0][0].where).toEqual({ id: 55, orders: { store_id: 100 } });
    });

    it('payment_request: lo sube el cliente en su enlace (400 claro)', async () => {
      const { service, prisma } = build();
      await expect(service.uploadForRef('payment_request:4', file(PNG))).rejects.toMatchObject({
        errorCode: 'PAYVAL_RECEIPT_REQUEST_SOURCE',
      });
      expect(prisma.payments.findFirst).not.toHaveBeenCalled();
    });

    it('ref inválida: 400', async () => {
      const { service } = build();
      await expect(service.uploadForRef('cualquier-cosa', file(PNG))).rejects.toMatchObject({ errorCode: 'PAYVAL_INVALID_REF' });
    });
  });

  describe('asistente de validación (huella anti-duplicado e IA)', () => {
    it('asistente apagado: solo se guarda (sin huella ni IA)', async () => {
      const { service, reuse, matching } = build();
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      expect(reuse.recordImage).not.toHaveBeenCalled();
      expect(matching.isPendingValidation).not.toHaveBeenCalled();
      expect(out.assistant).toEqual({ active: false, ai_will_read: false, reused_in: [] });
    });

    it('asistente activo: registra la huella y avisa si el archivo ya se usó en otro pago', async () => {
      const { service, reuse } = build({ settings: { enabled: true } });
      reuse.find.mockResolvedValue({
        reused: true,
        reasons: ['same_image'],
        matches: [{ ref: 'order_payment:9', reason: 'same_image' }],
      });
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      const sha = createHash('sha256').update(PNG).digest('hex');
      expect(reuse.recordImage).toHaveBeenCalledWith({ type: 'order_payment', id: 55 }, sha);
      expect(reuse.find).toHaveBeenCalledWith({ type: 'order_payment', id: 55 }, sha, null, expect.stringMatching(/receipts\//));
      expect(out.assistant).toEqual({ active: true, ai_will_read: false, reused_in: ['order_payment:9'] });
    });

    it('IA activa y pago por validar: el barrido lo leerá (sin encolar con otra llave)', async () => {
      const { service, matching } = build({ settings: { enabled: true, ai_enabled: true } });
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      expect(matching.isPendingValidation).toHaveBeenCalledWith('order_payment:55');
      expect(out.assistant.ai_will_read).toBe(true);
    });

    it('IA activa pero el pago ya no está por validar: no se leerá', async () => {
      const { service } = build({ settings: { enabled: true, ai_enabled: true }, pending: false });
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      expect(out.assistant.ai_will_read).toBe(false);
    });

    it('un fallo del asistente no deshace la subida', async () => {
      const { service, reuse } = build({ settings: { enabled: true } });
      reuse.recordImage.mockRejectedValue(new Error('db down'));
      const out = await service.uploadForOrderPayment(9, 55, file(PNG));
      expect(out.has_receipt).toBe(true);
      expect(out.assistant.active).toBe(true);
    });
  });
});

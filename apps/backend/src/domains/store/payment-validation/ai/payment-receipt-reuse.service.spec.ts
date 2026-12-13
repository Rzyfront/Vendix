import { mockRequestContext } from 'src/testing/prisma-mock';
import { PaymentReceiptReuseService } from './payment-receipt-reuse.service';

const SHA = 'a'.repeat(64);
const reading = (over: Record<string, unknown> = {}) =>
  ({ amount: 100000, reference: 'ab-1234', ...over }) as never;

function build() {
  const prisma: any = {
    payment_receipt_fingerprints: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const receipts: any = { loadMany: jest.fn().mockResolvedValue(new Map()) };
  return { prisma, receipts, service: new PaymentReceiptReuseService(prisma, receipts) };
}

beforeEach(() => mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 }));

describe('PaymentReceiptReuseService (H9)', () => {
  it('la consulta va SIEMPRE con el store_id del contexto: nunca cruza tiendas', async () => {
    const { prisma, service } = build();
    await service.find({ type: 'order_payment', id: 10 }, SHA, reading());
    expect(prisma.payment_receipt_fingerprints.findMany.mock.calls[0][0].where).toEqual({
      store_id: 100,
      OR: [{ receipt_sha256: SHA }, { reference_norm: 'AB1234', amount: 100000 }],
    });
  });

  it('mismo archivo en otro pago: same_image', async () => {
    const { prisma, service } = build();
    prisma.payment_receipt_fingerprints.findMany.mockResolvedValue([
      { source_type: 'order_payment', source_id: 9, receipt_sha256: SHA },
    ]);
    const out = await service.find({ type: 'order_payment', id: 10 }, SHA, reading());
    expect(out).toEqual({ reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] });
  });

  it('misma referencia y valor con otro archivo: same_reference_amount', async () => {
    const { prisma, service } = build();
    prisma.payment_receipt_fingerprints.findMany.mockResolvedValue([
      { source_type: 'payment_request', source_id: 4, receipt_sha256: 'b'.repeat(64) },
    ]);
    const out = await service.find({ type: 'order_payment', id: 10 }, SHA, reading());
    expect(out.matches).toEqual([{ ref: 'payment_request:4', reason: 'same_reference_amount' }]);
  });

  it('referencia de menos de 4 caracteres, o sin valor: no se busca por referencia', async () => {
    const { prisma, service } = build();
    await service.find({ type: 'order_payment', id: 10 }, SHA, reading({ reference: 'A-1' }));
    expect(prisma.payment_receipt_fingerprints.findMany.mock.calls[0][0].where.OR).toEqual([{ receipt_sha256: SHA }]);
    await service.find({ type: 'order_payment', id: 10 }, SHA, reading({ amount: null }));
    expect(prisma.payment_receipt_fingerprints.findMany.mock.calls[1][0].where.OR).toEqual([{ receipt_sha256: SHA }]);
  });

  it('el propio pago no cuenta como reutilización', async () => {
    const { prisma, service } = build();
    prisma.payment_receipt_fingerprints.findMany.mockResolvedValue([
      { source_type: 'order_payment', source_id: 10, receipt_sha256: SHA },
    ]);
    expect((await service.find({ type: 'order_payment', id: 10 }, SHA, reading())).reused).toBe(false);
  });

  it('record crea la huella con la referencia normalizada y la actualiza si ya existe', async () => {
    const { prisma, service } = build();
    await service.record({ type: 'order_payment', id: 10 }, SHA, reading());
    expect(prisma.payment_receipt_fingerprints.create).toHaveBeenCalledWith({
      data: { store_id: 100, source_type: 'order_payment', source_id: 10, receipt_sha256: SHA, reference_norm: 'AB1234', amount: 100000 },
    });
    prisma.payment_receipt_fingerprints.findFirst.mockResolvedValue({ id: 3 });
    await service.record({ type: 'order_payment', id: 10 }, SHA, reading({ reference: null }));
    expect(prisma.payment_receipt_fingerprints.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { reference_norm: null, amount: 100000 },
    });
  });

  it('H8 r1: el otro pago tiene la MISMA llave S3 (anticipo → pago): no es reutilización', async () => {
    const { prisma, receipts, service } = build();
    prisma.payment_receipt_fingerprints.findMany.mockResolvedValue([
      { source_type: 'payment_request', source_id: 4, receipt_sha256: SHA },
      { source_type: 'order_payment', source_id: 9, receipt_sha256: SHA },
    ]);
    receipts.loadMany.mockResolvedValue(
      new Map([
        ['payment_request:4', { key: 'receipts/same.jpg' }],
        ['order_payment:9', { key: 'receipts/other.jpg' }],
      ]),
    );
    const out = await service.find({ type: 'order_payment', id: 10 }, SHA, null, 'receipts/same.jpg');
    expect(out).toEqual({ reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] });
    expect(receipts.loadMany).toHaveBeenCalledWith([
      { source_type: 'payment_request', source_id: 4 },
      { source_type: 'order_payment', source_id: 9 },
    ]);
  });

  it('H5 r1: recordImage guarda la huella del archivo sin referencia ni valor, y no pisa una existente', async () => {
    const { prisma, service } = build();
    await service.recordImage({ type: 'order_payment', id: 10 }, SHA);
    expect(prisma.payment_receipt_fingerprints.create).toHaveBeenCalledWith({
      data: { store_id: 100, source_type: 'order_payment', source_id: 10, receipt_sha256: SHA, reference_norm: null, amount: null },
    });
    prisma.payment_receipt_fingerprints.create.mockClear();
    prisma.payment_receipt_fingerprints.findFirst.mockResolvedValue({ id: 1 });
    await service.recordImage({ type: 'order_payment', id: 10 }, SHA);
    expect(prisma.payment_receipt_fingerprints.create).not.toHaveBeenCalled();
    expect(prisma.payment_receipt_fingerprints.update).not.toHaveBeenCalled();
  });
});

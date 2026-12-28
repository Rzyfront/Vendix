import { RequestContextService } from '@common/context/request-context.service';
import { PaymentNoticesQueryService } from './payment-notices-query.service';

const STORE_ID = 7;

describe('PaymentNoticesQueryService', () => {
  let service: PaymentNoticesQueryService;
  let notices: { findMany: jest.Mock; findFirst: jest.Mock; count: jest.Mock };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run({ store_id: STORE_ID, organization_id: 1, user_id: 9, is_super_admin: false, is_owner: true }, fn);

  const row = (over: Record<string, unknown> = {}) => ({
    id: 1,
    status: 'unassigned',
    bank: 'bancolombia',
    amount: '150000.00',
    currency: 'COP',
    occurred_at: new Date('2027-03-01T09:30:00Z'),
    destination_account_last4: '1234',
    payer_name: 'ANA PEREZ',
    reference: 'REF1',
    parse_status: 'template',
    signature_method: 'dkim',
    signature_verified: true,
    forwarder_authorized: true,
    status_reason: null,
    received_at: new Date('2027-03-01T09:31:00Z'),
    use: null,
    ...over,
  });

  beforeEach(() => {
    notices = { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn(), count: jest.fn().mockResolvedValue(0) };
    const prisma: any = {
      bank_payment_notices: notices,
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
    };
    service = new PaymentNoticesQueryService(prisma);
  });

  it('lista con store_id explícito, filtros y los más nuevos primero', async () => {
    await run(() =>
      service.list({
        status: ['unassigned', 'untrusted'],
        bank: ['bancolombia'],
        date_from: '2027-03-01',
        date_to: '2027-03-31',
        amount_min: 1000,
        amount_max: 900000,
        search: 'ana',
        page: 2,
        limit: 10,
      }),
    );
    const args = notices.findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({
      store_id: STORE_ID,
      status: { in: ['unassigned', 'untrusted'] },
      bank: { in: ['bancolombia'] },
      amount: { gte: 1000, lte: 900000 },
      OR: [
        { payer_name: { contains: 'ana', mode: 'insensitive' } },
        { reference: { contains: 'ana', mode: 'insensitive' } },
      ],
    });
    expect(args.where.received_at.gte).toBeInstanceOf(Date);
    expect(args.where.received_at.lte).toBeInstanceOf(Date);
    expect(args.orderBy).toEqual([{ received_at: 'desc' }, { id: 'desc' }]);
    expect(args).toMatchObject({ skip: 10, take: 10 });
    expect(notices.count).toHaveBeenCalledWith({ where: args.where });
  });

  it('nunca selecciona raw_bucket ni contenido del correo, y nunca expone la llave del original', async () => {
    const future = new Date(Date.now() + 5 * 24 * 3_600_000);
    notices.findMany.mockResolvedValue([row({ raw_bucket: 'b', raw_key: 'k', raw_expires_at: future, subject: 's' })]);
    notices.count.mockResolvedValue(1);
    const out = await run(() => service.list({}));
    const select = notices.findMany.mock.calls[0][0].select;
    for (const key of ['raw_bucket', 'content_hash', 'ses_message_id', 'signing_domain']) {
      expect(select).not.toHaveProperty(key);
    }
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/raw_bucket|raw_key|"subject"/);
    expect(out.data[0]).toEqual({
      id: 1,
      status: 'unassigned',
      bank: 'bancolombia',
      amount: 150000,
      currency: 'COP',
      occurred_at: '2027-03-01T09:30:00.000Z',
      destination_account_last4: '1234',
      payer_name: 'ANA PEREZ',
      payer_bank: null,
      reference: 'REF1',
      parse_status: 'template',
      suggestion_only: false,
      review: { needed: false, label: null, reason: null },
      trust: { signature_method: 'dkim', signature_verified: true, forwarder_authorized: true, reason: null },
      received_at: '2027-03-01T09:31:00.000Z',
      source: null,
      duplicate_of_notice_id: null,
      raw: { available: true, expires_at: future.toISOString() },
      used_by: null,
    });
  });

  it('H2 r1: aviso leído con IA queda marcado «Leído con IA» y como solo sugerencia', async () => {
    notices.findFirst.mockResolvedValueOnce(row({ parse_status: 'ai' }));
    const out: any = await run(() => service.detail(1));
    expect(out.review).toEqual({ needed: true, label: 'Leído con IA', reason: 'Datos leídos con IA: solo sugerencia, revisa el banco' });
    expect(out.suggestion_only).toBe(true);
  });

  it('D18: formato desconocido y cuenta dudosa quedan «Sin leer / revisar»', async () => {
    notices.findFirst.mockResolvedValueOnce(row({ parse_status: 'unrecognized', amount: null }));
    notices.findFirst.mockResolvedValueOnce(row({ parse_status: 'partial', destination_account_last4: null }));
    const unknown: any = await run(() => service.detail(1));
    const partial: any = await run(() => service.detail(2));
    expect(unknown.review).toEqual({ needed: true, label: 'Sin leer / revisar', reason: 'No se pudo leer el aviso con seguridad' });
    expect(partial.review).toEqual({
      needed: true,
      label: 'Sin leer / revisar',
      reason: 'No se pudo leer la cuenta de destino con seguridad',
    });
    expect(partial.suggestion_only).toBe(false);
  });

  it('D18: filtro needs_review = lectura incompleta y no descartado (respeta el filtro de estado)', async () => {
    await run(() => service.list({ needs_review: true }));
    expect(notices.findMany.mock.calls[0][0].where).toMatchObject({
      store_id: STORE_ID,
      status: { not: 'discarded' },
      parse_status: { not: 'template' },
    });
    await run(() => service.list({ needs_review: true, status: ['untrusted', 'discarded'] }));
    expect(notices.findMany.mock.calls[1][0].where.status).toEqual({ in: ['untrusted'] });
  });

  it('D18: el original vencido o sin llave se muestra no disponible con su vencimiento', async () => {
    const past = new Date(Date.now() - 1000);
    notices.findFirst.mockResolvedValueOnce(row({ raw_key: 'k', raw_expires_at: past }));
    notices.findFirst.mockResolvedValueOnce(row({ raw_key: null, raw_expires_at: null }));
    expect(((await run(() => service.detail(1))) as any).raw).toEqual({ available: false, expires_at: past.toISOString() });
    expect(((await run(() => service.detail(2))) as any).raw).toEqual({ available: false, expires_at: null });
  });

  it('un formato no reconocido es solo sugerencia y un aviso usado muestra con qué pago', async () => {
    notices.findFirst.mockResolvedValue(
      row({
        status: 'assigned',
        parse_status: 'unrecognized',
        amount: null,
        use: { source_type: 'order_payment', source_id: 11, used_at: new Date('2027-03-01T10:00:00Z') },
      }),
    );
    const out: any = await run(() => service.detail(1));
    expect(out.suggestion_only).toBe(true);
    expect(out.amount).toBeNull();
    expect(out.used_by).toEqual({ payment_ref: 'order_payment:11', used_at: '2027-03-01T10:00:00.000Z' });
    expect(notices.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, store_id: STORE_ID } }));
  });

  it('un aviso descartado solo muestra estado, motivo y fecha', async () => {
    notices.findFirst.mockResolvedValue(
      row({ status: 'discarded', status_reason: 'not_bank_sender', bank: null, amount: null, payer_name: 'X', reference: 'Y' }),
    );
    const out = await run(() => service.detail(1));
    expect(out).toEqual({ id: 1, status: 'discarded', reason: 'not_bank_sender', received_at: '2027-03-01T09:31:00.000Z' });
  });

  it('dice por qué correo entró; la copia que llegó por otro correo se ve completa (QUI-1467)', async () => {
    const source = { id: 2, name: 'Correo del local', email: 'local@example.com' };
    notices.findFirst.mockResolvedValue(
      row({ status: 'discarded', status_reason: 'duplicate_source', duplicate_of_notice_id: 5, source }),
    );
    expect(await run(() => service.detail(1))).toMatchObject({
      status: 'discarded', payer_name: 'ANA PEREZ', source, duplicate_of_notice_id: 5, trust: { reason: 'duplicate_source' },
    });
  });

  it('404 si el aviso no es de la tienda', async () => {
    notices.findFirst.mockResolvedValue(null);
    await expect(run(() => service.detail(99))).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_NOT_FOUND' });
  });
});

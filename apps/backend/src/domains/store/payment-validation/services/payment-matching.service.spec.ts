import { mockRequestContext } from 'src/testing/prisma-mock';
import { PaymentMatchingService, isPendingByRecord, isValidatableTransfer, lastDigits } from './payment-matching.service';

jest.mock('../../orders/order-flow/order-flow.service', () => ({
  // Mismo criterio que la función real (order-flow.service.ts): pendiente,
  // con método resoluble, no contra entrega y no billetera/pasarela.
  isManualConfirmationPending: (payment: any) => {
    const system = payment?.store_payment_method?.system_payment_method;
    return (
      payment?.state === 'pending' &&
      !!system &&
      system.processing_mode !== 'ON_DELIVERY' &&
      !['wallet', 'wompi'].includes(system.type ?? '')
    );
  },
}));

const REGISTERED = new Date('2026-12-01T10:00:00.000Z');
const at = (minutes: number) => new Date(REGISTERED.getTime() + minutes * 60_000);

const settingsRow = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  notices_email_enabled: true,
  ai_enabled: false,
  mode: 'indicator',
  window_before_minutes: 10,
  window_after_minutes: 4320,
  pos_window_minutes: 15,
  amount_tolerance_abs: '0',
  amount_tolerance_pct: '0',
  auto_threshold: 80,
  auto_max_amount: '2000000',
  mailbox_local_part: null,
  mailbox_domain: null,
  authorized_forwarder_email: null,
  last_notice_at: null,
  destination_accounts: [{ bank_account_id: 5 }],
  ...overrides,
});

const orderPaymentRow = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  order_id: 900 + id,
  amount: '100000',
  state: 'pending',
  created_at: REGISTERED,
  bank_account_id: null,
  receipt_uploaded_at: null,
  orders: { id: 900 + id, state: 'pending_payment', channel: 'ecommerce', users: { first_name: 'Juan', last_name: 'Pérez' } },
  store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT' } },
  ...overrides,
});

const noticeRow = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'unassigned',
  amount: '100000',
  occurred_at: at(3),
  destination_account_last4: '1234',
  payer_name: 'JUAN PEREZ',
  reference: null,
  ...overrides,
});

function build() {
  const prisma: any = {
    payment_assistant_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
    bank_accounts: { findMany: jest.fn().mockResolvedValue([{ id: 5, account_number: '123-456-781234' }]) },
    bank_payment_notices: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    payments: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    payment_requests: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    payment_validation_records: { findMany: jest.fn().mockResolvedValue([]) },
    store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  };
  return { prisma, service: new PaymentMatchingService(prisma) };
}

beforeEach(() => {
  mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
});
afterEach(() => jest.restoreAllMocks());

describe('helpers', () => {
  it('lastDigits toma los últimos 4 dígitos del número completo', () => {
    expect(lastDigits('123-456-781234')).toBe('1234');
    expect(lastDigits('12')).toBeNull();
    expect(lastDigits(null)).toBeNull();
  });

  it('isPendingByRecord (D3): sin fila/pending sí; validated no; rejected solo con re-subida posterior', () => {
    const rejectedAt = new Date('2026-12-01T12:00:00Z');
    expect(isPendingByRecord(null, null)).toBe(true);
    expect(isPendingByRecord({ status: 'pending', rejected_at: null }, null)).toBe(true);
    expect(isPendingByRecord({ status: 'validated', rejected_at: null }, new Date())).toBe(false);
    expect(isPendingByRecord({ status: 'rejected', rejected_at: rejectedAt }, null)).toBe(false);
    expect(isPendingByRecord({ status: 'rejected', rejected_at: rejectedAt }, new Date('2026-12-01T11:00:00Z'))).toBe(false);
    expect(isPendingByRecord({ status: 'rejected', rejected_at: rejectedAt }, new Date('2026-12-01T13:00:00Z'))).toBe(true);
  });
});

describe('PaymentMatchingService.getSettings', () => {
  it('sin fila devuelve los valores por defecto (asistente apagado)', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(null);
    const settings = await service.getSettings();
    expect(settings).toMatchObject({
      exists: false,
      enabled: false,
      window_before_minutes: 10,
      window_after_minutes: 4320,
      pos_window_minutes: 15,
      amount_tolerance_abs: 0,
      destination_bank_account_ids: [],
    });
  });

  it('con fila convierte decimales y trae las cuentas de destino', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(
      settingsRow({ amount_tolerance_abs: '50.00', amount_tolerance_pct: '0.25', destination_accounts: [{ bank_account_id: 5 }, { bank_account_id: 6 }] }),
    );
    const settings = await service.getSettings();
    expect(settings).toMatchObject({
      exists: true,
      enabled: true,
      amount_tolerance_abs: 50,
      amount_tolerance_pct: 0.25,
      destination_bank_account_ids: [5, 6],
    });
  });
});

describe('PaymentMatchingService.candidatesForPayment', () => {
  const arrange = (prisma: any, payments = [orderPaymentRow(10)], notices: any[] = [noticeRow(1)]) => {
    prisma.payments.findFirst.mockResolvedValue(payments[0]);
    prisma.payments.findMany.mockResolvedValue(payments);
    prisma.bank_payment_notices.findMany.mockResolvedValue(notices);
  };

  it('asistente apagado: sin candidatos y sin consultar avisos (S10)', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(settingsRow({ enabled: false }));
    arrange(prisma);

    await expect(service.candidatesForPayment('order_payment:10')).resolves.toEqual({
      assistant_enabled: false,
      candidates: [],
    });
    expect(prisma.bank_payment_notices.findMany).not.toHaveBeenCalled();
  });

  it('sin fila de configuración también es apagado', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(null);
    arrange(prisma);
    await expect(service.candidatesForPayment('order_payment:10')).resolves.toEqual({
      assistant_enabled: false,
      candidates: [],
    });
  });

  it('sin cuentas de destino configuradas no hay cruce (ticket 20)', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(settingsRow({ destination_accounts: [] }));
    arrange(prisma);
    await expect(service.candidatesForPayment('order_payment:10')).resolves.toEqual({
      assistant_enabled: true,
      candidates: [],
    });
    expect(prisma.bank_payment_notices.findMany).not.toHaveBeenCalled();
  });

  it('filtro duro: estado, plantilla, valor, sin uso y cuenta destino (últimos 4)', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    await service.candidatesForPayment('order_payment:10');

    const args = prisma.bank_payment_notices.findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({
      status: { in: ['unassigned', 'untrusted'] },
      parse_status: 'template',
      amount: { not: null },
      use: { is: null },
      destination_account_last4: { in: ['1234'] },
    });
    expect(args.where.occurred_at.gte).toEqual(at(-10));
    expect(args.where.occurred_at.lte).toEqual(at(4320));
  });

  it('candidato único, confiable, valor exacto y nombre: verified', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      notice_id: 1,
      payment_ref: 'order_payment:10',
      score: 90,
      band: 'verified',
      ambiguous: false,
      trusted: true,
      trust_label: null,
    });
  });

  it('pago que declara su cuenta: solo cruza avisos que llegaron a ESA cuenta (no a otra configurada)', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(
      settingsRow({ destination_accounts: [{ bank_account_id: 5 }, { bank_account_id: 6 }] }),
    );
    prisma.bank_accounts.findMany.mockResolvedValue([
      { id: 5, account_number: '123-456-781234' },
      { id: 6, account_number: '999-000-005678' },
    ]);
    arrange(
      prisma,
      [orderPaymentRow(10, { bank_account_id: 5 })],
      [noticeRow(1, { destination_account_last4: '5678' }), noticeRow(2, { destination_account_last4: '1234' })],
    );
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates.map((c) => c.notice_id)).toEqual([2]);
    expect(candidates[0].ambiguous).toBe(false);
  });

  it('T154: la cuenta declarada que coincide suma 25; sin declararla no suma y lo explica', async () => {
    const accountItem = (c: any) => c.breakdown.items.find((i: any) => i.key === 'account');
    const { prisma, service } = build();
    prisma.bank_accounts.findMany.mockResolvedValue([{ id: 5, account_number: '123-456-781234', bank_name: 'Bancolombia' }]);
    const noName = [noticeRow(1, { payer_name: null, bank: 'bancolombia' })];
    arrange(prisma, [orderPaymentRow(10, { bank_account_id: 5 })], noName);
    const declared = (await service.candidatesForPayment('order_payment:10')).candidates[0];
    expect(declared).toMatchObject({ score: 100, band: 'verified' });
    expect(accountItem(declared)).toMatchObject({ state: 'ok', points: 25 });

    arrange(prisma, [orderPaymentRow(10)], noName);
    const undeclared = (await service.candidatesForPayment('order_payment:10')).candidates[0];
    expect(undeclared).toMatchObject({ score: 75, band: 'review' });
    expect(accountItem(undeclared)).toMatchObject({ state: 'missing', points: 0 });
  });

  it('pago declarado a una cuenta que no está configurada: sin candidatos', async () => {
    const { prisma, service } = build();
    arrange(prisma, [orderPaymentRow(10, { bank_account_id: 77 })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates).toEqual([]);
  });

  it('aviso no confiable: se ofrece pero nunca verified', async () => {
    const { prisma, service } = build();
    arrange(prisma, [orderPaymentRow(10)], [noticeRow(1, { status: 'untrusted' })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0]).toMatchObject({
      trusted: false,
      band: 'review',
      trust_label: 'No confiable: verifica en tu banco antes de validar',
    });
  });

  it('dos pagos pendientes con el mismo valor en la ventana: ambiguo, nunca verified', async () => {
    const { prisma, service } = build();
    arrange(prisma, [orderPaymentRow(10), orderPaymentRow(11)], [noticeRow(1)]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0].ambiguous).toBe(true);
    expect(candidates[0].band).not.toBe('verified');
    expect(candidates[0].explanation).toContain('otro pago con el mismo valor en la ventana');
  });

  it('dos avisos para el mismo pago: ambos ambiguos y ordenados por puntaje desc (ticket 33)', async () => {
    const { prisma, service } = build();
    arrange(prisma, [orderPaymentRow(10)], [
      noticeRow(1, { occurred_at: at(500), payer_name: 'OTRA PERSONA' }),
      noticeRow(2, { occurred_at: at(3) }),
    ]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates.map((c) => c.notice_id)).toEqual([2, 1]);
    expect(candidates.every((c) => c.ambiguous && c.band !== 'verified')).toBe(true);
    expect(candidates[0].score).toBeGreaterThan(candidates[1].score);
  });

  it('descarta avisos fuera de ventana o con otro valor (filtro duro)', async () => {
    const { prisma, service } = build();
    arrange(prisma, [orderPaymentRow(10)], [
      noticeRow(1, { occurred_at: at(-11) }),
      noticeRow(2, { occurred_at: at(4321) }),
      noticeRow(3, { amount: '99999' }),
      noticeRow(4, { amount: null }),
    ]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates).toEqual([]);
  });

  it('canal POS usa ±15 minutos', async () => {
    const { prisma, service } = build();
    const pos = orderPaymentRow(10, {
      orders: { id: 910, state: 'pending_payment', channel: 'pos', users: null },
    });
    arrange(prisma, [pos], [noticeRow(1, { occurred_at: at(14) }), noticeRow(2, { occurred_at: at(16) })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates.map((c) => c.notice_id)).toEqual([1]);
    const range = prisma.bank_payment_notices.findMany.mock.calls[0][0].where.occurred_at;
    expect(range.gte).toEqual(at(-15));
    expect(range.lte).toEqual(at(15));
  });

  // QUI-1533: lo registró la tienda en el chat; el que terminó el cliente por WhatsApp sigue como en línea.
  it.each([
    ['que registró la tienda usa la ventana de caja', 5, [1]],
    ['que armó el cliente usa la ventana en línea', null, [1, 2]],
  ])('pedido de WhatsApp %s', async (_name, created_by_user_id, expected) => {
    const { prisma, service } = build();
    const order = { id: 910, state: 'pending_payment', channel: 'whatsapp', created_by_user_id, users: null };
    arrange(prisma, [orderPaymentRow(10, { orders: order })], [noticeRow(1, { occurred_at: at(14) }), noticeRow(2, { occurred_at: at(16) })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates.map((c) => c.notice_id).sort()).toEqual(expected);
  });

  it('anticipo: usa la referencia del comprobante y la fecha de envío', async () => {
    const { prisma, service } = build();
    // Trae comprobante: se mira si ya se leyó otro valor, aun con la IA apagada (QUI-1464).
    prisma.payment_ai_analyses = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.payment_requests.findFirst.mockResolvedValue({
      id: 7,
      amount: '100000',
      status: 'awaiting_confirmation',
      transfer_reference: 'AB-123',
      transfer_submitted_at: REGISTERED,
      created_at: new Date('2026-11-30T00:00:00Z'),
    });
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1, { reference: 'AB123', payer_name: null })]);
    const { candidates } = await service.candidatesForPayment('payment_request:7');
    expect(candidates[0].explanation).toContain('referencia coincide');
  });

  it('pago inexistente: 404 PAYVAL_PAYMENT_NOT_FOUND', async () => {
    const { prisma, service } = build();
    prisma.payments.findFirst.mockResolvedValue(null);
    await expect(service.candidatesForPayment('order_payment:10')).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_NOT_FOUND',
    });
  });

  it('referencia de origen no validable: 400 PAYVAL_INVALID_REF', async () => {
    const { service } = build();
    await expect(service.candidatesForPayment('gift_card:1')).rejects.toMatchObject({
      errorCode: 'PAYVAL_INVALID_REF',
    });
  });
});

describe('PaymentMatchingService.loadPendingPayments', () => {
  it('excluye rechazados sin comprobante nuevo e incluye los re-subidos', async () => {
    const { prisma, service } = build();
    prisma.payments.findMany.mockResolvedValue([
      orderPaymentRow(10),
      orderPaymentRow(11, { receipt_uploaded_at: new Date('2026-12-01T13:00:00Z') }),
      orderPaymentRow(12),
    ]);
    prisma.payment_validation_records.findMany.mockResolvedValue([
      { source_type: 'order_payment', source_id: 10, status: 'rejected', rejected_at: new Date('2026-12-01T12:00:00Z') },
      { source_type: 'order_payment', source_id: 11, status: 'rejected', rejected_at: new Date('2026-12-01T12:00:00Z') },
      { source_type: 'order_payment', source_id: 12, status: 'validated', rejected_at: null },
    ]);
    const pending = await service.loadPendingPayments();
    expect(pending.map((p) => p.ref)).toEqual(['order_payment:11']);
  });

  it('ignora pagos de pasarela/billetera y órdenes que no están en pending_payment', async () => {
    const { prisma, service } = build();
    prisma.payments.findMany.mockResolvedValue([
      orderPaymentRow(10, { store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'DIRECT' } } }),
      orderPaymentRow(11, { orders: { id: 911, state: 'processing', channel: 'pos', users: null } }),
      orderPaymentRow(12),
    ]);
    const pending = await service.loadPendingPayments();
    expect(pending.map((p) => p.ref)).toEqual(['order_payment:12']);
  });

  it('QUI-1488: el pago por QR que espera al banco se verifica con la cuenta de la mesa abierta', async () => {
    const { prisma, service } = build();
    const draft = { orders: { id: 911, state: 'draft', channel: 'ecommerce', users: null } };
    const awaited = { table_session_id: 7, metadata: { awaiting_bank: true } };
    prisma.payments.findMany.mockResolvedValue([
      orderPaymentRow(10, { ...draft, state: 'pending', gateway_response: { table_session_id: 7 } }),
      orderPaymentRow(11, { ...draft, state: 'pending', gateway_response: awaited }),
      orderPaymentRow(12, {
        orders: { ...draft.orders, state: 'cancelled' }, state: 'pending', gateway_response: awaited,
      }),
    ]);
    const pending = await service.loadPendingPayments();
    expect(pending).toEqual([expect.objectContaining({ ref: 'order_payment:11', at_table: true, awaiting_bank: true })]);
  });
});

describe('PaymentMatchingService.candidatesForNotice', () => {
  it('aviso inexistente: 404 PAYVAL_NOTICE_NOT_FOUND', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue(null);
    await expect(service.candidatesForNotice(1)).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_NOT_FOUND' });
  });

  it('puntúa los pagos pendientes contra el aviso', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1), use: null });
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10), orderPaymentRow(11, { amount: '55000' })]);
    const { assistant_enabled, candidates } = await service.candidatesForNotice(1);
    expect(assistant_enabled).toBe(true);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ notice_id: 1, payment_ref: 'order_payment:10', band: 'verified' });
  });

  it('dos pagos pendientes iguales: ambos ambiguos', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1), use: null });
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10), orderPaymentRow(11)]);
    const { candidates } = await service.candidatesForNotice(1);
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.ambiguous && c.band !== 'verified')).toBe(true);
  });

  it('aviso ya usado, descartado o de cuenta no configurada: sin candidatos', async () => {
    const { prisma, service } = build();
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    for (const notice of [
      { ...noticeRow(1), use: { id: 9 } },
      { ...noticeRow(1, { status: 'discarded' }), use: null },
      { ...noticeRow(1, { status: 'assigned' }), use: null },
      { ...noticeRow(1, { destination_account_last4: '9999' }), use: null },
    ]) {
      prisma.bank_payment_notices.findFirst.mockResolvedValue(notice);
      await expect(service.candidatesForNotice(1)).resolves.toEqual({ assistant_enabled: true, candidates: [] });
    }
  });

  it('asistente apagado: sin candidatos', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(null);
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1), use: null });
    await expect(service.candidatesForNotice(1)).resolves.toEqual({ assistant_enabled: false, candidates: [] });
  });
});

describe('PaymentMatchingService.summarize', () => {
  const matchable = (id: number, registered = REGISTERED, amount = 100000) => ({
    ref: `order_payment:${id}`,
    source_type: 'order_payment' as const,
    source_id: id,
    amount,
    registered_at: registered,
    channel: 'ecommerce',
    customer_name: 'Juan Pérez',
    bank_account_id: null,
  });

  it('una sola consulta de avisos para toda la página y mejor candidato por pago', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findMany.mockResolvedValue([
      noticeRow(1),
      noticeRow(2, { amount: '250000', occurred_at: at(60 * 24 * 2) }),
    ]);
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10), orderPaymentRow(20, { amount: '250000', created_at: at(60 * 24 * 2) })]);

    const result = await service.summarize([
      matchable(10),
      matchable(20, at(60 * 24 * 2), 250000),
      matchable(30, at(60 * 24 * 5), 777),
    ]);

    expect(prisma.bank_payment_notices.findMany).toHaveBeenCalledTimes(1);
    const range = prisma.bank_payment_notices.findMany.mock.calls[0][0].where.occurred_at;
    expect(range.gte).toEqual(at(-10));
    expect(range.lte).toEqual(at(60 * 24 * 5 + 4320));
    expect(result.get('order_payment:10')).toMatchObject({ notice_id: 1, band: 'verified' });
    expect(result.get('order_payment:20')).toMatchObject({ notice_id: 2 });
    expect(result.get('order_payment:30')).toBeNull();
  });

  it('asistente apagado: todo null y sin consultar avisos', async () => {
    const { prisma, service } = build();
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(null);
    const result = await service.summarize([matchable(10)]);
    expect(result.get('order_payment:10')).toBeNull();
    expect(prisma.bank_payment_notices.findMany).not.toHaveBeenCalled();
  });

  it('dos pagos con el mismo valor: el mejor candidato de cada uno es ambiguo', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10), orderPaymentRow(11)]);
    const result = await service.summarize([matchable(10), matchable(11)]);
    expect(result.get('order_payment:10')).toMatchObject({ ambiguous: true });
    expect(result.get('order_payment:10')?.band).not.toBe('verified');
    expect(result.get('order_payment:11')).toMatchObject({ ambiguous: true });
  });

  it('lista vacía: no consulta nada', async () => {
    const { prisma, service } = build();
    const result = await service.summarize([]);
    expect(result.size).toBe(0);
    expect(prisma.payment_assistant_settings.findFirst).not.toHaveBeenCalled();
  });
});

describe('PaymentMatchingService.noticeFitsPayment (enlace manual)', () => {
  const payment = (overrides: Record<string, unknown> = {}) => ({
    ref: 'order_payment:10', amount: 100000, registered_at: REGISTERED, channel: 'ecommerce',
    customer_name: null, bank_account_id: null, receipt_reference: null, ...overrides,
  }) as any;

  it('valor dentro de la tolerancia y sin cuenta declarada: calza', async () => {
    const { service } = build();
    await expect(service.noticeFitsPayment(payment(), { amount: '100000', destination_account_last4: '9999' })).resolves.toBe(true);
  });

  it('otro valor: no calza', async () => {
    const { service } = build();
    await expect(service.noticeFitsPayment(payment(), { amount: '10000', destination_account_last4: null })).resolves.toBe(false);
  });

  it('cuenta declarada: los últimos dígitos del aviso deben ser los de esa cuenta', async () => {
    const { prisma, service } = build();
    prisma.bank_accounts.findFirst = jest.fn().mockResolvedValue({ account_number: '123-456-781234' });
    await expect(service.noticeFitsPayment(payment({ bank_account_id: 5 }), { amount: '100000', destination_account_last4: '1234' })).resolves.toBe(true);
    await expect(service.noticeFitsPayment(payment({ bank_account_id: 5 }), { amount: '100000', destination_account_last4: '5678' })).resolves.toBe(false);
  });

  it('aviso sin valor: no calza', async () => {
    const { service } = build();
    await expect(service.noticeFitsPayment(payment(), { amount: null, destination_account_last4: null })).resolves.toBe(false);
  });
});

describe('PaymentMatchingService.manualLinkWarnings (ronda 3, P2-1)', () => {
  const payment = (overrides: Record<string, unknown> = {}) => ({
    ref: 'order_payment:10', amount: 100000, registered_at: REGISTERED, channel: 'ecommerce',
    customer_name: null, bank_account_id: null, receipt_reference: null, ...overrides,
  }) as any;
  const minutes = (m: number) => new Date(REGISTERED.getTime() + m * 60_000);
  const setup = () => {
    const { prisma, service } = build();
    prisma.bank_accounts.findMany.mockResolvedValue([{ id: 5, account_number: '123-456-781234' }]);
    return service;
  };

  it('dentro de la ventana y a una cuenta configurada: sin advertencias', async () => {
    await expect(setup().manualLinkWarnings(payment(), { occurred_at: minutes(3), destination_account_last4: '1234' })).resolves.toEqual([]);
  });

  it('aviso de 5 semanas antes del pago: outside_window', async () => {
    await expect(
      setup().manualLinkWarnings(payment(), { occurred_at: minutes(-5 * 7 * 24 * 60), destination_account_last4: '1234' }),
    ).resolves.toEqual(['outside_window']);
  });

  it('después de la ventana o sin fecha: outside_window', async () => {
    const service = setup();
    await expect(service.manualLinkWarnings(payment(), { occurred_at: minutes(73 * 60), destination_account_last4: '1234' })).resolves.toEqual(['outside_window']);
    await expect(service.manualLinkWarnings(payment(), { occurred_at: null, destination_account_last4: '1234' })).resolves.toEqual(['outside_window']);
  });

  it('pago sin cuenta declarada y aviso a otra cuenta o sin cuenta: account_not_configured', async () => {
    const service = setup();
    await expect(service.manualLinkWarnings(payment(), { occurred_at: minutes(3), destination_account_last4: '9999' })).resolves.toEqual(['account_not_configured']);
    await expect(service.manualLinkWarnings(payment(), { occurred_at: minutes(3), destination_account_last4: null })).resolves.toEqual(['account_not_configured']);
  });

  it('pago con cuenta declarada: la cuenta ya la exige noticeFitsPayment, aquí solo la ventana', async () => {
    await expect(
      setup().manualLinkWarnings(payment({ bank_account_id: 5 }), { occurred_at: minutes(3), destination_account_last4: '9999' }),
    ).resolves.toEqual([]);
  });
});

describe('isValidatableTransfer (D15)', () => {
  const pay = (type: string, processing_mode = 'DIRECT', state = 'pending') => ({
    state,
    store_payment_method: { system_payment_method: { type, processing_mode } },
  });

  it('solo una transferencia pendiente de confirmación manual es validable desde Pagos', () => {
    expect(isValidatableTransfer(pay('bank_transfer'))).toBe(true);
  });

  it('efectivo, tarjeta y voucher pendientes siguen por Registrar pago (con caja)', () => {
    expect(isValidatableTransfer(pay('cash'))).toBe(false);
    expect(isValidatableTransfer(pay('card'))).toBe(false);
    expect(isValidatableTransfer(pay('voucher'))).toBe(false);
  });

  it('transferencia ya cobrada, contra entrega o sin método: no validable', () => {
    expect(isValidatableTransfer(pay('bank_transfer', 'DIRECT', 'succeeded'))).toBe(false);
    expect(isValidatableTransfer(pay('bank_transfer', 'ON_DELIVERY'))).toBe(false);
    expect(isValidatableTransfer({ state: 'pending', store_payment_method: null })).toBe(false);
  });
});


describe('PaymentMatchingService con IA (QUI-1197 F4, H4, H10)', () => {
  const AI_READING = {
    amount: 100000, currency: 'COP', occurred_at: '2026-12-01T05:03', bank: 'Bancolombia', payer_name: 'Juan Pérez',
    reference: null, destination_account_last4: '1234', scheduled: false, edit_signals: [] as string[], confidence: 90,
  };
  const readRow = (over: Record<string, unknown> = {}) => ({
    kind: 'receipt_read', status: 'done', source_type: 'order_payment', source_id: 10, verdict: null,
    result: { ...AI_READING, reuse: { reused: false, reasons: [], matches: [] }, ...over },
  });
  const clsRow = (verdict: string) => ({ kind: 'classification', status: 'done', source_type: 'order_payment', source_id: 10, result: {}, verdict });

  const arrange = (prisma: any, notices: any[] = [noticeRow(1)]) => {
    prisma.payments.findFirst.mockResolvedValue(orderPaymentRow(10));
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    prisma.bank_payment_notices.findMany.mockResolvedValue(notices);
  };
  const withAi = (prisma: any, analyses: any[] = []) => {
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(settingsRow({ ai_enabled: true }));
    prisma.payment_ai_analyses = { findMany: jest.fn().mockResolvedValue(analyses) };
  };

  it('IA apagada: mismas consultas y mismo resultado que antes, sin tocar payment_ai_analyses', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    const args = prisma.bank_payment_notices.findMany.mock.calls[0][0];
    expect(args.where.parse_status).toBe('template');
    expect(args.select).toEqual({
      id: true, status: true, amount: true, occurred_at: true, destination_account_last4: true, payer_name: true, reference: true, bank: true,
    });
    expect(prisma.payment_ai_analyses).toBeUndefined();
    expect(candidates[0]).toEqual({
      notice_id: 1, payment_ref: 'order_payment:10', score: 90, band: 'verified',
      explanation: 'Valor exacto, 3 minutos de diferencia, nombre coincide', ambiguous: false, trusted: true, trust_label: null,
      breakdown: expect.any(Object),
    });
  });

  it('IA encendida: también entran los avisos leídos por IA y se carga lo último de cada pago en UNA consulta', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    withAi(prisma);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    const args = prisma.bank_payment_notices.findMany.mock.calls[0][0];
    expect(args.where.parse_status).toEqual({ in: ['template', 'ai'] });
    expect(args.select.parse_status).toBe(true);
    expect(prisma.payment_ai_analyses.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.payment_ai_analyses.findMany.mock.calls[0][0].where).toMatchObject({
      status: { in: ['done', 'failed', 'no_balance', 'skipped'] },
    });
    // Sin lectura todavía: el puntaje es el de siempre.
    expect(candidates[0]).toMatchObject({ score: 90, band: 'verified' });
    expect(candidates[0]).not.toHaveProperty('ai_signals');
  });

  it('comprobante coherente con el aviso suma 10 y lo explica', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    withAi(prisma, [clsRow('CONSISTENT'), readRow()]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0]).toMatchObject({ score: 100, band: 'verified', ai_signals: ['comprobante coherente'] });
    expect(candidates[0].explanation).toContain('comprobante coherente');
  });

  it('H1 r1: 75 (sin nombre) + comprobante con valor y fecha pero sin dato que identifique: sigue en review', async () => {
    const { prisma, service } = build();
    const noName = { orders: { id: 910, state: 'pending_payment', channel: 'ecommerce', users: { first_name: 'Ana', last_name: '' } } };
    prisma.payments.findFirst.mockResolvedValue(orderPaymentRow(10, noName));
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10, noName)]);
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    withAi(prisma, [clsRow('CONSISTENT'), readRow({ occurred_at: '2026-12-01', payer_name: 'Ana', reference: null })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0]).toMatchObject({ score: 75, band: 'review' });
    expect(candidates[0]).not.toHaveProperty('ai_signals');
  });

  it('H1 r1: referencia del comprobante distinta a la del aviso: no suma coherencia', async () => {
    const { prisma, service } = build();
    arrange(prisma, [noticeRow(1, { reference: 'XYZ999' })]);
    withAi(prisma, [clsRow('CONSISTENT'), readRow({ reference: 'AB1234' })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0].ai_signals ?? []).not.toContain('comprobante coherente');
    expect(candidates[0].score).toBeLessThanOrEqual(90);
  });

  it('sospecha de fraude resta 30 y nunca deja verificado', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    withAi(prisma, [clsRow('FRAUD_SUSPECTED'), readRow()]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0].score).toBe(60); // 90 − 30 (un veredicto en contra no suma coherencia, H1 r1)
    expect(candidates[0].band).toBe('review');
    expect(candidates[0].ai_signals).toContain('señales de fraude en el comprobante');
  });

  it('H5 r1: la visión falló pero el archivo ya se usó en otro pago: igual banda alerta', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    withAi(prisma, [{
      kind: 'receipt_read', status: 'failed', source_type: 'order_payment', source_id: 10, verdict: null,
      result: { reuse: { reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] } },
    }]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0].band).toBe('alert');
    expect(candidates[0].ai_signals).toContain('comprobante ya usado en otro pago');
    expect(candidates[0].ai_signals).not.toContain('comprobante coherente');
  });

  it('comprobante reutilizado: banda alerta con la señal explicada', async () => {
    const { prisma, service } = build();
    arrange(prisma);
    withAi(prisma, [readRow({ reuse: { reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] } })]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0].band).toBe('alert');
    expect(candidates[0].ai_signals).toContain('comprobante ya usado en otro pago');
  });

  it('aviso leído por IA: marca el candidato, etiqueta «solo sugerencia» y tope en review aunque sume ≥ 80', async () => {
    const { prisma, service } = build();
    arrange(prisma, [noticeRow(1, { parse_status: 'ai' })]);
    withAi(prisma);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0]).toMatchObject({
      score: 90, band: 'review', ai_read_notice: true, trust_label: 'Leído con IA: solo sugerencia',
    });
  });

  it('desde el aviso: los pagos se puntúan con la IA del pago', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1), use: null });
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    withAi(prisma, [readRow()]);
    const { candidates } = await service.candidatesForNotice(1);
    expect(candidates[0]).toMatchObject({ payment_ref: 'order_payment:10', score: 100, ai_signals: ['comprobante coherente'] });
  });

  it('resumen de la cola: el mejor candidato lleva las señales de IA', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    withAi(prisma, [readRow()]);
    const result = await service.summarize([
      { ref: 'order_payment:10', source_type: 'order_payment', source_id: 10, amount: 100000, registered_at: REGISTERED, channel: 'ecommerce', customer_name: 'Juan Pérez', bank_account_id: null },
    ]);
    expect(result.get('order_payment:10')).toMatchObject({ score: 100, ai_signals: ['comprobante coherente'] });
    expect(prisma.payment_ai_analyses.findMany).toHaveBeenCalledTimes(1);
  });

  it('aviso leído por IA con la IA apagada: desde el aviso no hay candidatos (verificación, B1)', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1, { parse_status: 'ai' }), use: null });
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1, { parse_status: 'ai' })]);
    await expect(service.candidatesForNotice(1)).resolves.toEqual({ assistant_enabled: true, candidates: [] });
  });

  it('aviso leído por IA con la IA encendida: desde el aviso topa en review', async () => {
    const { prisma, service } = build();
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...noticeRow(1, { parse_status: 'ai' }), use: null });
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10)]);
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1, { parse_status: 'ai' })]);
    withAi(prisma);
    const { candidates } = await service.candidatesForNotice(1);
    expect(candidates[0]).toMatchObject({ band: 'review', ai_read_notice: true });
  });

  it('comprobante nuevo después de la lectura: las señales del anterior no aplican (verificación, A2)', async () => {
    const { prisma, service } = build();
    const resubmitted = new Date('2026-12-02T10:00:00Z');
    prisma.payments.findFirst.mockResolvedValue(orderPaymentRow(10, { receipt_uploaded_at: resubmitted }));
    prisma.payments.findMany.mockResolvedValue([orderPaymentRow(10, { receipt_uploaded_at: resubmitted })]);
    prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
    withAi(prisma, [{ ...readRow(), created_at: new Date('2026-12-01T10:05:00Z') }]);
    const { candidates } = await service.candidatesForPayment('order_payment:10');
    expect(candidates[0]).toMatchObject({ score: 90, band: 'verified' });
    expect(candidates[0]).not.toHaveProperty('ai_signals');
  });

  describe('el comprobante dice otro valor (QUI-1464)', () => {
    const uploaded = new Date('2026-12-01T10:01:00Z');
    const withReceipt = (over: Record<string, unknown> = {}) =>
      orderPaymentRow(10, { receipt_uploaded_at: uploaded, receipt_s3_key: 'nuevo.jpg', ...over });
    const setup = (analysis: any, ai_enabled: boolean) => {
      const { prisma, service } = build();
      prisma.payments.findFirst.mockResolvedValue(withReceipt());
      prisma.payments.findMany.mockResolvedValue([withReceipt()]);
      prisma.bank_payment_notices.findMany.mockResolvedValue([noticeRow(1)]);
      withAi(prisma, [analysis]);
      prisma.payment_assistant_settings.findFirst.mockResolvedValue(settingsRow({ ai_enabled }));
      return service;
    };
    const after = { created_at: new Date('2026-12-01T10:02:00Z') };

    it.each([true, false])('queda para revisar, con la IA encendida o apagada después (%s)', async (ai_enabled) => {
      const service = setup({ ...readRow({ amount: 10_000 }), ...after }, ai_enabled);
      const { candidates } = await service.candidatesForPayment('order_payment:10');
      expect(candidates[0].band).toBe('review');
      expect(candidates[0].breakdown?.conclusion).toContain('El comprobante dice $10.000 y el aviso del banco $100.000.');
    });

    it('con la IA apagada una lectura que coincide no suma ni agrega señales', async () => {
      const { candidates } = await setup({ ...readRow(), ...after }, false).candidatesForPayment('order_payment:10');
      expect(candidates[0]).toMatchObject({ score: 90, band: 'verified' });
      expect(candidates[0]).not.toHaveProperty('ai_signals');
    });

    it('antes de aplicar dice los dos valores, el mismo texto; si coinciden, nada', async () => {
      const notes = async (reading: Record<string, unknown>) => {
        const service = setup({ ...readRow(reading), ...after }, true);
        return service.receiptAmountNotes(await service.loadPendingPayments(), 100_000);
      };
      expect([...(await notes({ amount: 10_000 }))]).toEqual([
        ['order_payment:10', 'El comprobante dice $10.000 y el aviso del banco $100.000'],
      ]);
      expect((await notes({})).size).toBe(0);
    });

    it('el mismo archivo subido otra vez conserva su lectura anterior', async () => {
      const before = { created_at: new Date('2026-12-01T09:00:00Z'), receipt_sha256: 'a' };
      const same = setup({ ...readRow({ amount: 10_000, receipt_key: 'nuevo.jpg' }), ...before }, true);
      expect((await same.candidatesForPayment('order_payment:10')).candidates[0].band).toBe('review');
      const other = setup({ ...readRow({ amount: 10_000, receipt_key: 'viejo.jpg' }), ...before }, true);
      expect((await other.candidatesForPayment('order_payment:10')).candidates[0].band).toBe('verified');
    });
  });
});

describe('Avisos de Nequi (QUI-1450): nunca dicen a qué cuenta llegó el dinero', () => {
  const NEQUI = { id: 5, account_number: '3001231234', bank_name: 'Nequi' };
  const SECOND = { id: 6, account_number: '3009876543', bank_name: 'Nequi' };
  const BANCOLOMBIA = { id: 7, account_number: '991111', bank_name: 'Bancolombia' };
  const nequiNotice = (overrides: Record<string, unknown> = {}) => noticeRow(1, { bank: 'nequi', payer_bank: 'Daviplata', ...overrides });

  function setup(o: { accounts?: any[]; notice?: any; sources?: any[]; payment?: Record<string, unknown> } = {}) {
    const { prisma, service } = build();
    const accounts = o.accounts ?? [NEQUI];
    prisma.payment_assistant_settings.findFirst.mockResolvedValue(
      settingsRow({ destination_accounts: accounts.map((a) => ({ bank_account_id: a.id })) }),
    );
    prisma.bank_accounts.findMany.mockResolvedValue(accounts);
    prisma.bank_accounts.findFirst = jest.fn(async ({ where }: any) => accounts.find((a) => a.id === where.id) ?? null);
    const row = orderPaymentRow(10, { bank_account_id: 5, ...o.payment });
    prisma.payments.findFirst.mockResolvedValue(row);
    prisma.payments.findMany.mockResolvedValue([row]);
    const notice = o.notice ?? nequiNotice();
    prisma.bank_payment_notices.findMany.mockImplementation(async ({ where }: any) =>
      where.bank || where.destination_account_last4.in.includes(notice.destination_account_last4) ? [notice] : [],
    );
    prisma.bank_payment_notices.findFirst.mockResolvedValue({ ...notice, use: null, parse_status: 'template' });
    prisma.payment_notice_source_stores = { findMany: jest.fn(async () => (o.sources ?? []).map((source) => ({ source }))) };
    return service;
  }
  const best = async (service: PaymentMatchingService) => (await service.candidatesForPayment('order_payment:10')).candidates;

  it('valor, hora y cuenta comprobada: «Verificado», e informa el banco de origen sin restar', async () => {
    const candidates = await best(setup());
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ band: 'verified', score: 100, payer_bank: 'Daviplata' });
    expect(candidates[0].breakdown?.conclusion).toContain('Pagó desde Daviplata.');
    expect(candidates[0].breakdown?.items.some((i) => i.key === 'reference')).toBe(false);
  });

  it('con dos cuentas Nequi queda para revisar, aunque se hubiera comprobado antes de crear la segunda', async () => {
    for (const last4 of ['1234', null]) {
      const [candidate] = await best(setup({ accounts: [NEQUI, SECOND], notice: nequiNotice({ destination_account_last4: last4 }) }));
      // Aun con el nombre a favor (40 + 25 + 10 + 15 = 90) no sale «Verificado».
      expect(candidate).toMatchObject({ band: 'review', score: 90 });
      expect(candidate.breakdown?.items.find((i) => i.key === 'account')).toMatchObject({ state: 'neutral', points: 0 });
    }
  });

  it('cada Nequi en su propio correo: la cuenta se comprueba por el correo por el que entró (QUI-1467)', async () => {
    const mail = (id: number, account: number) => ({
      id, status: 'active', stores: [{ store_id: 100 }], accounts: [{ bank_account_id: account }],
    });
    const accounts = [NEQUI, SECOND];
    const sources = [mail(1, 5), mail(2, 6)];
    const ok = await best(setup({ accounts, sources, notice: nequiNotice({ source_id: 1 }) }));
    expect(ok[0]).toMatchObject({ band: 'verified', score: 100 });
    // Entró por un correo que avisa de otra cuenta: no la prueba.
    const other = await best(setup({ accounts, sources, notice: nequiNotice({ source_id: 2 }) }));
    expect(other[0]?.band).not.toBe('verified');
  });

  it('no se cruza con un pago a una cuenta de otro banco ni en una tienda sin cuenta Nequi', async () => {
    const notice = nequiNotice({ destination_account_last4: null });
    expect(await best(setup({ accounts: [NEQUI, BANCOLOMBIA], notice, payment: { bank_account_id: 7 } }))).toEqual([]);
    expect(await best(setup({ accounts: [BANCOLOMBIA], notice, payment: { bank_account_id: null } }))).toEqual([]);
  });

  it('desde la bandeja también se cruza, y el enlace manual pide confirmar la cuenta', async () => {
    const service = setup({ notice: nequiNotice({ destination_account_last4: null }) });
    const { candidates } = await service.candidatesForNotice(1);
    expect(candidates[0]).toMatchObject({ payment_ref: 'order_payment:10', band: 'review' });
    const payment = await service.loadMatchablePayment('order_payment:10');
    await expect(
      service.manualLinkWarnings(payment, { occurred_at: at(3), destination_account_last4: null, bank: 'nequi' }),
    ).resolves.toEqual(['account_unproven']);
    await expect(service.noticeFitsPayment(payment, { amount: '100000', destination_account_last4: null, bank: 'nequi' })).resolves.toBe(true);
    const other = setup({ accounts: [NEQUI, BANCOLOMBIA] });
    await expect(
      other.noticeFitsPayment({ ...payment, bank_account_id: 7 }, { amount: '100000', destination_account_last4: null, bank: 'nequi' }),
    ).resolves.toBe(false);
  });

  it('pago a la segunda cuenta Nequi: el aviso comprobado antes de crearla se sugiere y también se deja enlazar', async () => {
    const service = setup({ accounts: [NEQUI, SECOND], payment: { bank_account_id: 6 } });
    const [candidate] = await best(service);
    expect(candidate).toMatchObject({ band: 'review' });
    const payment = await service.loadMatchablePayment('order_payment:10');
    await expect(service.noticeFitsPayment(payment, nequiNotice())).resolves.toBe(true);
    await expect(service.manualLinkWarnings(payment, nequiNotice())).resolves.toEqual(['account_unproven']);
    // Sigue sin servir para una cuenta de otro banco.
    const other = setup({ accounts: [NEQUI, SECOND, BANCOLOMBIA] });
    await expect(other.noticeFitsPayment({ ...payment, bank_account_id: 7 }, nequiNotice())).resolves.toBe(false);
  });

  it('un aviso no confiable nunca sale «Verificado»', async () => {
    const [candidate] = await best(setup({ notice: nequiNotice({ status: 'untrusted' }) }));
    expect(candidate).toMatchObject({ band: 'review', trusted: false });
  });

  it('una cuenta con «Otro» no se compara: no se cruza sola con Nequi, pero una persona la puede enlazar (QUI-1461)', async () => {
    const other = { id: 8, account_number: '3005550000', bank_name: 'Nequi del exterior', bank_code: 'otro' };
    const notice = nequiNotice({ destination_account_last4: null });
    const service = setup({ accounts: [other], notice, payment: { bank_account_id: 8 } });
    expect(await best(service)).toEqual([]);
    const payment = await service.loadMatchablePayment('order_payment:10');
    await expect(service.noticeFitsPayment(payment, { amount: '100000', destination_account_last4: null, bank: 'nequi' })).resolves.toBe(true);
    await expect(service.declaredAccount(payment)).resolves.toMatchObject({ bank_code: 'otro' });
  });
});

describe('PaymentMatchingService.receiptAlerts (QUI-1520)', () => {
  const payment = (source_id: number) => ({
    ref: `order_payment:${source_id}`, source_type: 'order_payment' as const, source_id, amount: 1000, registered_at: REGISTERED,
    channel: 'pos', customer_name: null, bank_account_id: null, resubmitted_at: REGISTERED, receipt_key: `k${source_id}`,
  });
  const analysis = (source_id: number, over: Record<string, unknown>) => ({
    kind: 'receipt_read', status: 'done', source_type: 'order_payment', source_id, result: { edit_signals: [] }, verdict: null,
    receipt_sha256: `s${source_id}`, created_at: at(1), ...over,
  });

  it('comprobante repetido, programado o con sospecha: alerta aunque no haya aviso; el limpio o el anterior, no', async () => {
    const { prisma, service } = build();
    prisma.payment_ai_analyses = {
      findMany: jest.fn().mockResolvedValue([
        analysis(1, { result: { reuse: { reused: true, reasons: [], matches: [] } } }),
        analysis(2, { result: { scheduled: true } }),
        analysis(3, { kind: 'classification', verdict: 'FRAUD_SUSPECTED', result: null }),
        analysis(3, {}),
        analysis(4, {}),
        analysis(5, { result: { scheduled: true }, created_at: at(-60) }),
      ]),
    };
    const alerts = await service.receiptAlerts([1, 2, 3, 4, 5].map(payment));
    expect(Object.fromEntries(alerts)).toEqual({
      'order_payment:1': 'reused', 'order_payment:2': 'scheduled', 'order_payment:3': 'altered',
    });
    expect(prisma.bank_payment_notices.findMany).not.toHaveBeenCalled();
  });
});

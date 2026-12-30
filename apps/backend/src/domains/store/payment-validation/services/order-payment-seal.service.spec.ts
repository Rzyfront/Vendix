import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PaymentCenterController } from '../controllers/payment-center.controller';
import { OrderSealsQueryDto } from '../dto/payment-center-query.dto';
import { OrderPaymentSealService } from './order-payment-seal.service';

/** QUI-1520 — como dueño o cajero, quiero ver en la orden si su pago ya está validado o si parece una estafa. */
describe('OrderPaymentSealService', () => {
  const VALIDATED_AT = new Date('2026-12-29T15:43:00Z');
  const row = (source_id: number, order_id: number, over: Record<string, unknown> = {}) => ({
    source_id, order_id, amount: '1000', registered_at: new Date(), channel: 'pos', customer_name: null,
    bank_account_id: null, receipt_uploaded_at: null, receipt_s3_key: null,
    validation_state: 'validated', validated_at: VALIDATED_AT, ...over,
  });
  const pay = (id: number, over: Record<string, unknown> = {}) => ({ id, state: 'succeeded', amount: '1000', withheld_amount: '0', ...over });
  const order = (id: number, payments: unknown[], over: Record<string, unknown> = {}) => ({
    id, state: 'finished', grand_total: '1000', remaining_balance: '0', payment_form: '1', payments, refunds: [], ...over,
  });

  const build = (
    rows: unknown[],
    orders: unknown[],
    opts: { settings?: object; alerts?: Record<string, string>; scores?: Record<string, number> } = {},
  ) => {
    const $queryRaw = jest.fn().mockResolvedValue(rows);
    const prisma = { withoutScope: () => ({ $queryRaw }), orders: { findMany: jest.fn().mockResolvedValue(orders) } };
    const matching = {
      getSettings: jest.fn().mockResolvedValue({ enabled: true, ai_enabled: true, mode: 'auto', auto_enabled_at: new Date(), ...opts.settings }),
      receiptAlerts: jest.fn().mockResolvedValue(new Map(Object.entries(opts.alerts ?? {}))),
      summarize: jest.fn().mockResolvedValue(new Map(Object.entries(opts.scores ?? {}).map(([ref, score]) => [ref, { score }]))),
    };
    return { service: new OrderPaymentSealService(prisma as never, matching as never), prisma, matching, $queryRaw };
  };

  beforeEach(() => {
    mockRequestContext({ store_id: 7, organization_id: 1, user_id: 9 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('pagada y validada sola: sello con el pago y la fecha', async () => {
    const { service, prisma } = build([row(11, 5)], [order(5, [pay(11)])]);
    expect(await service.ofOrders([5, 5])).toEqual([
      { order_id: 5, status: 'validated', payment_ref: 'order_payment:11', score: null, alert: null, validated_at: VALIDATED_AT.toISOString() },
    ]);
    expect(prisma.orders.findMany.mock.calls[0][0].where).toMatchObject({ store_id: 7, state: { notIn: ['cancelled', 'refunded'] } });
  });

  it.each([
    ['asistente apagado', { enabled: false }],
    ['solo sugiere', { mode: 'indicator' }],
    ['automática nunca activada', { auto_enabled_at: null }],
  ])('%s: no hay sellos ni se consultan pagos', async (_name, settings) => {
    const { service, $queryRaw } = build([row(11, 5)], [order(5, [pay(11)])], { settings });
    expect(await service.ofOrders([5])).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['queda saldo', order(5, [pay(11)], { grand_total: '2500', remaining_balance: '1500' })],
    ['otra parte se pagó sin validar', order(5, [pay(11), pay(12)], { grand_total: '2000' })],
    ['el resto se abonó en Cartera', order(5, [pay(11)], { grand_total: '3000', payment_form: '2' })],
    ['el pago ya no está cobrado', order(5, [pay(11, { state: 'refunded' })])],
  ])('sin sello verde si %s', async (_name, found) => {
    const { service } = build([row(11, 5)], [found]);
    expect(await service.ofOrders([5])).toEqual([]);
  });

  it('una retención del cliente cuenta como pagada', async () => {
    const { service } = build([row(11, 5)], [order(5, [pay(11, { amount: '975', withheld_amount: '25' })])]);
    expect(await service.ofOrders([5])).toHaveLength(1);
  });

  it('posible estafa: gana sobre el sello verde y trae el puntaje; sin aviso del banco no se inventa uno', async () => {
    const { service, matching } = build(
      [row(11, 5), row(12, 5, { validation_state: 'pending' }), row(13, 6, { validation_state: 'pending' }), row(14, 8, { validation_state: 'pending' })],
      [order(5, [pay(11)]), order(6, []), order(8, [])],
      { alerts: { 'order_payment:12': 'altered', 'order_payment:13': 'reused' }, scores: { 'order_payment:12': 12 } },
    );
    expect(await service.ofOrders([5, 6, 8])).toEqual([
      { order_id: 5, status: 'possible_fraud', payment_ref: 'order_payment:12', score: 12, alert: 'altered', validated_at: null },
      { order_id: 6, status: 'possible_fraud', payment_ref: 'order_payment:13', score: null, alert: 'reused', validated_at: null },
    ]);
    // Solo se puntúan los sospechosos.
    expect(matching.summarize.mock.calls[0][0].map((p: { ref: string }) => p.ref)).toEqual(['order_payment:12', 'order_payment:13']);
  });

  it('con la IA apagada, un comprobante alterado avisa sin un puntaje que no lo contó', async () => {
    const { service } = build([row(12, 5, { validation_state: 'pending' })], [order(5, [])], {
      settings: { ai_enabled: false }, alerts: { 'order_payment:12': 'altered' }, scores: { 'order_payment:12': 100 },
    });
    expect(await service.ofOrders([5])).toEqual([
      { order_id: 5, status: 'possible_fraud', payment_ref: 'order_payment:12', score: null, alert: 'altered', validated_at: null },
    ]);
  });

  it('una orden cancelada no avisa', async () => {
    const { service, matching } = build([row(12, 5, { validation_state: 'pending' })], [], { alerts: { 'order_payment:12': 'altered' } });
    expect(await service.ofOrders([5])).toEqual([]);
    expect(matching.receiptAlerts).not.toHaveBeenCalled();
  });

  it('la ruta pide solo ver órdenes y acota los ids', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, PaymentCenterController.prototype.orderSeals)).toEqual(['store:orders:read']);
    const errors = (ids: unknown) => validateSync(plainToInstance(OrderSealsQueryDto, { ids })).length;
    expect(plainToInstance(OrderSealsQueryDto, { ids: '1,2' }).ids).toEqual([1, 2]);
    expect(errors('1,2')).toBe(0);
    for (const bad of [undefined, '', 'x', '0', Array.from({ length: 101 }, (_, i) => i + 1).join(',')]) {
      expect(errors(bad)).toBeGreaterThan(0);
    }
  });
});

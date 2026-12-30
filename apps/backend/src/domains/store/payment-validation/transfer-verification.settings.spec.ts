import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { PaymentsService } from '../payments/payments.service';
import { TransferVerificationSettingsDto } from '../settings/dto/settings-schemas.dto';
import { isAwaitingBank, isRejectedAwaitedTransfer } from './awaited-transfer.util';
import { resolveTransferVerification } from './transfer-verification.settings';

const TRANSFER = 1;
const CASH = 2;
const types = { [TRANSFER]: 'bank_transfer', [CASH]: 'cash' };
const waits = { transfer_verification: { on_charge: 'wait' } };

describe('Qué hace la tienda con las transferencias (QUI-1488)', () => {
  it('de fábrica cierra la venta y alerta a los 10 minutos', () => {
    const factory = { on_charge: 'close', alert_minutes: 10 };
    expect(resolveTransferVerification(undefined)).toEqual(factory);
    expect(resolveTransferVerification({ on_charge: 'otra', alert_minutes: 0 })).toEqual(factory);
    expect(resolveTransferVerification({ on_charge: 'wait', alert_minutes: 30 })).toEqual({ on_charge: 'wait', alert_minutes: 30 });
  });

  it('solo acepta las dos opciones y de 1 a 720 minutos', async () => {
    const errors = async (value: object) =>
      (await validate(plainToInstance(TransferVerificationSettingsDto, value))).map((error) => error.property);
    expect(await errors({ on_charge: 'wait', alert_minutes: 720 })).toEqual([]);
    expect(await errors({ on_charge: 'cancel' })).toEqual(['on_charge']);
    expect(await errors({ alert_minutes: 0 })).toEqual(['alert_minutes']);
    expect(await errors({ alert_minutes: 721 })).toEqual(['alert_minutes']);
  });

  const awaited = (over: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => ({
    state: 'pending', gateway_response: { metadata: { awaiting_bank: true, ...metadata } }, ...over,
  });
  const REJECTED_AT = '2026-12-29T10:00:00.000Z';

  it('la transferencia espera hasta que se verifica o se rechaza; con otro comprobante vuelve a esperar', () => {
    expect(isAwaitingBank(awaited())).toBe(true);
    expect(isAwaitingBank(awaited({ state: 'succeeded' }))).toBe(false);
    expect(isAwaitingBank({ state: 'pending', gateway_response: null })).toBe(false);
    const rejected = awaited({}, { bank_rejected_at: REJECTED_AT });
    expect([isAwaitingBank(rejected), isRejectedAwaitedTransfer(rejected)]).toEqual([false, true]);
    const resent = { ...rejected, receipt_uploaded_at: new Date('2026-12-29T10:05:00Z') };
    expect([isAwaitingBank(resent), isRejectedAwaitedTransfer(resent)]).toEqual([true, false]);
  });

  it('QUI-1519: un aviso rechazado tampoco respalda un cobro, hasta que llegue otro comprobante', () => {
    const report = {
      state: 'pending', receipt_uploaded_at: new Date('2026-12-29T09:00:00Z'),
      gateway_response: { reported_payment: { source: 'staff' }, metadata: { bank_rejected_at: REJECTED_AT } },
    };
    expect(isRejectedAwaitedTransfer(report)).toBe(true);
    expect(isRejectedAwaitedTransfer({ ...report, receipt_uploaded_at: new Date('2026-12-29T10:05:00Z') })).toBe(false);
    expect(isRejectedAwaitedTransfer({ ...report, state: 'succeeded' })).toBe(false);
  });

  describe('cobrar una orden o una mesa', () => {
    const leg = (store_payment_method_id: number, amount = 1000) => ({ store_payment_method_id, amount });
    const decide = (over: Record<string, unknown> = {}) =>
      (OrderFlowService.prototype as any).transferToAwait.call({}, {
        dto: { payment_type: 'direct' }, legs: [leg(TRANSFER)], legMethodTypes: types,
        order: { payment_form: '1', service_session_id: null }, preClaimState: 'created',
        manualPendingPayments: [], settings: waits, excluded: false, ...over,
      });

    it('con «Esperar» deja esperando solo la transferencia, también en un pago dividido', () => {
      const transfer = leg(TRANSFER, 600);
      expect(decide({ legs: [leg(CASH, 400), transfer] })).toBe(transfer);
    });

    it('si Pagos rechazó la anterior, deja esperando la nueva', () => {
      const transfer = leg(TRANSFER);
      const rejected = awaited({}, { bank_rejected_at: REJECTED_AT });
      expect(decide({ legs: [transfer], manualPendingPayments: [rejected] })).toBe(transfer);
    });

    it('QUI-1519: haberla avisado no es verla en el banco: también espera', () => {
      const transfer = leg(TRANSFER);
      const report = { gateway_response: { reported_payment: { source: 'staff' }, table_session_id: 7 } };
      expect(decide({ legs: [transfer], manualPendingPayments: [report] })).toBe(transfer);
    });

    it.each([
      ['la tienda cierra la venta (de fábrica)', { settings: {} }],
      ['solo hay efectivo', { legs: [leg(CASH)] }],
      ['es un abono u otro cobro que no cierra la venta', { excluded: true }],
      ['la orden ya se entregó', { preClaimState: 'delivered' }],
      ['es a crédito', { order: { payment_form: '2' } }],
      ['es la cuota de un crédito', { dto: { payment_type: 'direct', installment_id: 3 } }],
      ['es la transferencia que ya había pedido el cliente', { manualPendingPayments: [{ gateway_response: {} }] }],
    ])('no espera si %s', (_name, over) => {
      expect(decide(over)).toBeNull();
    });

    it.each([
      ['dos transferencias en un cobro', { legs: [leg(TRANSFER), leg(TRANSFER)] }],
      ['otra transferencia de esa venta ya espera', { manualPendingPayments: [awaited()] }],
    ])('%s: no se puede esperar por las dos', (_name, over) => {
      expect(() => decide(over)).toThrow(expect.objectContaining({ errorCode: 'PAY_AWAIT_ONE_TRANSFER_001' }));
    });
  });

  describe('cobrar en la caja', () => {
    const charges = (dto: object) =>
      (PaymentsService.prototype as any).chargesOneTransfer.call(
        { loadLegMethodsById: async () => ({ [TRANSFER]: { type: 'bank_transfer' }, [CASH]: { type: 'cash' } }) },
        {},
        { store_id: 1, ...dto },
      );

    it('reconoce la transferencia, sola o en un pago dividido', async () => {
      expect(await charges({ store_payment_method_id: TRANSFER })).toBe(true);
      expect(await charges({ store_payment_method_id: CASH })).toBe(false);
      expect(await charges({ payments: [{ store_payment_method_id: CASH }, { store_payment_method_id: TRANSFER }] })).toBe(true);
    });

    it('con dos transferencias pide cobrar una sola', async () => {
      await expect(
        charges({ payments: [{ store_payment_method_id: TRANSFER }, { store_payment_method_id: TRANSFER }] }),
      ).rejects.toMatchObject({ errorCode: 'PAY_AWAIT_ONE_TRANSFER_001' });
    });
  });
});

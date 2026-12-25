import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ExecutionContext } from '@nestjs/common';
import { SplitOrderController } from '../../tables/split-order.controller';
import { TableSessionsController } from '../../tables/table-sessions.controller';
import { canConfirmTablePayments } from '../utils/payment-confirm-permission.util';
import { loadReceiptUploaders } from '../utils/payment-receipt-uploader.util';
import { PaymentConfirmGuard } from './payment-confirm.guard';

const context = (user: unknown) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ user, originalUrl: '/x' }) }) }) as unknown as ExecutionContext;
const permission = (name: string, status = 'active') => ({ name, status });

const WAITER = {
  id: 5,
  roles: ['waiter'],
  permissions: [
    permission('store:table_sessions:update'),
    permission('store:pos:access'),
    permission('store:orders:order_flow:create'),
  ],
};

describe('PaymentConfirmGuard (QUI-1351)', () => {
  const guard = new PaymentConfirmGuard();

  it('el mesero, aunque opere la mesa, recibe un mensaje claro en español', () => {
    expect(() => guard.canActivate(context(WAITER))).toThrow(
      expect.objectContaining({ errorCode: 'POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001' }),
    );
    try {
      guard.canActivate(context(WAITER));
    } catch (error) {
      expect((error as { getStatus(): number }).getStatus()).toBe(403);
      expect((error as { getResponse(): { message: string } }).getResponse().message).toContain('caja');
    }
  });

  it.each(['store:payments:validate', 'store:cash_registers:open_session', 'store:cash_registers:movements'])(
    'deja pasar a quien tiene %s, sin exigir permiso de mesas',
    (name) => {
      expect(guard.canActivate(context({ id: 1, roles: ['cashier'], permissions: [permission(name)] }))).toBe(true);
    },
  );

  it('un permiso de caja inactivo no cuenta', () => {
    const user = { id: 1, roles: ['x'], permissions: [permission('store:payments:validate', 'inactive')] };
    expect(() => guard.canActivate(context(user))).toThrow();
  });

  it('sin usuario no pasa', () => {
    expect(() => guard.canActivate(context(undefined))).toThrow();
  });

  it.each(['owner', 'admin', 'super_admin', 'OWNER'])('el rol %s confirma', (role) => {
    expect(canConfirmTablePayments({ roles: [role], permissions: [] })).toBe(true);
  });

  it('cierra los dos endpoints que confirman: la mesa y la cuenta dividida', () => {
    for (const handler of [
      TableSessionsController.prototype.confirmPayment,
      SplitOrderController.prototype.confirm,
    ]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([PaymentConfirmGuard]);
    }
  });

  it('«Cobrar» no cambia: no lleva este control', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SplitOrderController.prototype.pay)).toBeUndefined();
  });
});

describe('loadReceiptUploaders (QUI-1351)', () => {
  const at = new Date('2026-12-22T15:00:00Z');
  const run = (events: unknown[], uploadedAt: Date = at) =>
    loadReceiptUploaders({ order_events: { findMany: jest.fn().mockResolvedValue(events) } }, 1, [
      { id: 7, receipt_s3_key: 'k', receipt_uploaded_at: uploadedAt },
    ]);
  const event = (label: string, created_at = at) => ({ payment_id: 7, actor_label: label, created_at });

  it('gana el último evento del pago', async () => {
    expect((await run([event('Ana'), event('Luis')])).get(7)).toBe('Luis');
  });

  it('sin evento, o con el archivo posterior al evento, lo subió el cliente', async () => {
    expect((await run([])).get(7)).toBe('Cliente');
    expect((await run([event('Ana')], new Date(at.getTime() + 3_600_000))).get(7)).toBe('Cliente');
  });

  it('sin comprobantes no consulta', async () => {
    const findMany = jest.fn();
    await loadReceiptUploaders({ order_events: { findMany } }, 1, [{ id: 1, receipt_s3_key: null }]);
    expect(findMany).not.toHaveBeenCalled();
  });
});

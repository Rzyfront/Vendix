import { isBellNotificationEvent } from './notification-bell-event';

describe('isBellNotificationEvent (QUI-1196, staff bell)', () => {
  it('ignores the diner table echoes even when they carry id, title and body', () => {
    for (const type of [
      'bill.requested',
      'payment.pending',
      'payment.confirmed',
    ]) {
      expect(isBellNotificationEvent({ id: 9, type, title: 'Mesa 4', body: 'Eco' })).toBe(false);
    }
  });

  it('keeps showing and ringing the item and guest count table notices, as before the module (r4 H1)', () => {
    for (const type of ['item_added', 'guest_count_changed']) {
      expect(isBellNotificationEvent({ id: 9, type, title: 'Mesa 4', body: 'Aviso' })).toBe(true);
    }
  });

  it('keeps ignoring messages without id, membership-access and order telemetry', () => {
    expect(isBellNotificationEvent({ type: 'new_order' })).toBe(false);
    expect(isBellNotificationEvent({ id: 1, type: 'membership-access' })).toBe(false);
    expect(isBellNotificationEvent({ id: 2, type: 'order.production_status_changed' })).toBe(false);
    expect(isBellNotificationEvent(null)).toBe(false);
  });

  it('accepts the governed table notices and other real notices', () => {
    expect(isBellNotificationEvent({ id: 3, type: 'table_payment_pending' })).toBe(true);
    expect(isBellNotificationEvent({ id: 4, type: 'table_payment_confirmed' })).toBe(true);
    expect(isBellNotificationEvent({ id: 5, type: 'new_order' })).toBe(true);
  });

  it('ignores the floor plan signal of a notice whose flow skips the bell (r2 H5)', () => {
    expect(isBellNotificationEvent({ id: 9, type: 'table_call_waiter', floor_signal: true })).toBe(false);
  });
});

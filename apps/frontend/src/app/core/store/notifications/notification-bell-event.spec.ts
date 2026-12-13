import { isBellNotificationEvent } from './notification-bell-event';

describe('isBellNotificationEvent (QUI-1196, staff bell)', () => {
  it('ignores the diner table echoes even when they carry id, title and body', () => {
    for (const type of [
      'payment.pending',
      'payment.confirmed',
    ]) {
      expect(isBellNotificationEvent({ id: 9, type, title: 'Mesa 4', body: 'Eco' })).toBe(false);
    }
  });

  it('shows the bill.requested echo to every connected staff member, as before the module (the backend gates it by its flow)', () => {
    expect(
      isBellNotificationEvent({ id: 9, type: 'bill.requested', title: 'Solicitud de cuenta', body: 'Mesa 4 solicita la cuenta' }),
    ).toBe(true);
  });

  it('keeps showing and ringing the item and guest count table notices, as before the module', () => {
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

  it('ignores the floor plan signal of a notice whose flow skips the bell', () => {
    expect(isBellNotificationEvent({ id: 9, type: 'table_call_waiter', floor_signal: true })).toBe(false);
  });
});

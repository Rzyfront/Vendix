import { isStaffBellEvent } from './notification-bell-stream.filter';

describe('isStaffBellEvent (QUI-1196, staff bell stream)', () => {
  it.each([
    'bill.requested',
    'payment.pending',
    'payment.confirmed',
  ])('drops the diner table echo %s so it never rings nor shows in the bell', (type) => {
    expect(isStaffBellEvent({ id: 1, type, title: 't', body: 'b' })).toBe(false);
  });

  it.each(['item_added', 'guest_count_changed'])(
    'keeps the %s table notice on the staff bell, as before the module (r4 H1)',
    (type) => {
      expect(isStaffBellEvent({ id: 1, type, title: 'Mesa 4', body: 'b' })).toBe(true);
    },
  );

  it('keeps dropping the membership-access and order.* telemetry', () => {
    expect(isStaffBellEvent({ type: 'membership-access' })).toBe(false);
    expect(isStaffBellEvent({ id: 2, type: 'order.production_status_changed' })).toBe(false);
  });

  it('lets the governed table notices and other real notices through', () => {
    expect(isStaffBellEvent({ id: 3, type: 'table_payment_pending' })).toBe(true);
    expect(isStaffBellEvent({ id: 4, type: 'table_payment_confirmed' })).toBe(true);
    expect(isStaffBellEvent({ id: 5, type: 'table_request_bill' })).toBe(true);
    expect(isStaffBellEvent({ id: 6, type: 'new_order' })).toBe(true);
  });

  it('keeps passing the non-bell events the stream already carried', () => {
    expect(isStaffBellEvent({ type: 'subscription.updated' })).toBe(true);
    expect(isStaffBellEvent(null)).toBe(true);
  });

  it('drops the floor plan signal of a notice whose flow skips the bell (r2 H5)', () => {
    expect(isStaffBellEvent({ id: 0, type: 'table_call_waiter', floor_signal: true })).toBe(false);
    expect(isStaffBellEvent({ id: 7, type: 'table_call_waiter' })).toBe(true);
  });
});

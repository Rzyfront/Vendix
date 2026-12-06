import { payment_processing_mode_enum } from '@prisma/client';
import { PaymentsService } from './payments.service';

/**
 * QUI-1166 (P2-2) — what a POS sale settles in the act, for the station deposit rule of its
 * scheduled cart lines. Only money settled now counts: a gateway (Wompi, wallet, payment link)
 * or a cash-on-delivery charge is born `pending`, so it never confirms a station deposit
 * (`createForOrder` then rejects with STATION_BOOKING_021, covered in order-line-bookings spec).
 */
describe('PaymentsService — station deposit settled by a POS sale (posSalePaidNow)', () => {
  const STORE = 7;

  function build(method: { type: string; processing_mode?: payment_processing_mode_enum } | null) {
    const service = Object.create(PaymentsService.prototype) as any;
    const findFirst = jest.fn().mockResolvedValue(
      method
        ? {
            id: 3,
            store_id: STORE,
            system_payment_method: {
              type: method.type,
              processing_mode: method.processing_mode ?? payment_processing_mode_enum.DIRECT,
            },
          }
        : null,
    );
    const tx = { store_payment_methods: { findFirst } };
    const paidNow = (dto: Record<string, unknown>) =>
      service.posSalePaidNow(tx, { store_id: STORE, requires_payment: true, ...dto });
    return { paidNow, findFirst };
  }

  it('cash, card or transfer settle the whole sale now', async () => {
    for (const type of ['cash', 'card', 'bank_transfer']) {
      const { paidNow, findFirst } = build({ type });
      await expect(paidNow({ store_payment_method_id: 3 })).resolves.toBe('full');
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: 3, store_id: STORE },
        include: { system_payment_method: true },
      });
    }
  });

  it('a Wompi or wallet charge settles nothing now', async () => {
    for (const type of ['wompi', 'wallet']) {
      const { paidNow } = build({ type });
      await expect(paidNow({ store_payment_method_id: 3 })).resolves.toBe(0);
    }
  });

  it('cash on delivery settles nothing now', async () => {
    const { paidNow } = build({ type: 'cash', processing_mode: payment_processing_mode_enum.ON_DELIVERY });
    await expect(paidNow({ store_payment_method_id: 3 })).resolves.toBe(0);
  });

  it('a draft settles nothing and reads no method', async () => {
    const { paidNow, findFirst } = build({ type: 'cash' });
    await expect(paidNow({ is_draft: true, requires_payment: false, store_payment_method_id: 3 })).resolves.toBe(0);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('a credit sale settles only its initial payment, in cents (unchanged)', async () => {
    const { paidNow, findFirst } = build({ type: 'wompi' });
    await expect(
      paidNow({ requires_payment: false, installment_terms: { initial_payment: 200000.5 } }),
    ).resolves.toBe(20_000_050);
    await expect(paidNow({ requires_payment: false })).resolves.toBe(0);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('multi-tender legs (direct methods only) settle the whole sale (unchanged)', async () => {
    const { paidNow, findFirst } = build(null);
    await expect(
      paidNow({ payments: [{ store_payment_method_id: 3, amount: 100 }] }),
    ).resolves.toBe('full');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('without a usable method it leaves the rejection to the payment route (no deposit error first)', async () => {
    await expect(build({ type: 'cash' }).paidNow({})).resolves.toBe('full');
    await expect(build(null).paidNow({ store_payment_method_id: 99 })).resolves.toBe('full');
  });
});

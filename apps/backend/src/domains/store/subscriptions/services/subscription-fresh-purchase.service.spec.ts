import { Prisma } from '@prisma/client';
import { VendixHttpException } from '../../../../common/errors';
import { SubscriptionFreshPurchaseService } from './subscription-fresh-purchase.service';

/**
 * Como dueño de una tienda sin suscripción (p. ej. un comercio del aliado),
 * quiero que mi primera compra de plan cree la suscripción a la espera del
 * pago y me dé el widget, para pagar sin prueba gratis.
 */
describe('SubscriptionFreshPurchaseService', () => {
  const STORE_ID = 10;
  const PLAN_ID = 7;

  function build(opts: { price: number; existingSub?: boolean }) {
    const price = new Prisma.Decimal(opts.price);
    const plan = {
      id: PLAN_ID,
      code: 'api',
      state: 'active',
      archived_at: null,
      billing_cycle: 'annual',
      ai_feature_flags: null,
    };
    const tx = {
      store_subscriptions: {
        findUnique: jest
          .fn()
          .mockResolvedValue(opts.existingSub ? { id: 1 } : null),
        create: jest.fn(async ({ data }: any) => ({
          id: 300,
          ...data,
          plan,
        })),
      },
      subscription_events: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      subscription_plans: { findUnique: jest.fn().mockResolvedValue(plan) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      store_subscriptions: { update: jest.fn().mockResolvedValue({}) },
      subscription_invoices: {
        findUnique: jest.fn().mockResolvedValue({ metadata: { a: 1 } }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const billing: any = {
      computePricing: jest.fn().mockReturnValue({
        effective_price: price,
        base_price: price,
        margin_amount: new Prisma.Decimal(0),
      }),
      issueInvoice: jest.fn().mockResolvedValue({ id: 55 }),
    };
    const payment: any = {
      prepareWidgetCharge: jest.fn().mockResolvedValue({ widget: { w: 1 } }),
    };
    const resolver: any = { invalidate: jest.fn().mockResolvedValue(undefined) };
    const promotional: any = { applyCoupon: jest.fn() };
    const service = new SubscriptionFreshPurchaseService(
      billing,
      payment,
      resolver,
      promotional,
      prisma,
    );
    return { service, tx, prisma, billing, payment, resolver, promotional };
  }

  const input = () => ({
    storeId: STORE_ID,
    planId: PLAN_ID,
    userId: 42,
    couponCode: null,
    acknowledgmentMetadata: { no_refund_acknowledged: true },
    redirectUrl: 'https://app/volver',
    resolveCustomerEmail: jest.fn().mockResolvedValue('a@b.co'),
  });

  it('plan de pago: crea pending_payment, emite factura inicial y devuelve el widget', async () => {
    const h = build({ price: 499000 });
    const i = input();

    const result: any = await h.service.commitFreshPurchase(i);

    expect(h.tx.store_subscriptions.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        store_id: STORE_ID,
        plan_id: PLAN_ID,
        state: 'pending_payment',
        paid_plan_id: null,
        trial_ends_at: null,
      }),
    );
    expect(h.billing.issueInvoice).toHaveBeenCalledWith(300, {
      fromPlanId: null,
      toPlanId: PLAN_ID,
      changeKind: 'initial',
    });
    expect(h.prisma.store_subscriptions.update).toHaveBeenCalledWith({
      where: { id: 300 },
      data: expect.objectContaining({
        pending_plan_id: PLAN_ID,
        pending_change_invoice_id: 55,
        pending_change_kind: 'initial',
        pending_revert_state: 'no_plan',
      }),
    });
    expect(h.prisma.subscription_invoices.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: { metadata: { a: 1, no_refund_acknowledged: true } },
    });
    expect(h.payment.prepareWidgetCharge).toHaveBeenCalledWith(55, {
      customerEmail: 'a@b.co',
      redirectUrl: 'https://app/volver',
    });
    expect(h.resolver.invalidate).toHaveBeenCalledWith(STORE_ID);
    expect(result).toEqual(
      expect.objectContaining({
        kind: 'pending_payment',
        widget: { w: 1 },
        invoiceId: 55,
      }),
    );
  });

  it('plan gratis: queda active, sin factura ni widget, y aplica el cupón', async () => {
    const h = build({ price: 0 });
    const i = { ...input(), couponCode: 'PROMO' };

    const result: any = await h.service.commitFreshPurchase(i);

    expect(h.tx.store_subscriptions.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ state: 'active', paid_plan_id: PLAN_ID }),
    );
    expect(h.billing.issueInvoice).not.toHaveBeenCalled();
    expect(h.payment.prepareWidgetCharge).not.toHaveBeenCalled();
    expect(h.promotional.applyCoupon).toHaveBeenCalledWith(
      STORE_ID,
      'PROMO',
      42,
    );
    expect(result.kind).toBe('free_plan');
  });

  it('tienda que ya tiene suscripción: SUBSCRIPTION_010 y no emite factura', async () => {
    const h = build({ price: 499000, existingSub: true });

    const err = await h.service.commitFreshPurchase(input()).catch((e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getResponse().error_code).toBe('SUBSCRIPTION_010');
    expect(h.tx.store_subscriptions.create).not.toHaveBeenCalled();
    expect(h.billing.issueInvoice).not.toHaveBeenCalled();
  });
});

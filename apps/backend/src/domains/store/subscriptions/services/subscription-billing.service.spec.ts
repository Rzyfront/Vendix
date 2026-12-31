import { Prisma } from '@prisma/client';
import { SubscriptionBillingService } from './subscription-billing.service';

/**
 * Unit tests for SubscriptionBillingService.
 * Focus: computePricing (base + margin + fixed_surcharge), HALF_EVEN rounding,
 * issueInvoice split_breakdown, and free-plan skip.
 */
describe('SubscriptionBillingService', () => {
  let service: SubscriptionBillingService;
  let prismaMock: any;

  beforeEach(() => {
    prismaMock = {
      store_subscriptions: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      subscription_invoices: {
        create: jest.fn(),
        update: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      subscription_events: {
        create: jest.fn(),
      },
      partner_commissions: {
        create: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
    };
    service = new SubscriptionBillingService(prismaMock);
  });

  function subFixture(overrides: any = {}) {
    return {
      id: 1,
      store_id: 10,
      plan_id: 1,
      state: 'active',
      currency: 'USD',
      current_period_start: new Date('2026-04-01T00:00:00Z'),
      current_period_end: new Date('2026-05-01T00:00:00Z'),
      metadata: null,
      plan: {
        id: 1,
        code: 'pro',
        base_price: new Prisma.Decimal(100),
        max_partner_margin_pct: new Prisma.Decimal(30),
        billing_cycle: 'monthly',
      },
      partner_override: null,
      ...overrides,
    };
  }

  describe('computePricing', () => {
    it('no partner → effective_price = base_price, partner_org_id = null', () => {
      const sub = subFixture();
      const pricing = service.computePricing(sub);
      expect(pricing.effective_price.toFixed(2)).toBe('100.00');
      expect(pricing.margin_amount.toFixed(2)).toBe('0.00');
      expect(pricing.partner_org_id).toBeNull();
    });

    it('partner override with margin + fixed_surcharge → effective sums all', () => {
      const sub = subFixture({
        partner_override: {
          organization_id: 42,
          margin_pct: new Prisma.Decimal(20),
          fixed_surcharge: new Prisma.Decimal(5),
          is_active: true,
          base_plan: { max_partner_margin_pct: new Prisma.Decimal(30) },
        },
      });
      const pricing = service.computePricing(sub);
      // 100 + (100 * 20 / 100) + 5 = 125
      expect(pricing.effective_price.toFixed(2)).toBe('125.00');
      expect(pricing.margin_amount.toFixed(2)).toBe('20.00');
      expect(pricing.partner_org_id).toBe(42);
    });

    it('partner margin above plan cap → clamped to cap', () => {
      const sub = subFixture({
        partner_override: {
          organization_id: 42,
          margin_pct: new Prisma.Decimal(50), // requested 50
          fixed_surcharge: null,
          is_active: true,
          base_plan: { max_partner_margin_pct: new Prisma.Decimal(30) },
        },
      });
      const pricing = service.computePricing(sub);
      // Clamped at 30%. margin_amount = 100 * 30/100 = 30. effective = 130.
      expect(pricing.margin_pct.toFixed(2)).toBe('30.00');
      expect(pricing.margin_amount.toFixed(2)).toBe('30.00');
      expect(pricing.effective_price.toFixed(2)).toBe('130.00');
    });

    it('HALF_EVEN (banker rounding) for margin amount at 2 decimals', () => {
      // 100 * 12.345/100 = 12.345 → banker rounds to 12.34 (even)
      const sub = subFixture({
        plan: {
          id: 1,
          code: 'pro',
          base_price: new Prisma.Decimal(100),
          max_partner_margin_pct: new Prisma.Decimal(100),
          billing_cycle: 'monthly',
        },
        partner_override: {
          organization_id: 42,
          margin_pct: new Prisma.Decimal('12.345'),
          fixed_surcharge: null,
          is_active: true,
          base_plan: { max_partner_margin_pct: new Prisma.Decimal(100) },
        },
      });
      const pricing = service.computePricing(sub);
      // round2 is private; assert at storage boundary via toDecimalPlaces
      const stored = pricing.margin_amount.toDecimalPlaces(2, 6);
      expect(stored.toFixed(2)).toBe('12.34');
    });
  });

  describe('issueInvoice', () => {
    describe('dueBefore: el cron cobra solo lo que todavía toca (QUI-1531)', () => {
      const cutoff = new Date('2026-05-02T02:00:00Z');
      const issue = async (next_billing_at: Date | null, opts = {}, over = {}) => {
        prismaMock.$queryRaw
          .mockResolvedValueOnce([{ id: 1 }]) // FOR UPDATE
          .mockResolvedValueOnce([]); // last invoice number
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(subFixture({ next_billing_at, ...over }));
        prismaMock.subscription_invoices.create.mockImplementation(
          async ({ data }: any) => ({ id: 9, ...data }),
        );
        return service.issueInvoice(1, opts);
      };

      it('no factura si le dieron días después de armar la lista', async () => {
        const moved = new Date('2026-05-16T00:00:00Z');
        expect(await issue(moved, { dueBefore: cutoff })).toBeNull();
        expect(prismaMock.subscription_invoices.create).not.toHaveBeenCalled();
        expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
      });

      it('factura si el cobro sigue tocando, y sin la opción no mira la fecha', async () => {
        const due = new Date('2026-05-01T00:00:00Z');
        expect(await issue(due, { dueBefore: cutoff })).toMatchObject({ id: 9 });
        expect(await issue(new Date('2027-01-01T00:00:00Z'))).toMatchObject({ id: 9 });
      });

      const due = new Date('2026-05-02T00:00:00Z');
      const leaving = (scheduled_cancel_at: Date) =>
        issue(due, { dueBefore: cutoff }, { scheduled_cancel_at });

      it('no factura el día anterior a una tienda que pidió cancelar', async () => {
        expect(await leaving(due)).toBeNull();
        expect(prismaMock.subscription_invoices.create).not.toHaveBeenCalled();
      });

      it('si la tienda se va después del próximo cobro, sí factura', async () => {
        expect(await leaving(new Date('2026-06-02T00:00:00Z'))).toMatchObject({ id: 9 });
      });
    });

    it('free plan (base_price=0, no partner) → skips invoice, advances period', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
      prismaMock.store_subscriptions.findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue(
          subFixture({
            plan: {
              id: 1,
              code: 'core-free',
              base_price: new Prisma.Decimal(0),
              max_partner_margin_pct: null,
              billing_cycle: 'monthly',
            },
          }),
        );

      const result = await service.issueInvoice(1);

      expect(result).toBeNull();
      expect(prismaMock.subscription_invoices.create).not.toHaveBeenCalled();
      expect(prismaMock.store_subscriptions.update).toHaveBeenCalled();
      const eventArg = prismaMock.subscription_events.create.mock.calls[0][0];
      expect(eventArg.data.type).toBe('renewed');
      expect(eventArg.data.payload.skipped_reason).toBe('zero_price');
    });

    describe('free plan lapse', () => {
      function freeSub(overrides: any = {}, planOverrides: any = {}) {
        return subFixture({
          effective_price: new Prisma.Decimal(0),
          auto_renew: true,
          plan: {
            id: 1,
            code: 'free',
            base_price: new Prisma.Decimal(0),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
            is_promotional: false,
            ...planOverrides,
          },
          ...overrides,
        });
      }

      beforeEach(() => {
        prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
      });

      it('promo plan price 0, renewal → null, no update, no renewed event', async () => {
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(freeSub({}, { is_promotional: true }));

        const result = await service.issueInvoice(1);

        expect(result).toBeNull();
        expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
        expect(prismaMock.subscription_events.create).not.toHaveBeenCalled();
        expect(prismaMock.subscription_invoices.create).not.toHaveBeenCalled();
      });

      it('base free plan with auto_renew=true → advances period and writes renewed', async () => {
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(freeSub({ auto_renew: true }));

        const result = await service.issueInvoice(1);

        expect(result).toBeNull();
        expect(prismaMock.store_subscriptions.update).toHaveBeenCalled();
        const eventArg = prismaMock.subscription_events.create.mock.calls[0][0];
        expect(eventArg.data.type).toBe('renewed');
        expect(eventArg.data.payload.skipped_reason).toBe('zero_price');
      });

      it('base free plan with auto_renew=false → null, no update', async () => {
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(freeSub({ auto_renew: false }));

        const result = await service.issueInvoice(1);

        expect(result).toBeNull();
        expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
        expect(prismaMock.subscription_events.create).not.toHaveBeenCalled();
      });

      it("changeKind='resubscribe' to a free promo plan → still opens its period", async () => {
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(freeSub({}, { is_promotional: true }));

        const result = await service.issueInvoice(1, {
          changeKind: 'resubscribe',
        });

        expect(result).toBeNull();
        expect(prismaMock.store_subscriptions.update).toHaveBeenCalled();
        const eventArg = prismaMock.subscription_events.create.mock.calls[0][0];
        expect(eventArg.data.type).toBe('renewed');
      });
    });

    it('pending_credit > subtotal → applied capped at subtotal, remainder rolled over to metadata', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: 1 }]) // FOR UPDATE
        .mockResolvedValueOnce([]); // last invoice number search
      prismaMock.store_subscriptions.findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue(
          subFixture({
            metadata: { pending_credit: '200.00' },
            plan: {
              id: 1,
              code: 'pro',
              base_price: new Prisma.Decimal(80),
              max_partner_margin_pct: null,
              billing_cycle: 'monthly',
            },
          }),
        );
      prismaMock.subscription_invoices.create.mockResolvedValue({ id: 99 });

      await service.issueInvoice(1);

      const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
      // Subtotal goes to 0 (80 - 80 applied), credit_applied = 80.00
      expect(invArg.data.subtotal.toFixed(2)).toBe('0.00');
      expect(invArg.data.total.toFixed(2)).toBe('0.00');
      expect(invArg.data.metadata.credit_applied).toBe('80.00');

      // Remainder (200 - 80 = 120) persisted in metadata as string Decimal
      const updateCall =
        prismaMock.store_subscriptions.update.mock.calls.slice(-1)[0][0];
      expect(updateCall.data.metadata.pending_credit).toBe('120.00');
    });

    it('rollover chain: 3 cycles of subtotal $80 against credit $200 then drains', async () => {
      // Simulate 4 successive invoices with $80 subtotal and starting $200 credit.
      // Cycle 1: applied 80, remainder 120, charged 0
      // Cycle 2: applied 80, remainder 40, charged 0
      // Cycle 3: applied 40, remainder 0 (cleared), charged 40
      // Cycle 4: no credit, charged 80
      const expectations = [
        { applied: '80.00', subtotal: '0.00', remaining: '120.00' },
        { applied: '80.00', subtotal: '0.00', remaining: '40.00' },
        { applied: '40.00', subtotal: '40.00', remaining: undefined },
        { applied: '0.00', subtotal: '80.00', remaining: undefined },
      ];

      let currentMetadata: any = { pending_credit: '200.00' };

      for (const expected of expectations) {
        prismaMock.$queryRaw = jest
          .fn()
          .mockResolvedValueOnce([{ id: 1 }])
          .mockResolvedValueOnce([]);
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(
            subFixture({
              metadata: currentMetadata,
              plan: {
                id: 1,
                code: 'pro',
                base_price: new Prisma.Decimal(80),
                max_partner_margin_pct: null,
                billing_cycle: 'monthly',
              },
            }),
          );
        prismaMock.subscription_invoices.create = jest
          .fn()
          .mockResolvedValue({ id: 100 });
        prismaMock.store_subscriptions.update = jest.fn();

        await service.issueInvoice(1);

        const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
        expect(invArg.data.metadata.credit_applied).toBe(expected.applied);
        expect(invArg.data.subtotal.toFixed(2)).toBe(expected.subtotal);

        // Update metadata for the next cycle based on what the service wrote.
        if (expected.remaining !== undefined) {
          const updateCalls = prismaMock.store_subscriptions.update.mock.calls;
          const lastUpdate = updateCalls.slice(-1)[0][0];
          expect(lastUpdate.data.metadata.pending_credit).toBe(
            expected.remaining,
          );
          currentMetadata = lastUpdate.data.metadata;
        } else {
          // Either credit fully consumed (cleared) or no credit at all.
          if (expected.applied !== '0.00') {
            const lastUpdate =
              prismaMock.store_subscriptions.update.mock.calls.slice(-1)[0][0];
            expect(lastUpdate.data.metadata.pending_credit).toBeUndefined();
            currentMetadata = lastUpdate.data.metadata;
          } else {
            // No credit case: service should not update metadata (no credit
            // applied means no pending-credit branch taken).
            expect(
              prismaMock.store_subscriptions.update,
            ).not.toHaveBeenCalled();
            currentMetadata = {};
          }
        }
      }
    });

    it('with partner override → invoice.split_breakdown includes partner_org_id', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: 1 }]) // FOR UPDATE
        .mockResolvedValueOnce([]); // advisory lock last invoice number search
      prismaMock.store_subscriptions.findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue(
          subFixture({
            partner_override: {
              organization_id: 42,
              margin_pct: new Prisma.Decimal(20),
              fixed_surcharge: null,
              is_active: true,
              base_plan: { max_partner_margin_pct: new Prisma.Decimal(30) },
            },
          }),
        );
      prismaMock.subscription_invoices.create.mockResolvedValue({ id: 99 });

      await service.issueInvoice(1);

      const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
      expect(invArg.data.partner_organization_id).toBe(42);
      expect(invArg.data.split_breakdown.partner_org_id).toBe(42);
      expect(invArg.data.split_breakdown.partner_share).toBe('20.00');
      expect(invArg.data.split_breakdown.vendix_share).toBe('100.00');
      // Partner commission accrued
      expect(prismaMock.partner_commissions.create).toHaveBeenCalled();
    });

    it('uses a non-prorated target invoice preview for downgrades', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: 1 }])
        .mockResolvedValueOnce([]);
      prismaMock.store_subscriptions.findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue(
          subFixture({
            metadata: { pending_credit: '999999.00' },
            plan: {
              id: 10,
              code: 'pro_annual',
              base_price: new Prisma.Decimal('1290000'),
              max_partner_margin_pct: null,
              billing_cycle: 'annual',
            },
          }),
        );
      prismaMock.subscription_invoices.create.mockResolvedValue({ id: 99 });

      await service.issueInvoice(1, {
        prorated: false,
        fromPlanId: 10,
        toPlanId: 20,
        changeKind: 'downgrade',
        skipPendingCredit: true,
        invoicePreview: {
          total: '119000.00',
          period_start: '2026-05-02T00:00:00.000Z',
          period_end: '2026-06-01T00:00:00.000Z',
          line_items: [
            {
              description: 'Cambio a plan pro_monthly (ciclo nuevo, sin crédito)',
              quantity: 1,
              unit_price: '119000.00',
              total: '119000.00',
              meta: {
                plan_id: 20,
                plan_code: 'pro_monthly',
                billing_cycle: 'monthly',
                prorated: false,
                plan_change: true,
                kind: 'downgrade',
              },
            },
          ],
          split_breakdown: {
            vendix_share: '119000.00',
            partner_share: '0.00',
            margin_pct_used: '0.00',
            partner_org_id: null,
          },
        },
      });

      const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
      expect(invArg.data.subtotal.toFixed(2)).toBe('119000.00');
      expect(invArg.data.total.toFixed(2)).toBe('119000.00');
      expect(invArg.data.metadata.prorated).toBe(false);
      expect(invArg.data.metadata.credit_applied).toBe('0.00');
      expect(invArg.data.line_items[0].meta.plan_id).toBe(20);
      expect(invArg.data.line_items[0].meta.prorated).toBe(false);
      expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
    });

    describe('impuesto del plan (S13: tax_rate_pct)', () => {
      function issueWithRate(rate: unknown) {
        prismaMock.$queryRaw
          .mockResolvedValueOnce([{ id: 1 }])
          .mockResolvedValueOnce([]);
        prismaMock.store_subscriptions.findUniqueOrThrow = jest
          .fn()
          .mockResolvedValue(
            subFixture({
              plan: {
                id: 1,
                code: 'pro',
                base_price: new Prisma.Decimal(100),
                max_partner_margin_pct: null,
                billing_cycle: 'monthly',
                tax_rate_pct: rate,
              },
            }),
          );
        prismaMock.subscription_invoices.create.mockResolvedValue({ id: 99 });
        return service.issueInvoice(1);
      }

      it('tarifa 0 → línea excluida y tax_amount 0, igual que hoy', async () => {
        await issueWithRate(new Prisma.Decimal(0));

        const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
        expect(invArg.data.line_items[0].vat_excluded).toBe(true);
        expect(invArg.data.line_items[0].tax_rate_pct).toBeUndefined();
        expect(invArg.data.tax_amount.toFixed(2)).toBe('0.00');
        expect(invArg.data.subtotal.toFixed(2)).toBe('100.00');
        expect(invArg.data.total.toFixed(2)).toBe('100.00');
      });

      it('plan sin el campo → igual que tarifa 0', async () => {
        await issueWithRate(undefined);

        const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
        expect(invArg.data.line_items[0].vat_excluded).toBe(true);
        expect(invArg.data.tax_amount.toFixed(2)).toBe('0.00');
        expect(invArg.data.total.toFixed(2)).toBe('100.00');
      });

      it('tarifa 19 → línea gravada al 19 % y el impuesto se suma al total', async () => {
        await issueWithRate(new Prisma.Decimal(19));

        const invArg = prismaMock.subscription_invoices.create.mock.calls[0][0];
        expect(invArg.data.line_items[0].vat_excluded).toBe(false);
        expect(invArg.data.line_items[0].tax_rate_pct).toBe('19.00');
        expect(invArg.data.line_items[0].total).toBe('100.00');
        expect(invArg.data.subtotal.toFixed(2)).toBe('100.00');
        expect(invArg.data.tax_amount.toFixed(2)).toBe('19.00');
        expect(invArg.data.total.toFixed(2)).toBe('119.00');
        expect(invArg.data.metadata.document_discount).toBe('0.00');
      });
    });
  });
});

import {
  COMPLETED_SALE_STATES,
  RECOGNIZED_EXPENSE_STATES,
  PURCHASE_COMMITTED_STATES,
  computeOperatingRevenue,
  computeNetVatPosition,
  OPERATING_REVENUE_SQL,
  computeGrowth,
  sharesOfTotal,
  apportionCents,
  apportionOrderRevenue,
  lineRevenueWeight,
  ORDER_GOODS_REVENUE_SQL,
  ORDER_SHIPPING_REVENUE_SQL,
  LINE_REVENUE_WEIGHT_SQL,
  round2,
  sqlStateList,
  CostCoverage,
  buildCostCoverage,
  // CURRENT STOCK SNAPSHOT block — QUI-616
  classifyStockStatus,
  shareOfUniverse,
  resolveStockRowValue,
  lineStockUnitsSql,
  lineCogsSql,
  // CASH BASIS block — every symbol below MUST stay exported. Merging any
  // PR that deletes one of these will fail this spec; that is the canary
  // the per-PR merge loop relies on.
  CASH_INCOME_PAYMENT_STATES,
  REFUND_CASH_OUT_STATES,
  REFUND_PENDING_STATES,
  EXPENSE_CASH_OUT_STATES,
  PASSTHROUGH_TAX_TYPES,
  PASSTHROUGH_TAX_SET,
  prorateByPayment,
  // DISPATCH block — PLAN-analytics-despachos-2026-09-12
  DISPATCH_FULFILLED_STOP_RESULTS,
  DISPATCH_TERMINAL_STOP_RESULTS,
  DISPATCH_ACTIVE_ROUTE_STATES,
  DISPATCH_CLOSED_ROUTE_STATES,
  DISPATCH_EXCLUDED_ROUTE_STATES,
  DISPATCH_OUTBOUND_SUBTYPES,
  countDispatchStops,
  computeCashCollected,
  computeDeliveredValue,
  computeFulfillmentRate,
} from './analytics-metrics.contract';

/**
 * Analytics-metrics contract — regression spec.
 *
 * Anchor of the per-PR merge loop for ~33 reports/analytics PRs (see
 * `plans/validated-seeking-comet.md`, CP-REPORTS-ANALYTICS-MERGE-2026-08).
 *
 * The CASH BASIS symbols (CASH_INCOME_PAYMENT_STATES, REFUND_CASH_OUT_STATES,
 * REFUND_PENDING_STATES, EXPENSE_CASH_OUT_STATES, PASSTHROUGH_TAX_TYPES,
 * prorateByPayment) are the contract surface that the `dashboard_cash_basis`
 * panel depends on. Many of the 17 andres2005md PR branches were forked
 * from a pre-contract base; when rebased onto `origin/dev` without the
 * Anchor they would silently delete this block. This spec fails if any
 * symbol is missing or its value drifts.
 *
 * The spec is intentionally dependency-free (no Prisma, no Nest, no
 * fixtures) so it runs in <100ms and can gate every merge in CI even
 * when the `backend-test` job is disabled via `.github/workflows/ci.yml`.
 */
describe('Analytics-metrics contract (Anchor regression)', () => {
  describe('computeNetVatPosition — IVA-only estimate', () => {
    it('subtracts only deductible IVA and suffered reteIVA', () => {
      expect(
        computeNetVatPosition({
          iva_generado: 190,
          iva_descontable: 95,
          reteiva_sufrida: 15,
        }),
      ).toBe(80);
    });

    it('QUI-1418: takes out the IVA given back to customers (27.600 − 120.300)', () => {
      expect(
        computeNetVatPosition({
          iva_generado: 29_500,
          iva_devuelto: 1_900,
          iva_descontable: 120_300,
          reteiva_sufrida: 0,
        }),
      ).toBe(-92_700);
    });

    it('can return a negative favor balance', () => {
      expect(
        computeNetVatPosition({
          iva_generado: 50,
          iva_descontable: 100,
          reteiva_sufrida: 10,
        }),
      ).toBe(-60);
    });
  });

  describe('Devengo (accrual) constants', () => {
    it('exports COMPLETED_SALE_STATES as the canonical sale-completion tuple', () => {
      expect(COMPLETED_SALE_STATES).toEqual(['delivered', 'finished']);
    });

    it('exports RECOGNIZED_EXPENSE_STATES as the canonical expense-recognition tuple', () => {
      expect(RECOGNIZED_EXPENSE_STATES).toEqual(['approved', 'paid']);
    });

    it('exports PURCHASE_COMMITTED_STATES as the canonical purchase-commitment tuple', () => {
      expect(PURCHASE_COMMITTED_STATES).toEqual(['approved', 'partial', 'received']);
    });
  });

  describe('CASH BASIS constants — must never be removed by a stale-base rebase', () => {
    it('exports CASH_INCOME_PAYMENT_STATES', () => {
      expect(CASH_INCOME_PAYMENT_STATES).toEqual([
        'succeeded',
        'captured',
        'refunded',
        'partially_refunded',
      ]);
    });

    it('exports REFUND_CASH_OUT_STATES', () => {
      expect(REFUND_CASH_OUT_STATES).toEqual(['completed', 'approved']);
    });

    it('exports REFUND_PENDING_STATES', () => {
      expect(REFUND_PENDING_STATES).toEqual([
        'requested',
        'pending_approval',
        'processing',
      ]);
    });

    it('exports EXPENSE_CASH_OUT_STATES', () => {
      expect(EXPENSE_CASH_OUT_STATES).toEqual(['paid']);
    });

    it('exports PASSTHROUGH_TAX_TYPES', () => {
      expect(PASSTHROUGH_TAX_TYPES).toEqual(['iva', 'inc']);
    });

    it('exports PASSTHROUGH_TAX_SET derived from PASSTHROUGH_TAX_TYPES', () => {
      expect(PASSTHROUGH_TAX_SET).toBeInstanceOf(Set);
      expect([...PASSTHROUGH_TAX_SET]).toEqual(['iva', 'inc']);
    });

    it('exports prorateByPayment as a callable function', () => {
      expect(typeof prorateByPayment).toBe('function');
      // Smoke: amount/total=0.4 should yield 40% of the orderComponent
      expect(
        prorateByPayment(1000, 400, 1000),
      ).toBe(400);
      // Smoke: amount > total (defensive) should clamp to the component
      expect(
        prorateByPayment(1000, 2000, 1000),
      ).toBe(1000);
    });
  });

  describe('Operating revenue — formula is subtotal − discounts + shipping (no VAT)', () => {
    it('returns subtotal when no discounts and no shipping', () => {
      expect(
        computeOperatingRevenue({
          subtotal: 1000,
          discounts: 0,
          shipping: 0,
          shipping_tax: 0,
          tax: 190,
        }),
      ).toBe(1000);
    });

    it('subtracts discounts', () => {
      expect(
        computeOperatingRevenue({
          subtotal: 1000,
          discounts: 100,
          shipping: 0,
          shipping_tax: 0,
          tax: 171,
        }),
      ).toBe(900);
    });

    it('adds shipping', () => {
      expect(
        computeOperatingRevenue({
          subtotal: 1000,
          discounts: 100,
          shipping: 50,
          shipping_tax: 0,
          tax: 180,
        }),
      ).toBe(950);
    });

    it('ignores tax (the field is present for context but never enters the formula)', () => {
      const taxZero = computeOperatingRevenue({
        subtotal: 500,
        discounts: 0,
        shipping: 0,
        shipping_tax: 0,
        tax: 0,
      });
      const taxHigh = computeOperatingRevenue({
        subtotal: 500,
        discounts: 0,
        shipping: 0,
        shipping_tax: 0,
        tax: 5000,
      });
      expect(taxZero).toBe(taxHigh);
    });

    it('enters taxed freight on its base: shipping tax is excluded from revenue', () => {
      // Tarifa de envío $15.000 con INC 8 % incluido: base 13.888,89 + 1.111,11.
      expect(
        computeOperatingRevenue({
          subtotal: 1000,
          discounts: 0,
          shipping: 15000,
          shipping_tax: 1111.11,
          tax: 190,
        }),
      ).toBeCloseTo(1000 + 13888.89, 2);
    });

    it('OPERATING_REVENUE_SQL subtracts the frozen shipping tax', () => {
      const sql = (OPERATING_REVENUE_SQL as unknown as { strings: string[] })
        .strings.join('');
      expect(sql).toContain(
        'o.shipping_cost - COALESCE(o.shipping_tax_amount, 0)',
      );
    });
  });

  describe('Growth — null when previous is 0 (no base for comparison)', () => {
    it('returns null when previous = 0', () => {
      expect(computeGrowth(100, 0)).toBeNull();
    });

    it('returns 0 when current = previous = 0 (treated as null too)', () => {
      expect(computeGrowth(0, 0)).toBeNull();
    });

    // Estas dos esperaban una FRACCIÓN (0.5 / -0.5). `computeGrowth` devuelve un
    // PORCENTAJE: su propio doc comment lo dice en mayúsculas (`:241`) y el
    // cuerpo termina en `* 100` (`:254`). El spec estaba escrito contra una API
    // imaginada, igual que las de `CostCoverage` y `sqlStateList` en este mismo
    // archivo — y las tres sobrevivieron porque los `TS2339` tumbaban la suite
    // entera antes de que ninguna aserción llegara a ejecutarse.
    it('returns the percent change when previous > 0', () => {
      expect(computeGrowth(150, 100)).toBe(50);
    });

    it('returns the negative percent change', () => {
      expect(computeGrowth(50, 100)).toBe(-50);
    });
  });

  describe('sharesOfTotal — shares of the same parts that add up to exactly 100 (QUI-612)', () => {
    const sum = (values: number[]) => values.reduce((acc, v) => acc + v, 0);

    it('keeps exact shares untouched', () => {
      expect(sharesOfTotal([60000, 30000, 10000])).toEqual([60, 30, 10]);
    });

    it('adds up to 100 where per-part round2 drifts (6 equal parts → 100.02)', () => {
      const shares = sharesOfTotal([1, 1, 1, 1, 1, 1]);
      expect(Math.round(sum(shares) * 100)).toBe(10000);
      for (const share of shares) {
        expect(Math.abs(share - 100 / 6)).toBeLessThan(0.01);
      }
    });

    it('gives the leftover hundredth to the first part on a tie (deterministic)', () => {
      expect(sharesOfTotal([1, 1, 1])).toEqual([33.34, 33.33, 33.33]);
    });

    it('has no share to distribute when the total is not positive: every part is 0', () => {
      expect(sharesOfTotal([0, 0])).toEqual([0, 0]);
      expect(sharesOfTotal([])).toEqual([]);
    });
  });

  describe('operating revenue split by line (Ventas por Categoría, QUI-612)', () => {
    const sum = (values: number[]) => values.reduce((acc, v) => acc + v, 0);

    it('goods + shipping SQL are the same terms as OPERATING_REVENUE_SQL', () => {
      const goods = (ORDER_GOODS_REVENUE_SQL as any).sql as string;
      const shipping = (ORDER_SHIPPING_REVENUE_SQL as any).sql as string;
      const operating = (OPERATING_REVENUE_SQL as any).sql as string;
      expect(goods).toBe('(o.subtotal_amount - o.discount_amount)');
      expect(shipping).toBe('(o.shipping_cost - COALESCE(o.shipping_tax_amount, 0))');
      expect(operating).toBe(
        `(${goods.slice(1, -1)} + ${shipping})`,
      );
      expect((LINE_REVENUE_WEIGHT_SQL as any).sql).toBe(
        '(oi.total_price - COALESCE(oi.discount_amount, 0))',
      );
    });

    it('prorates a legacy order-level discount by total_price', () => {
      // subtotal 100.000 − descuento de orden 10.000; líneas 60.000 / 40.000.
      const weights = [
        lineRevenueWeight({ total_price: 60000, discount_amount: null }),
        lineRevenueWeight({ total_price: 40000 }),
      ];
      expect(apportionOrderRevenue(90000, weights)).toEqual([54000, 36000]);
    });

    it('uses the line discount when the line carries it', () => {
      // Línea A 60.000 con descuento propio 10.000, línea B 40.000 sin
      // descuento: orden subtotal 100.000, descuento 10.000.
      const weights = [
        lineRevenueWeight({ total_price: 60000, discount_amount: 10000 }),
        lineRevenueWeight({ total_price: 40000, discount_amount: 0 }),
      ];
      expect(apportionOrderRevenue(90000, weights)).toEqual([50000, 40000]);
    });

    it('never drops the order revenue: drift spread, zero weights split equally, no lines → []', () => {
      // Subtotal 100 pero las líneas vivas suman 80 (una cancelada sin recalcular).
      expect(sum(apportionOrderRevenue(100, [50, 30]))).toBe(100);
      expect(apportionOrderRevenue(30, [0, 0, 0])).toEqual([10, 10, 10]);
      expect(apportionOrderRevenue(30, [])).toEqual([]);
    });

    it('Σ split goods + Σ shipping net = computeOperatingRevenue of the same orders', () => {
      const orders = [
        { subtotal: 100000, discount: 10000, shipping: 11900, shipping_tax: 1900, lines: [60000, 40000] },
        { subtotal: 50000, discount: 5000, shipping: 0, shipping_tax: 0, lines: [50000] },
        { subtotal: 33333.33, discount: 3333.33, shipping: 5000, shipping_tax: 0, lines: [11111.11, 11111.11, 11111.11] },
      ];
      const lineParts = orders.flatMap((o) =>
        apportionOrderRevenue(o.subtotal - o.discount, o.lines),
      );
      const shippingNet = sum(orders.map((o) => o.shipping - o.shipping_tax));
      const resumen = computeOperatingRevenue({
        subtotal: sum(orders.map((o) => o.subtotal)),
        discounts: sum(orders.map((o) => o.discount)),
        shipping: sum(orders.map((o) => o.shipping)),
        shipping_tax: sum(orders.map((o) => o.shipping_tax)),
        tax: 0,
      });
      const rows = apportionCents([...lineParts, shippingNet]);
      expect(Math.round(sum(rows) * 100)).toBe(Math.round(round2(resumen) * 100));
    });
  });

  describe('apportionCents — money parts that add up to the rounded total', () => {
    const sum = (values: number[]) => values.reduce((acc, v) => acc + v, 0);

    it('keeps exact cents untouched', () => {
      expect(apportionCents([54000, 36000, 10000])).toEqual([54000, 36000, 10000]);
    });

    it('gives the leftover cent so three thirds of 100 add up to 100.00', () => {
      const parts = apportionCents([100 / 3, 100 / 3, 100 / 3]);
      expect(parts).toEqual([33.34, 33.33, 33.33]);
      expect(Math.round(sum(parts) * 100)).toBe(10000);
    });
  });

  describe('round2 — half-away-from-zero at 2 decimals', () => {
    it('rounds 1.005 to 1.01 (not 1.00)', () => {
      expect(round2(1.005)).toBe(1.01);
    });
    it('rounds 1.0049 to 1.00', () => {
      expect(round2(1.0049)).toBe(1.0);
    });
    it('rounds -1.005 to -1.01', () => {
      expect(round2(-1.005)).toBe(-1.01);
    });
  });

  describe('sqlStateList — safe Prisma.Sql template for IN (...) clauses', () => {
    // La aserción anterior afirmaba que los estados viajan como PARÁMETROS
    // (`values`), y es falso: `sqlStateList` usa `Prisma.raw` (contrato `:159`),
    // que INTERPOLA los literales en el texto SQL y deja `values` vacío. Eso es
    // deliberado y está documentado en `:149-151` — la comparación tiene que
    // quedar sobre el tipo enum nativo para que los índices
    // `(store_id, state, created_at)` sigan siendo usables; un
    // `state::text = ANY($1)` los tiraría.
    //
    // Lo importante: si no hay parametrización, lo ÚNICO que separa a esta
    // función de una inyección SQL es el filtro `SAFE_STATE_REGEX` (`:142`,
    // `/^[a-z_]+$/`). El spec anterior no lo probaba — afirmaba una seguridad
    // que venía de otro mecanismo. Aquí se prueba el mecanismo real.
    it('interpola los literales en el texto, no como parámetros', () => {
      const sql = sqlStateList(COMPLETED_SALE_STATES);
      expect(typeof sql).not.toBe('string');
      expect((sql as any).strings).toBeDefined();
      expect((sql as any).values).toEqual([]);
      expect(sql.sql).toBe(
        COMPLETED_SALE_STATES.map((s) => `'${s}'`).join(', '),
      );
    });

    it('el filtro de charset descarta un literal con intención de inyección', () => {
      // Con `'; DROP TABLE orders; --` el filtro lo descarta y, al no quedar
      // ninguno válido, la función prefiere reventar antes que emitir un `IN ()`
      // vacío —que en Postgres es error de sintaxis— o, peor, la carga útil.
      expect(() => sqlStateList(["x'; DROP TABLE orders; --"])).toThrow(
        'sqlStateList: no valid state literals',
      );
      // Y si viene mezclado con uno legítimo, sólo sobrevive el legítimo.
      const mixto = sqlStateList(['delivered', "x'; DROP TABLE orders; --"]);
      expect(mixto.sql).toBe("'delivered'");
    });
  });

  describe('CostCoverage — emitted whenever COGS is emitted (rule 7 of tz:audit)', () => {
    // Estas aserciones nombraban `total_units` y `warns_when_partial`, dos
    // propiedades que `CostCoverage` no tiene ni tuvo: la forma real es
    // `units_total` / `units_without_cost` / `coverage_ratio` (contrato
    // `:217-224`). No era una regresión del contrato — el contrato está en uso
    // productivo y `org-inventory-reports.service.ts:397` y `:457` arman con
    // esos tres campos el mensaje que ve el usuario cuando la valuación es
    // parcial. El spec era el equivocado, y el spec hermano
    // `org-inventory-reports.service.spec.ts` ya usaba los nombres buenos.
    //
    // Por qué sobrevivió: dos `TS2339` no producen un fallo de aserción, tumban
    // la suite entera, y una suite que no compila reporta `Tests: 0 total` y NO
    // aparece en el conteo de `Tests:`. Encima `nest build` no la ve, porque
    // `tsconfig.build.json` excluye las specs. Sólo jest sobre la carpeta
    // completa la delata.
    //
    // `warns_when_partial` se traduce a su equivalente real: la cobertura
    // parcial es exactamente `coverage_ratio < 1`.
    it('buildCostCoverage flags when any unit lacks a snapshot cost', () => {
      const cov: CostCoverage = buildCostCoverage(100, 5);
      expect(cov.units_total).toBe(100);
      expect(cov.units_without_cost).toBe(5);
      expect(cov.coverage_ratio).toBeCloseTo(0.95);
      expect(cov.coverage_ratio).toBeLessThan(1);
    });

    it('buildCostCoverage is clean when every unit has a snapshot cost', () => {
      const cov: CostCoverage = buildCostCoverage(100, 0);
      expect(cov.units_total).toBe(100);
      expect(cov.units_without_cost).toBe(0);
      expect(cov.coverage_ratio).toBe(1);
    });
  });

  // ===========================================================================
  // DISPATCH block — PLAN-analytics-despachos-2026-09-12, Paso 1.
  // ===========================================================================
  describe('Dispatch constants — canonical tuples', () => {
    it('exports DISPATCH_FULFILLED_STOP_RESULTS', () => {
      expect(DISPATCH_FULFILLED_STOP_RESULTS).toEqual(['delivered', 'partial']);
    });

    it('exports DISPATCH_TERMINAL_STOP_RESULTS', () => {
      expect(DISPATCH_TERMINAL_STOP_RESULTS).toEqual([
        'delivered',
        'partial',
        'rejected',
        'released',
      ]);
    });

    it('exports DISPATCH_ACTIVE_ROUTE_STATES', () => {
      expect(DISPATCH_ACTIVE_ROUTE_STATES).toEqual([
        'draft',
        'dispatched',
        'in_transit',
      ]);
    });

    it('exports DISPATCH_CLOSED_ROUTE_STATES', () => {
      expect(DISPATCH_CLOSED_ROUTE_STATES).toEqual(['closed']);
    });

    it('exports DISPATCH_EXCLUDED_ROUTE_STATES', () => {
      expect(DISPATCH_EXCLUDED_ROUTE_STATES).toEqual(['voided']);
    });

    it('exports DISPATCH_OUTBOUND_SUBTYPES', () => {
      expect(DISPATCH_OUTBOUND_SUBTYPES).toEqual(['customer_delivery']);
    });
  });

  describe('countDispatchStops — mirrors the former private countStops', () => {
    it('buckets delivered/partial together, and pending/in_progress together', () => {
      const stops = [
        { status: 'delivered' },
        { status: 'partial' },
        { status: 'rejected' },
        { status: 'released' },
        { status: 'pending' },
        { status: 'in_progress' },
      ];
      expect(countDispatchStops(stops)).toEqual({
        delivered: 2,
        rejected: 1,
        released: 1,
        pending: 2,
      });
    });

    it('returns all-zero counts for an empty route', () => {
      expect(countDispatchStops([])).toEqual({
        delivered: 0,
        rejected: 0,
        released: 0,
        pending: 0,
      });
    });
  });

  describe('computeCashCollected — PARITY with route-flow.service.ts close() (:1141-1152)', () => {
    // Réplica INLINE, literal, del bloque original de `route-flow.service.ts`
    // (líneas ~1141-1152) tal como existía antes de que `close()` empezara a
    // llamar a `computeCashCollected`. Esta función NO se importa de ningún
    // lado — es una copia congelada a propósito, para que este test detecte
    // cualquier divergencia futura entre el contrato y la fórmula original.
    function originalCashCollectedFromRouteFlow(
      stops: {
        is_prepaid: boolean;
        payment_method?: string | null;
        collected_amount?: number | string | null;
        anticipo_amount?: number | string | null;
      }[],
    ): number {
      return stops
        .filter((s) => !s.is_prepaid)
        .filter((s) => !s.payment_method || s.payment_method === 'cash')
        .reduce(
          (sum, s) =>
            sum + Number(s.collected_amount || 0) + Number(s.anticipo_amount || 0),
          0,
        );
    }

    const stops = [
      // Cash, no prepagada → cuenta.
      { is_prepaid: false, payment_method: null, collected_amount: 50000, anticipo_amount: 0 },
      // Cash explícito, no prepagada → cuenta.
      { is_prepaid: false, payment_method: 'cash', collected_amount: 30000, anticipo_amount: 5000 },
      // Transferencia → NO cuenta como caja.
      { is_prepaid: false, payment_method: 'transfer', collected_amount: 20000, anticipo_amount: 0 },
      // Tarjeta → NO cuenta como caja.
      { is_prepaid: false, payment_method: 'card', collected_amount: 15000, anticipo_amount: 0 },
      // Prepagada en cash → NO cuenta (excluida por is_prepaid, sin importar el método).
      { is_prepaid: true, payment_method: 'cash', collected_amount: 99999, anticipo_amount: 0 },
      // Cash, no prepagada, con anticipo → ambos términos cuentan.
      { is_prepaid: false, payment_method: null, collected_amount: 0, anticipo_amount: 12000 },
    ];

    it('exige el MISMO número que la fórmula original de route-flow.service.ts', () => {
      const fromContract = computeCashCollected(stops);
      const fromOriginal = originalCashCollectedFromRouteFlow(stops);
      expect(fromContract).toBe(fromOriginal);
      expect(fromContract).toBe(50000 + (30000 + 5000) + 0 + 0 + 0 + 12000);
    });

    it('conserva paridad también en el caso vacío', () => {
      expect(computeCashCollected([])).toBe(originalCashCollectedFromRouteFlow([]));
      expect(computeCashCollected([])).toBe(0);
    });
  });

  describe('computeDeliveredValue — collected+anticipo+withholding on fulfilled, + grand_total on prepaid-fulfilled', () => {
    it('sums the cash-basis components for a non-prepaid fulfilled stop', () => {
      const value = computeDeliveredValue([
        {
          status: 'delivered',
          is_prepaid: false,
          collected_amount: 40000,
          anticipo_amount: 1000,
          withholding_amount: 2000,
          grand_total: 999999, // ignored: not prepaid
        },
      ]);
      expect(value).toBe(43000);
    });

    it('adds grand_total ON TOP for a prepaid fulfilled stop (not instead of)', () => {
      const value = computeDeliveredValue([
        {
          status: 'partial', // partial counts as fulfilled (historical read)
          is_prepaid: true,
          collected_amount: 0,
          anticipo_amount: 0,
          withholding_amount: 3000, // a prepaid order can still carry a withholding
          grand_total: 100000,
        },
      ]);
      expect(value).toBe(3000 + 100000);
    });

    it('ignores non-fulfilled stops entirely (rejected/released/pending)', () => {
      const value = computeDeliveredValue([
        { status: 'rejected', is_prepaid: false, collected_amount: 5000 },
        { status: 'released', is_prepaid: false, collected_amount: 5000 },
        { status: 'pending', is_prepaid: false, collected_amount: 5000 },
      ]);
      expect(value).toBe(0);
    });
  });

  describe('computeFulfillmentRate — fulfilled / (terminal - released), as a PERCENTAGE', () => {
    it('excludes released stops from the denominator', () => {
      // 2 delivered, 1 rejected, 2 released, 1 pending (non-terminal, ignored).
      const stops = [
        { status: 'delivered' },
        { status: 'delivered' },
        { status: 'rejected' },
        { status: 'released' },
        { status: 'released' },
        { status: 'pending' },
      ];
      // terminal = 5 (delivered x2, rejected x1, released x2), released = 2
      // denominator = 5 - 2 = 3; fulfilled = 2 → 2/3 * 100
      expect(computeFulfillmentRate(stops)).toBeCloseTo((2 / 3) * 100);
    });

    it('returns 0 when the denominator is 0 (no terminal stops yet)', () => {
      expect(computeFulfillmentRate([{ status: 'pending' }])).toBe(0);
      expect(computeFulfillmentRate([])).toBe(0);
    });

    it('returns 0 when every terminal stop was released', () => {
      expect(
        computeFulfillmentRate([{ status: 'released' }, { status: 'released' }]),
      ).toBe(0);
    });

    it('returns 100 when every non-released terminal stop is fulfilled', () => {
      expect(
        computeFulfillmentRate([
          { status: 'delivered' },
          { status: 'partial' },
          { status: 'released' },
        ]),
      ).toBe(100);
    });
  });

  // QUI-1017 — COGS multiplica por unidades de STOCK, no por `quantity`.
  describe('lineStockUnitsSql / lineCogsSql', () => {
    it('usa stock_units_consumed y cae a quantity (peso legado, presentación, QUI-978)', () => {
      expect(lineStockUnitsSql().sql).toBe(
        'COALESCE(oi.stock_units_consumed, oi.quantity)',
      );
      expect(lineCogsSql().sql).toBe(
        '(COALESCE(oi.stock_units_consumed, oi.quantity) * COALESCE(oi.cost_price, 0))',
      );
    });

    it('respeta el alias de la tabla', () => {
      expect(lineCogsSql('i').sql).toBe(
        '(COALESCE(i.stock_units_consumed, i.quantity) * COALESCE(i.cost_price, 0))',
      );
    });

    it('rechaza un alias que no es un identificador SQL', () => {
      expect(() => lineCogsSql('oi; DROP TABLE x')).toThrow('Invalid SQL alias');
    });
  });

  describe('Current stock snapshot — QUI-616', () => {
    it('classifyStockStatus: 0 units is out of stock, at or below the threshold is low, above it is in stock', () => {
      expect(classifyStockStatus(0, 5)).toBe('out_of_stock');
      expect(classifyStockStatus(1, 5)).toBe('low_stock');
      expect(classifyStockStatus(5, 5)).toBe('low_stock');
      expect(classifyStockStatus(6, 5)).toBe('in_stock');
    });

    it('shareOfUniverse: percentage over its own universe, 0 for an empty universe', () => {
      expect(shareOfUniverse(1, 4)).toBe(25);
      expect(shareOfUniverse(0, 4)).toBe(0);
      expect(shareOfUniverse(0, 0)).toBe(0);
    });

    it('resolveStockRowValue: average uses the unit cost, then the layers, else 0 with every unit without cost', () => {
      const costingMethod = 'weighted_average' as const;
      expect(
        resolveStockRowValue({
          quantity: 5,
          layerValue: 50,
          layerUnits: 5,
          layerUnitsWithoutCost: 0,
          unitCost: null,
          costingMethod,
        }),
      ).toEqual({ value: 50, unitsWithoutCost: 0 });
      const noLayers = {
        layerValue: undefined,
        layerUnits: 0,
        layerUnitsWithoutCost: 0,
        costingMethod,
      };
      expect(
        resolveStockRowValue({ ...noLayers, quantity: 3, unitCost: 4 }),
      ).toEqual({ value: 12, unitsWithoutCost: 0 });
      expect(
        resolveStockRowValue({ ...noLayers, quantity: 2, unitCost: null }),
      ).toEqual({ value: 0, unitsWithoutCost: 2 });
    });

    // QUI-1497: 100 units at $1.000 without a layer, 1 received at $2.000.
    it('resolveStockRowValue: layers that hold only part of the units never hide the rest', () => {
      const received = {
        quantity: 101,
        layerValue: 2_000,
        layerUnits: 1,
        layerUnitsWithoutCost: 0,
      };
      const averaged = resolveStockRowValue({
        ...received,
        unitCost: 102_000 / 101,
        costingMethod: 'weighted_average',
      });
      expect(averaged.value).toBeCloseTo(102_000, 6);
      expect(averaged.unitsWithoutCost).toBe(0);
      expect(
        resolveStockRowValue({
          ...received,
          unitCost: 1_000,
          costingMethod: 'fifo',
        }),
      ).toEqual({ value: 102_000, unitsWithoutCost: 0 });
      // No usable unit cost: the layers are the only known value, and the
      // other 100 units are reported as without cost.
      for (const unitCost of [null, 0]) {
        expect(
          resolveStockRowValue({
            ...received,
            unitCost,
            costingMethod: 'weighted_average',
          }),
        ).toEqual({ value: 2_000, unitsWithoutCost: 100 });
      }
    });

    // QUI-1497: 100 at $1.000 and 100 at $2.000, then 100 leave at the $1.500
    // average. The oldest layer is gone, but the other 100 are worth $150.000.
    it('resolveStockRowValue: layers that hold every unit value the stock only with FIFO', () => {
      const left = {
        quantity: 100,
        layerValue: 200_000,
        layerUnits: 100,
        layerUnitsWithoutCost: 0,
        unitCost: 1_500,
      };
      expect(
        resolveStockRowValue({ ...left, costingMethod: 'weighted_average' }),
      ).toEqual({ value: 150_000, unitsWithoutCost: 0 });
      expect(resolveStockRowValue({ ...left, costingMethod: 'fifo' })).toEqual({
        value: 200_000,
        unitsWithoutCost: 0,
      });
    });

    it('resolveStockRowValue: units in a layer of unknown cost are reported as without cost', () => {
      expect(
        resolveStockRowValue({
          quantity: 101,
          layerValue: 2_000,
          layerUnits: 101,
          layerUnitsWithoutCost: 100,
          unitCost: 2_000,
          costingMethod: 'fifo',
        }),
      ).toEqual({ value: 2_000, unitsWithoutCost: 100 });
    });
  });
});

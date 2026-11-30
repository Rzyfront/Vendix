import {
  COMPLETED_SALE_STATES,
  RECOGNIZED_EXPENSE_STATES,
  PURCHASE_COMMITTED_STATES,
  computeOperatingRevenue,
  computeNetVatPosition,
  OPERATING_REVENUE_SQL,
  computeGrowth,
  round2,
  sqlStateList,
  CostCoverage,
  buildCostCoverage,
  lineStockUnitsSql,
  lineCogsSql,
  lineCostRescaledSql,
  lineUnitCostSql,
  resolveLineUnitCost,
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
        `(COALESCE(oi.stock_units_consumed, oi.quantity) * ${lineUnitCostSql().sql})`,
      );
    });

    it('respeta el alias de la tabla', () => {
      expect(lineCogsSql('i').sql).toBe(
        `(COALESCE(i.stock_units_consumed, i.quantity) * ${lineUnitCostSql('i').sql})`,
      );
      expect(lineUnitCostSql('i').sql).not.toMatch(/\boi\./);
    });

    it('rechaza un alias que no es un identificador SQL', () => {
      expect(() => lineCogsSql('oi; DROP TABLE x')).toThrow('Invalid SQL alias');
      expect(() => lineCostRescaledSql('x) OR (1=1')).toThrow('Invalid SQL alias');
    });
  });

  // QUI-1017 (devuelto por QA) — costo legado guardado por unidad de PRECIO.
  describe('lineUnitCostSql / resolveLineUnitCost — costo legado por unidad de precio', () => {
    it('el SQL reescala solo con escala > 1, costo y cobro positivos, y costo > precio × √N', () => {
      const sql = lineUnitCostSql().sql;
      expect(sql).toContain('COALESCE(oi.price_unit_quantity, 1) > 1');
      expect(sql).toContain('COALESCE(oi.cost_price, 0) > 0');
      expect(sql).toContain('COALESCE(oi.total_price, 0) > 0');
      expect(sql).toContain(
        'oi.cost_price * COALESCE(oi.stock_units_consumed, oi.quantity) > oi.total_price * SQRT(oi.price_unit_quantity::numeric)',
      );
      expect(sql).toContain('THEN oi.cost_price / oi.price_unit_quantity');
      expect(sql).toContain('ELSE COALESCE(oi.cost_price, 0) END');
    });

    it('caso reportado (orden 21444): 300 g a $25.000/kg con costo 20.000 guardado por kg ⇒ $6.000, no $6.000.000', () => {
      const line = {
        quantity: 300,
        stock_units_consumed: null,
        cost_price: '20000',
        total_price: '7500',
        price_unit_quantity: 1000,
      };
      const { unit_cost, rescaled } = resolveLineUnitCost(line);
      expect(rescaled).toBe(true);
      expect(unit_cost).toBe(20);
      expect(unit_cost * 300).toBe(6000);
    });

    it('costo bien guardado por gramo no se toca (bandejas 1.500 g a $40/g, costo $20/g)', () => {
      expect(
        resolveLineUnitCost({
          quantity: 1500,
          stock_units_consumed: null,
          cost_price: 20,
          total_price: 60000,
          price_unit_quantity: 1000,
        }),
      ).toEqual({ unit_cost: 20, rescaled: false });
    });

    it('venta con pérdida real o descuento fuerte no se reescala (costo 10× el precio cobrado)', () => {
      expect(
        resolveLineUnitCost({
          quantity: 100,
          stock_units_consumed: null,
          cost_price: 400,
          total_price: 4000,
          price_unit_quantity: 1000,
        }).rescaled,
      ).toBe(false);
    });

    it('sin escala, sin costo o sin cobro no hay base para decidir: se deja el snapshot', () => {
      const base = { quantity: 300, stock_units_consumed: null, cost_price: 20000, total_price: 7500 };
      expect(resolveLineUnitCost({ ...base, price_unit_quantity: 1 }).rescaled).toBe(false);
      expect(resolveLineUnitCost({ ...base, price_unit_quantity: null }).rescaled).toBe(false);
      expect(
        resolveLineUnitCost({ ...base, price_unit_quantity: 1000, total_price: 0 }),
      ).toEqual({ unit_cost: 20000, rescaled: false });
      expect(
        resolveLineUnitCost({ ...base, price_unit_quantity: 1000, cost_price: null }),
      ).toEqual({ unit_cost: 0, rescaled: false });
    });

    it('peso legado (stock_units_consumed) usa las unidades de stock para comparar', () => {
      // 1 pesada de 300 g: quantity 1, 300 g consumidos, mismo costo por kg.
      const r = resolveLineUnitCost({
        quantity: 1,
        stock_units_consumed: 300,
        cost_price: 20000,
        total_price: 7500,
        price_unit_quantity: 1000,
      });
      expect(r).toEqual({ unit_cost: 20, rescaled: true });
    });
  });

  describe('buildCostCoverage — units_cost_rescaled', () => {
    it('lo incluye solo cuando el productor lo cuenta', () => {
      expect(buildCostCoverage(10, 2)).toEqual({
        units_total: 10,
        units_without_cost: 2,
        coverage_ratio: 0.8,
      });
      expect(buildCostCoverage(10, 2, 3).units_cost_rescaled).toBe(3);
    });
  });
});

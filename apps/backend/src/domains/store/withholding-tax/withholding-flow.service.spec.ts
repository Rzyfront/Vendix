import {
  WithholdingFlowService,
  SufferedOperationItem,
} from './withholding-flow.service';
import { WithholdingCalculatorService } from './withholding-calculator.service';
import { WithholdingResolverService } from './withholding-resolver.service';

/**
 * Unit tests for `resolveSufferedByOperation` — Step 1 del plan
 * `docs/plans/PLAN-pago-multimetodo-pendientes.md`.
 *
 * Sólo se ejercita la lógica de AGRUPACIÓN (bien vs servicio, filtrado de
 * bases ≤ 0, fusión del resultado). La resolución legal en sí (gates, UVT,
 * tie-break) ya está cubierta por `withholding-resolver.service.spec.ts`; acá
 * `resolveSuffered` se mockea con `jest.spyOn` sobre la instancia real, así
 * que ningún caso toca Prisma/DB.
 */
describe('WithholdingFlowService.resolveSufferedByOperation', () => {
  // Los cuatro colaboradores no se usan en estos tests: `resolveSuffered` se
  // interceptа directo con `jest.spyOn`, así que nunca llega a leer
  // `this.prisma`/`this.resolver`/etc.
  const service = new WithholdingFlowService(
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
  );

  const emptyResolution = {
    lines: [],
    uvt_value_used: 0,
    counterparty_type: null,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('venta mixta (bien + servicio) ⇒ dos llamadas a resolveSuffered, una por grupo', async () => {
    const resolveSuffered = jest
      .spyOn(service, 'resolveSuffered')
      .mockImplementation(async (params) => {
        if (params.appliesTo === 'purchase') {
          return {
            lines: [
              {
                withholding_type: 'retefuente',
                concept_code: 'RTE_COMPRAS',
                rate: 0.025,
                base: params.base,
                amount: 37_500,
                role: 'suffered',
                account_role: 'withholding.suffered.retefuente_receivable',
              } as any,
            ],
            uvt_value_used: 49_799,
            counterparty_type: 'any',
          };
        }
        return {
          lines: [
            {
              withholding_type: 'retefuente',
              concept_code: 'RTE_SERV_GEN',
              rate: 0.04,
              base: params.base,
              amount: 12_000,
              role: 'suffered',
              account_role: 'withholding.suffered.retefuente_receivable',
            } as any,
          ],
          uvt_value_used: 49_799,
          counterparty_type: 'any',
        };
      });

    const items: SufferedOperationItem[] = [
      { product_type: 'physical', base: 1_500_000, ivaAmount: 285_000 },
      { product_type: 'service', base: 300_000, ivaAmount: 57_000 },
    ];

    const result = await service.resolveSufferedByOperation({
      organization_id: 1,
      store_id: 2,
      customer_id: 50,
      items,
    });

    expect(resolveSuffered).toHaveBeenCalledTimes(2);
    expect(resolveSuffered).toHaveBeenCalledWith(
      expect.objectContaining({
        appliesTo: 'purchase',
        base: 1_500_000,
        ivaAmount: 285_000,
        organization_id: 1,
        store_id: 2,
        customer_id: 50,
      }),
    );
    expect(resolveSuffered).toHaveBeenCalledWith(
      expect.objectContaining({
        appliesTo: 'service',
        base: 300_000,
        ivaAmount: 57_000,
      }),
    );

    expect(result.lines).toHaveLength(2);
    expect(result.lines.map((l) => l.concept_code).sort()).toEqual([
      'RTE_COMPRAS',
      'RTE_SERV_GEN',
    ]);
    expect(result.uvt_value_used).toBe(49_799);
    expect(result.counterparty_type).toBe('any');
  });

  it('`prepared` y líneas sin tipo determinable caen todas en el bucket `purchase`', async () => {
    const resolveSuffered = jest
      .spyOn(service, 'resolveSuffered')
      .mockResolvedValue(emptyResolution);

    const items: SufferedOperationItem[] = [
      { product_type: 'prepared', base: 100_000 },
      { product_type: null, base: 50_000 }, // sin producto (línea manual)
      { product_type: 'custom', base: 25_000 }, // tipo no reconocido
    ];

    await service.resolveSufferedByOperation({
      organization_id: 1,
      customer_id: 50,
      items,
    });

    expect(resolveSuffered).toHaveBeenCalledTimes(1);
    expect(resolveSuffered).toHaveBeenCalledWith(
      expect.objectContaining({
        appliesTo: 'purchase',
        base: 175_000, // 100_000 + 50_000 + 25_000
        ivaAmount: 0,
      }),
    );
  });

  it('grupo vacío o con base ≤ 0 nunca llama a resolveSuffered', async () => {
    const resolveSuffered = jest
      .spyOn(service, 'resolveSuffered')
      .mockResolvedValue(emptyResolution);

    const result = await service.resolveSufferedByOperation({
      organization_id: 1,
      customer_id: 50,
      items: [
        { product_type: 'physical', base: 0 },
        { product_type: 'service', base: -100 },
      ],
    });

    expect(resolveSuffered).not.toHaveBeenCalled();
    expect(result).toEqual(emptyResolution);
  });

  it('items: [] ⇒ lines: [] sin llamar a resolveSuffered', async () => {
    const resolveSuffered = jest
      .spyOn(service, 'resolveSuffered')
      .mockResolvedValue(emptyResolution);

    const result = await service.resolveSufferedByOperation({
      organization_id: 1,
      customer_id: 50,
      items: [],
    });

    expect(resolveSuffered).not.toHaveBeenCalled();
    expect(result).toEqual(emptyResolution);
  });

  it('un solo grupo con líneas vacías conserva uvt_value_used/counterparty_type de esa resolución', async () => {
    jest.spyOn(service, 'resolveSuffered').mockResolvedValue({
      lines: [],
      uvt_value_used: 49_799,
      counterparty_type: 'gran_contribuyente',
    });

    const result = await service.resolveSufferedByOperation({
      organization_id: 1,
      customer_id: 50,
      items: [{ product_type: 'physical', base: 1_000_000 }],
    });

    expect(result.lines).toEqual([]);
    expect(result.uvt_value_used).toBe(49_799);
    expect(result.counterparty_type).toBe('gran_contribuyente');
  });
});

describe('WithholdingFlowService — año de los cobros sin `year` (QUI-1207)', () => {
  const line = {
    withholding_type: 'retefuente',
    concept_id: 4,
    concept_code: 'RTE_COMPRAS',
    rate: 0.025,
    base: 2_000_000,
    amount: 50_000,
    role: 'suffered',
  } as any;

  const setup = (timezone: string | null) => {
    const tx: any = {
      users: {
        findFirst: jest.fn().mockResolvedValue({
          is_withholding_agent: true,
          tax_regime: 'COMUN',
          person_type: 'JURIDICA',
        }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone } }),
      },
      organization_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      withholding_calculations: { createMany: jest.fn() },
    };
    const resolver = { resolve: jest.fn().mockResolvedValue([line]) };
    const calculator = { getUvtValue: jest.fn().mockResolvedValue(52_374) };
    // Sin Prisma propio: todo debe leerse con el `tx` del cobro.
    const service = new WithholdingFlowService(
      undefined as any,
      { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      resolver as any,
      calculator as any,
    );
    return { tx, resolver, calculator, service };
  };

  const charge = async (ctx: ReturnType<typeof setup>, year?: number) => {
    const resolution = await ctx.service.resolveSufferedByOperation({
      organization_id: 1,
      store_id: 2,
      customer_id: 50,
      items: [{ product_type: 'physical', base: 2_000_000 }],
      year,
      client: ctx.tx,
    });
    await ctx.service.persistWithholdingLines({
      organization_id: 1,
      store_id: 2,
      customer_id: 50,
      role: 'suffered',
      uvt_value_used: resolution.uvt_value_used,
      lines: resolution.lines,
      year,
      client: ctx.tx,
    });
    return {
      resolved: ctx.resolver.resolve.mock.calls[0][0].year,
      uvt: ctx.calculator.getUvtValue.mock.calls[0][1],
      persisted:
        ctx.tx.withholding_calculations.createMany.mock.calls[0][0].data[0].year,
    };
  };

  afterEach(() => jest.useRealTimers());

  it.each([
    ['31-dic 8 p. m. en Colombia', '2027-01-01T01:00:00Z', 'America/Bogota', 2026],
    ['1-ene 12:30 a. m. en Colombia', '2027-01-01T05:30:00Z', 'America/Bogota', 2027],
    ['tienda sin zona horaria', '2027-01-01T01:00:00Z', null, 2026],
    ['tienda en Madrid', '2026-12-31T23:30:00Z', 'Europe/Madrid', 2027],
  ])('%s: calcula y guarda con el año de la tienda', async (_name, now, tz, year) => {
    jest.useFakeTimers().setSystemTime(new Date(now));
    await expect(charge(setup(tz))).resolves.toEqual({
      resolved: year,
      uvt: year,
      persisted: year,
    });
  });

  it('respeta el año que pasa el llamador', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T12:00:00Z'));
    await expect(charge(setup('America/Bogota'), 2025)).resolves.toEqual({
      resolved: 2025,
      uvt: 2025,
      persisted: 2025,
    });
  });
});

/**
 * QUI-1208 — la compra separa bienes de servicios antes de elegir el concepto.
 * Corre el motor real; solo se simulan las lecturas.
 */
describe('WithholdingFlowService.resolvePracticed por operación (QUI-1208)', () => {
  const concept = (id: number, code: string, applies_to: string, rate: number, over = {}) => ({
    id,
    code,
    applies_to,
    rate,
    min_uvt_threshold: 10,
    withholding_type: 'retefuente',
    supplier_type_filter: 'any',
    account_code: null,
    ...over,
  });
  const COMPRAS = concept(1, 'COMPRAS', 'purchase', 0.025);
  const ARRIENDO = concept(2, 'ARRIENDO_INMUEBLES', 'rent', 0.035);
  const HONORARIOS_PN = concept(3, 'HONORARIOS_PN', 'fees', 0.1, {
    min_uvt_threshold: 0,
    supplier_type_filter: 'persona_natural',
  });
  const SERVICIOS = concept(4, 'SERVICIOS', 'service', 0.04, { min_uvt_threshold: 2 });
  const OTROS = concept(6, 'OTROS_INGRESOS', 'other', 0.025);
  const RETEIVA = concept(5, 'RETEIVA', 'service', 0.15, { withholding_type: 'reteiva' });

  const resolve = async (
    concepts: object[],
    params: {
      base: number;
      ivaAmount?: number;
      items: SufferedOperationItem[];
      with_review?: boolean;
    },
    supplier: object = {},
    is_withholding_agent = true,
  ) => {
    const prisma = {
      suppliers: {
        findFirst: jest.fn().mockResolvedValue({
          tax_regime: 'COMUN',
          person_type: 'NATURAL',
          is_self_withholder: false,
          ...supplier,
        }),
      },
      withholding_concepts: { findMany: jest.fn().mockResolvedValue(concepts) },
    };
    const calculator = { getUvtValue: jest.fn().mockResolvedValue(52_374) };
    const flow = new WithholdingFlowService(
      prisma as any,
      undefined as any,
      new WithholdingResolverService(prisma as any, calculator as any),
      calculator as any,
    );
    jest
      .spyOn(flow as any, 'getTenantFiscalProfile')
      .mockResolvedValue({ is_withholding_agent });
    return flow.resolvePracticed({
      organization_id: 1,
      supplier_id: 4,
      on_date: '2026-12-23',
      ...params,
    });
  };
  const practiced = async (...args: Parameters<typeof resolve>) => {
    const { lines } = await resolve(...args);
    return lines.map((l) => [l.concept_code, l.base, l.amount]);
  };
  const goods = (base: number) => ({ product_type: 'physical', base });
  const service = (base: number) => ({ product_type: 'service', base });

  it('mercancía con Compras, Arriendo y Honorarios PN aceptados retiene Compras', async () => {
    await expect(
      practiced([COMPRAS, ARRIENDO, HONORARIOS_PN], {
        base: 2_000_000,
        items: [goods(2_000_000)],
      }),
    ).resolves.toEqual([['COMPRAS', 2_000_000, 50_000]]);
  });

  it('mercancía bajo la base mínima, o sin concepto de compras, no toma otra tarifa', async () => {
    await expect(
      practiced([COMPRAS, HONORARIOS_PN], { base: 100_000, items: [goods(100_000)] }),
    ).resolves.toEqual([]);
    await expect(
      practiced([ARRIENDO], { base: 2_000_000, items: [goods(2_000_000)] }),
    ).resolves.toEqual([]);
  });

  it.each([
    ['solo Arriendo', 5_000_000, [ARRIENDO], ['ARRIENDO_INMUEBLES', 175_000]],
    ['Arriendo y Servicios', 5_000_000, [ARRIENDO, SERVICIOS], ['SERVICIOS', 200_000]],
    ['solo Honorarios PN', 2_000_000, [HONORARIOS_PN], ['HONORARIOS_PN', 200_000]],
    ['Honorarios PN y Servicios', 2_000_000, [HONORARIOS_PN, SERVICIOS], ['SERVICIOS', 80_000]],
    ['Compras y Arriendo', 5_000_000, [COMPRAS, ARRIENDO], ['ARRIENDO_INMUEBLES', 175_000]],
    ['Honorarios PN y Otros', 2_000_000, [OTROS, HONORARIOS_PN], ['HONORARIOS_PN', 200_000]],
    ['solo Otros', 2_000_000, [OTROS, COMPRAS], ['OTROS_INGRESOS', 50_000]],
    [
      'Honorarios PN y Servicios de otro tipo de proveedor',
      2_000_000,
      [HONORARIOS_PN, { ...SERVICIOS, supplier_type_filter: 'gran_contribuyente' }],
      ['HONORARIOS_PN', 200_000],
    ],
  ])('servicio con %s activo', async (_case, base, concepts, [code, amount]) => {
    await expect(
      practiced(concepts, { base, items: [service(base)] }),
    ).resolves.toEqual([[code, base, amount]]);
  });

  describe('QUI-1417: el concepto de salarios no les retiene a los proveedores', () => {
    const labor = (code: string, name: string) =>
      concept(9, code, 'other', 0.01, { name, min_uvt_threshold: 0 });
    const MANUAL = labor('365', 'Salarios y pagos laborales');
    const SEEDED = labor('RTE_SALARIOS', 'Otro nombre');
    const handwritten = { product_type: null, base: 1_000_000 };

    it.each([
      ['servicio', service(1_000_000)],
      ['línea escrita a mano', handwritten],
      ['mercancía', goods(1_000_000)],
    ])('%s: con solo ese concepto no retiene', async (_case, item) => {
      for (const salaries of [MANUAL, SEEDED]) {
        await expect(
          practiced([salaries], { base: 1_000_000, items: [item] }),
        ).resolves.toEqual([]);
      }
    });

    it('con otro concepto en «Otros», rige el otro', async () => {
      for (const item of [service(1_000_000), handwritten]) {
        await expect(
          practiced([MANUAL, OTROS], { base: 1_000_000, items: [item] }),
        ).resolves.toEqual([['OTROS_INGRESOS', 1_000_000, 25_000]]);
      }
    });

    it('no cuenta para avisar que falta el concepto de Compras', async () => {
      const result = await resolve([MANUAL], {
        base: 1_000_000,
        items: [goods(1_000_000)],
        with_review: true,
      });
      expect(result.missing_purchase_concept).toBe(false);
    });
  });

  describe('aviso de honorarios y arriendos que no se aplicaron', () => {
    const named = [SERVICIOS, HONORARIOS_PN, ARRIENDO].map((c) => ({ ...c, name: c.code }));
    const [servicios, honorarios, arriendo] = named;
    const review = async (concepts: object[], items = [service(2_000_000)], ...rest: [object?, boolean?]) =>
      (
        await resolve(
          concepts,
          { base: items.reduce((sum, i) => sum + i.base, 0), items, with_review: true },
          ...rest,
        )
      ).review_concepts;

    it('con Servicios activo nombra los demás, también bajo la base mínima', async () => {
      await expect(review(named)).resolves.toEqual(['HONORARIOS_PN', 'ARRIENDO_INMUEBLES']);
      await expect(review(named, [service(50_000)])).resolves.toEqual([
        'HONORARIOS_PN',
        'ARRIENDO_INMUEBLES',
      ]);
      await expect(review(named, [goods(1_000_000), service(1_000_000)])).resolves.toHaveLength(2);
    });

    it('sin Servicios nombra solo el que no se aplicó', async () => {
      await expect(review([honorarios, arriendo])).resolves.toEqual(['ARRIENDO_INMUEBLES']);
    });

    it('no avisa sin duda posible: mercancía, un solo concepto u otro tipo de proveedor', async () => {
      await expect(review(named, [goods(2_000_000)])).resolves.toEqual([]);
      await expect(review([servicios])).resolves.toEqual([]);
      await expect(
        review([servicios, { ...honorarios, supplier_type_filter: 'gran_contribuyente' }]),
      ).resolves.toEqual([]);
    });

    it('no avisa cuando la retefuente no aplica', async () => {
      const items = [service(2_000_000)];
      await expect(review(named, items, {}, false)).resolves.toEqual([]);
      await expect(review(named, items, { is_self_withholder: true })).resolves.toEqual([]);
      await expect(review(named, items, { tax_regime: 'SIMPLE' })).resolves.toEqual([]);
    });

    it('sin pedirlo, el cálculo del documento no lo consulta', async () => {
      const result = await resolve(named, { base: 2_000_000, items: [service(2_000_000)] });
      expect(result).not.toHaveProperty('review_concepts');
    });
  });

  describe('aviso de mercancía sin concepto de «Compras»', () => {
    const missing = async (concepts: object[], items = [goods(2_000_000)], ...rest: [object?, boolean?]) => {
      const result = await resolve(
        concepts,
        { base: items.reduce((sum, i) => sum + i.base, 0), items, with_review: true },
        ...rest,
      );
      expect(result.lines.filter((l) => l.base === 2_000_000 && l.concept_code === 'OTROS_INGRESOS')).toEqual([]);
      return result.missing_purchase_concept;
    };

    it('avisa si hay otros conceptos y ninguno de Compras para el proveedor', async () => {
      await expect(missing([OTROS])).resolves.toBe(true);
      await expect(missing([SERVICIOS], [goods(1_000_000), service(1_000_000)])).resolves.toBe(true);
      await expect(
        missing([OTROS, { ...COMPRAS, supplier_type_filter: 'gran_contribuyente' }]),
      ).resolves.toBe(true);
    });

    it('no avisa con Compras, sin conceptos, sin mercancía o si la retefuente no aplica', async () => {
      await expect(missing([OTROS, COMPRAS])).resolves.toBe(false);
      await expect(missing([])).resolves.toBe(false);
      await expect(missing([SERVICIOS], [service(1_000_000)])).resolves.toBe(false);
      await expect(missing([OTROS], undefined, {}, false)).resolves.toBe(false);
      await expect(missing([OTROS], undefined, { is_self_withholder: true })).resolves.toBe(false);
      await expect(missing([OTROS], undefined, { tax_regime: 'SIMPLE' })).resolves.toBe(false);
    });
  });

  it('servicio bajo la base mínima de Servicios no toma Honorarios; con solo Compras no retiene', async () => {
    await expect(
      practiced([SERVICIOS, HONORARIOS_PN], { base: 50_000, items: [service(50_000)] }),
    ).resolves.toEqual([]);
    await expect(
      practiced([COMPRAS], { base: 2_000_000, items: [service(2_000_000)] }),
    ).resolves.toEqual([]);
  });

  it('compra mixta sin Compras: el servicio usa Arriendo y la mercancía no retiene', async () => {
    await expect(
      practiced([ARRIENDO], {
        base: 3_000_000,
        items: [goods(2_000_000), service(1_000_000)],
      }),
    ).resolves.toEqual([['ARRIENDO_INMUEBLES', 1_000_000, 35_000]]);
  });

  it('renglón a mano junto a un servicio usa el concepto que haya', async () => {
    await expect(
      practiced([ARRIENDO], {
        base: 3_000_000,
        items: [{ product_type: null, base: 2_000_000 }, service(1_000_000)],
      }),
    ).resolves.toEqual([['ARRIENDO_INMUEBLES', 3_000_000, 105_000]]);
  });

  it('un concepto que cubre bienes y servicios se redondea una sola vez', async () => {
    await expect(
      practiced([RETEIVA], {
        base: 2_000_000,
        ivaAmount: 380_000.2,
        items: [
          { ...goods(1_000_000), ivaAmount: 190_000.1 },
          { ...service(1_000_000), ivaAmount: 190_000.1 },
        ],
      }),
    ).resolves.toEqual([['RETEIVA', 380_000.2, 57_000.03]]);
  });

  it('una compra mixta retiene cada parte con lo suyo y suma la base con su descuento', async () => {
    await expect(
      practiced([COMPRAS, SERVICIOS, ARRIENDO], {
        base: 2_700_000,
        items: [goods(2_000_000), service(1_000_000)],
      }),
    ).resolves.toEqual([
      ['COMPRAS', 1_800_000, 45_000],
      ['SERVICIOS', 900_000, 36_000],
    ]);
  });

  it('un único reteIVA cubre bienes y servicios en una sola línea', async () => {
    await expect(
      practiced([RETEIVA], {
        base: 3_000_000,
        ivaAmount: 570_000,
        items: [
          { ...goods(2_000_000), ivaAmount: 380_000 },
          { ...service(1_000_000), ivaAmount: 190_000 },
        ],
      }),
    ).resolves.toEqual([['RETEIVA', 570_000, 85_500]]);
  });

  describe('base mínima de una compra mixta', () => {
    const RETEICA = concept(7, 'RETEICA', 'other', 0.01, { withholding_type: 'reteica' });
    const RETEIVA_COMPRAS = { ...RETEIVA, id: 8, code: 'RETEIVA_COMPRAS', applies_to: 'purchase' };
    const mixed = (goods_base: number, service_base: number) => ({
      base: goods_base + service_base,
      ivaAmount: (goods_base + service_base) * 0.19,
      items: [
        { ...goods(goods_base), ivaAmount: goods_base * 0.19 },
        { ...service(service_base), ivaAmount: service_base * 0.19 },
      ],
    });

    it.each([
      ['una parte por debajo', 1_000_000, 200_000, 34_200, 12_000],
      ['las dos partes por debajo', 400_000, 400_000, 22_800, 8_000],
    ])('un único reteIVA y reteICA se compara con la compra completa: %s', async (_case, g, s, iva, ica) => {
      await expect(practiced([RETEIVA, RETEICA], mixed(g, s))).resolves.toEqual([
        ['RETEIVA', (g + s) * 0.19, iva],
        ['RETEICA', g + s, ica],
      ]);
    });

    it('si la compra completa no llega a la base mínima, no retiene', async () => {
      await expect(practiced([RETEIVA, RETEICA], mixed(300_000, 200_000))).resolves.toEqual([]);
    });

    it('con un concepto para cada parte, cada una se compara sola', async () => {
      await expect(
        practiced([RETEIVA, RETEIVA_COMPRAS, COMPRAS, ARRIENDO], mixed(1_000_000, 200_000)),
      ).resolves.toEqual([
        ['RETEIVA_COMPRAS', 190_000, 28_500],
        ['COMPRAS', 1_000_000, 25_000],
      ]);
    });

    it('un renglón a mano y un servicio con el mismo concepto suman su base', async () => {
      await expect(
        practiced([ARRIENDO], {
          base: 800_000,
          items: [{ product_type: null, base: 400_000 }, service(400_000)],
        }),
      ).resolves.toEqual([['ARRIENDO_INMUEBLES', 800_000, 28_000]]);
    });
  });

  it('sin saber qué se compró: Compras si existe; si no, el concepto que haya', async () => {
    const items = [{ product_type: null, base: 2_000_000 }];
    await expect(
      practiced([COMPRAS, ARRIENDO, HONORARIOS_PN], { base: 2_000_000, items }),
    ).resolves.toEqual([['COMPRAS', 2_000_000, 50_000]]);
    await expect(
      practiced([HONORARIOS_PN], { base: 2_000_000, items }),
    ).resolves.toEqual([['HONORARIOS_PN', 2_000_000, 200_000]]);
  });
});

/** QUI-1396 — bienes y servicios de un mismo documento comparten las lecturas. */
describe('WithholdingFlowService — una sola lectura por documento (QUI-1396)', () => {
  const CONCEPTS = [
    { id: 1, code: 'RF1', applies_to: 'purchase', rate: 0.025, withholding_type: 'retefuente' },
    { id: 2, code: 'RF2', applies_to: 'service', rate: 0.04, withholding_type: 'retefuente' },
    { id: 3, code: 'RI1', applies_to: 'purchase', rate: 0.15, withholding_type: 'reteiva' },
  ].map((c) => ({
    ...c,
    min_uvt_threshold: 0,
    supplier_type_filter: 'any',
    account_code: null,
  }));

  const setup = () => {
    let in_flight = 0;
    let max_in_flight = 0;
    const read = (value: unknown) =>
      jest.fn(async () => {
        max_in_flight = Math.max(max_in_flight, ++in_flight);
        await new Promise((resolve) => setImmediate(resolve));
        in_flight -= 1;
        return value;
      });
    const db = {
      users: {
        findFirst: read({ is_withholding_agent: true, tax_regime: 'COMUN', person_type: 'JURIDICA' }),
      },
      store_settings: { findFirst: read({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
      organization_settings: { findFirst: read(null) },
      withholding_concepts: { findMany: read(CONCEPTS) },
      uvt_values: {
        findMany: read([{ accounting_entity_id: null, year: 2026, value_cop: 52_374 }]),
      },
    };
    const build = (prisma: unknown) => {
      const calculator = new WithholdingCalculatorService(prisma as any);
      return new WithholdingFlowService(
        prisma as any,
        { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
        new WithholdingResolverService(prisma as any, calculator),
        calculator,
      );
    };
    return { db, build, concurrency: () => max_in_flight };
  };

  const SALE = {
    organization_id: 1,
    store_id: 2,
    customer_id: 50,
    year: 2026,
    items: [
      { product_type: 'physical', base: 1_000_000.37, ivaAmount: 190_000.07 },
      { product_type: 'service', base: 500_000, ivaAmount: 95_000 },
    ],
  };
  const EXPECTED = [
    ['RF1', 1_000_000.37, 25_000.01],
    ['RI1', 190_000.07, 28_500.01],
    ['RF2', 500_000, 20_000],
  ];
  const summary = (lines: any[]) => lines.map((l) => [l.concept_code, l.base, l.amount]);

  it('venta mixta: cada dato se lee una vez y los valores no cambian', async () => {
    const { db, build, concurrency } = setup();
    const result = await build(db).resolveSufferedByOperation(SALE);

    expect(summary(result.lines)).toEqual(EXPECTED);
    expect(result.uvt_value_used).toBe(52_374);
    expect(db.users.findFirst).toHaveBeenCalledTimes(1);
    expect(db.withholding_concepts.findMany).toHaveBeenCalledTimes(1);
    expect(db.uvt_values.findMany).toHaveBeenCalledTimes(1);
    expect(concurrency()).toBeGreaterThan(1);
  });

  it('dentro de una transacción da lo mismo, con una consulta a la vez', async () => {
    const { db, build, concurrency } = setup();
    const result = await build(undefined).resolveSufferedByOperation({
      ...SALE,
      client: db as any,
    });

    expect(summary(result.lines)).toEqual(EXPECTED);
    expect(concurrency()).toBe(1);
  });

  it('dos documentos seguidos vuelven a leer: nada queda en memoria', async () => {
    const { db, build } = setup();
    const service = build(db);
    await service.resolveSufferedByOperation(SALE);
    await service.resolveSufferedByOperation(SALE);
    expect(db.withholding_concepts.findMany).toHaveBeenCalledTimes(2);
  });
});

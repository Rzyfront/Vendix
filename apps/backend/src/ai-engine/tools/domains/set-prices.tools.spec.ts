import { APPROVED_STATE_ARG } from '../interfaces/tool.interface';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { normalizeToolResult } from '../tool-result.normalizer';
import { createSetPricesTools } from './set-prices.tools';

/**
 * Como dueño de una tienda, quiero subir el precio de muchos productos con una
 * sola aprobación, viendo el precio de hoy y el nuevo, y con los dudosos aparte.
 */
describe('set_prices', () => {
  const ctx = { store_id: 1, organization_id: 1, user_id: 9 } as any;
  let catalog: any[];
  let categories: Record<number, number[]>;
  let reserved: number[];
  let service: any;
  let tool: any;

  const product = (id: number, over: Record<string, any> = {}) => ({
    id,
    name: `Producto ${id}`,
    sku: null,
    state: 'active',
    base_price: 1000,
    sale_price: null,
    is_on_sale: false,
    cost_price: 100,
    price_unit_quantity: 1,
    product_tax_assignments: [],
    product_variants: [],
    ...over,
  });

  /** Igual que el servicio: si ya no tiene lo que se leyó, no escribe. */
  const guard = (row: any, expected: any = {}) => {
    for (const [field, value] of Object.entries(expected)) {
      if (row[field] !== value) {
        throw new ConflictException('El precio de este producto cambió');
      }
    }
  };
  const taxed = (rate: number, is_inclusive: boolean) => ({
    is_inclusive,
    tax_categories: { tax_rates: [{ rate }] },
  });

  beforeEach(() => {
    catalog = [];
    categories = {};
    reserved = [];
    service = {
      findProductsForPriceChangeForAgent: jest.fn(async (p: any) => {
        const ids = p.category_id ? (categories[p.category_id] ?? []) : p.ids;
        const all = catalog.filter((row) => ids.includes(row.id));
        return {
          products: structuredClone(all.slice(0, p.take)),
          total: all.length,
          reserved_variant_ids: reserved,
        };
      }),
      update: jest.fn(async (id: number, dto: any, options: any) => {
        const row = catalog.find((entry) => entry.id === id);
        guard(row, options.expected_values);
        Object.assign(row, JSON.parse(JSON.stringify(dto)));
      }),
      updateVariant: jest.fn(async (id: number, dto: any, options: any) => {
        const owner = catalog.find((row) =>
          row.product_variants.some((entry: any) => entry.id === id),
        );
        const variant = owner.product_variants.find((row: any) => row.id === id);
        guard(owner, options.expected_product_values);
        guard(variant, options.expected_values);
        Object.assign(variant, JSON.parse(JSON.stringify(dto)));
      }),
    };
    [tool] = createSetPricesTools({ productsService: service });
  });

  /** Propone y aprueba, con el estado firmado igual que lo hace el registro. */
  async function propose(args: any) {
    const preview = await tool.preview(args, ctx);
    return {
      preview,
      signed: { ...args, [APPROVED_STATE_ARG]: preview.approvedState },
    };
  }
  const run = async (args: any, context = ctx) =>
    JSON.parse(await tool.handler(args, context));

  it('un rechazo se cuenta como «no aplicado»; una caída, como incierta', async () => {
    catalog = [product(1)];
    const args = { items: [{ product_id: 1 }], percent_change: 10 };
    const { signed } = await propose(args);
    const effect = async () =>
      normalizeToolResult(await tool.handler(signed, ctx), { write: true })
        .effect_status;

    service.update.mockRejectedValueOnce(new BadRequestException('No se puede'));
    expect(await effect()).toBe('not_applied');
    service.update.mockRejectedValueOnce(new Error('connection lost'));
    expect(await effect()).toBe('unknown');
    catalog[0].base_price = 2000;
    expect(await effect()).toBe('not_applied');
  });

  it('sube 8 % los 40 productos de una categoría, redondeado a cientos', async () => {
    catalog = Array.from({ length: 40 }, (_, i) =>
      product(i + 1, { base_price: 1000 + i * 37 }),
    );
    categories[7] = catalog.map((row) => row.id);
    const before = new Map(catalog.map((row) => [row.id, row.base_price]));

    const { preview, signed } = await propose({
      category_id: 7,
      percent_change: 8,
      round_to: 100,
    });
    expect(preview.changes).toHaveLength(40);
    expect(preview.message).toContain('Sube 8 %, redondeado a $100');
    expect(service.findProductsForPriceChangeForAgent).toHaveBeenCalledTimes(1);

    const answer = await run(signed);
    expect(answer.summary).toBe('40 de 40 precios quedaron cambiados.');
    expect(answer.verificado).toBe(true);
    for (const row of catalog) {
      const old = before.get(row.id)!;
      expect(row.base_price).toBe(Math.round((old * 1.08) / 100) * 100);
    }
  });

  it.each([
    ['subir', 8, 120, 'lo bajaría en vez de subirlo'],
    ['bajar', -8, 180, 'lo subiría en vez de bajarlo'],
  ])('aparta el precio que el redondeo movería al revés al %s', async (_n, percent_change, base_price, text) => {
    catalog = [product(1, { base_price }), product(2)];
    const { preview, signed } = await propose({
      percent_change,
      round_to: 100,
      items: [{ product_id: 1 }, { product_id: 2 }],
    });
    expect(preview.changes).toHaveLength(1);
    expect(preview.message).toContain(`Producto 1: el redondeo a $100 ${text}`);
    await run(signed);
    expect(catalog[0].base_price).toBe(base_price);
  });

  it('sin ningún impuesto, la tarjeta no habla de impuestos', async () => {
    catalog = [product(1)];
    const { preview } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }],
    });
    expect(preview.message).not.toContain('impuesto');
  });

  it('aparta los dudosos con su razón y deja aprobar el resto', async () => {
    catalog = [
      product(1),
      product(2, { state: 'archived', name: 'Viejo' }),
      product(3, {
        name: 'Camisa',
        product_variants: [{ id: 31, name: 'M', price_override: 900 }],
      }),
      product(4, { base_price: 0, name: 'Sin precio' }),
      product(5, { is_on_sale: true, sale_price: 1200, name: 'Oferta' }),
      product(6),
    ];
    const args = {
      percent_change: 10,
      items: [1, 2, 3, 4, 5, 6, 6, 99].map((product_id) => ({ product_id })),
    };
    const { preview, signed } = await propose(args);
    expect(preview.status).toBe('warning');
    expect(preview.changes.map((c: any) => c.label)).toEqual(['Producto 1']);
    for (const text of [
      'No se incluyen (6)',
      'Viejo: está archivado',
      'Camisa: tiene variantes con precio propio',
      'Sin precio: no tiene precio',
      'Oferta: está en oferta a $1.200',
      'Producto 6: viene repetido',
      'Producto 99: no se encontró en esta tienda',
    ]) {
      expect(preview.message).toContain(text);
    }
    await run(signed);
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it('pone de primeros los que quedan bajo el costo, con la escala del precio', async () => {
    catalog = [
      product(1, { base_price: 5000 }),
      // $5.000 el metro, existencias en mm y costo de $6 por mm.
      product(2, { base_price: 5000, price_unit_quantity: 1000, cost_price: 6 }),
      product(3, { base_price: 5000, price_unit_quantity: 1000, cost_price: 4 }),
    ];
    const { preview } = await propose({
      amount_change: -500,
      items: [{ product_id: 1 }, { product_id: 2 }, { product_id: 3 }],
    });
    expect(preview.changes[0].label).toBe('Producto 2');
    expect(preview.changes[0].to).toContain('por debajo del costo ($6.000)');
    expect(preview.message).toContain('⚠ 1 producto quedaría por debajo');
  });

  it('acepta precios exactos y muestra el precio con impuestos', async () => {
    catalog = [
      product(1, {
        product_tax_assignments: [
          { tax_categories: { tax_rates: [{ rate: 0.19 }] } },
        ],
      }),
    ];
    const { preview, signed } = await propose({
      items: [{ product_id: 1, new_price: 2000 }],
    });
    expect(preview.changes[0]).toMatchObject({ from: '$1.000' });
    expect(preview.changes[0].to).toBe('$2.000 ($2.380 con impuestos)');
    await run(signed);
    expect(catalog[0].base_price).toBe(2000);
  });

  it.each([
    ['incluido', [taxed(0.08, true)], '$22.000 (impuestos incluidos)', 'con el impuesto incluido'],
    ['agregado', [taxed(0.08, false)], '$22.000 ($23.760 con impuestos)', 'sin impuestos'],
    [
      'mezcla',
      [taxed(0.08, true), taxed(0.1, false)],
      '$22.000 ($24.037,02 con impuestos; una parte ya va incluida)',
      'con el impuesto incluido',
    ],
  ])('impuesto %s: la tarjeta dice lo que se cobrará', async (_n, taxes, shown, said) => {
    catalog = [
      product(1, { base_price: 20000, product_tax_assignments: taxes }),
    ];
    const { preview } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }],
    });
    expect(preview.changes[0].to).toBe(shown);
    expect(preview.message).toContain(said);
  });

  it('con impuesto incluido compara el costo contra lo que le queda a la tienda', async () => {
    catalog = [
      product(1, { cost_price: 20000, product_tax_assignments: [taxed(0.08, true)] }),
    ];
    const { preview } = await propose({
      items: [{ product_id: 1, new_price: 21000 }],
    });
    expect(preview.changes[0].to).toContain('por debajo del costo ($20.000)');
  });

  it('no pisa el precio que otra persona cambió mientras se guardaban los demás', async () => {
    catalog = [product(1), product(2)];
    const { signed } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }, { product_id: 2 }],
    });
    const save = service.update.getMockImplementation();
    service.update.mockImplementationOnce(async (...args: any[]) => {
      await save(...args);
      catalog[1].base_price = 5000;
    });
    const answer = await run(signed);
    expect(answer.summary).toContain('1 de 2');
    expect(catalog[1].base_price).toBe(5000);
  });

  it('avisa de las presentaciones con precio propio, que no cambian', async () => {
    catalog = [
      product(1, {
        price_tier_overrides: [{ variant_id: null, price_tier: { name: 'Caja x12' } }],
      }),
    ];
    const { preview } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }],
    });
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('que no cambian: Producto 1 (Caja x12)');
  });

  it('repetir la misma aprobación no sube dos veces', async () => {
    catalog = [product(1)];
    const { signed } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }],
    });
    await run(signed);
    const again = await run(signed);
    expect(again.error).toContain('cambió de precio después de aprobar');
    expect(catalog[0].base_price).toBe(1100);
  });

  it('aparta lo que cambió entre la tarjeta y la aprobación, y no mete nuevos', async () => {
    catalog = [product(1), product(2), product(3)];
    categories[7] = [1, 2];
    const { signed } = await propose({ category_id: 7, percent_change: 10 });
    catalog[0].base_price = 1500;
    categories[7] = [1, 2, 3];
    const answer = await run(signed);
    expect(catalog.map((row) => row.base_price)).toEqual([1500, 1100, 1000]);
    expect(answer.data.apartados).toContain(
      'la tarjeta mostraba $1.000 y ahora es $1.500',
    );
    expect(answer.data.apartados).toContain('no estaba en la tarjeta');
  });

  it.each([
    ['el impuesto', { product_tax_assignments: [taxed(0.19, false)] }],
    ['el costo', { cost_price: 5000 }],
    ['una oferta nueva', { is_on_sale: true, sale_price: 900 }],
  ])('si cambia %s después de la tarjeta, aparta solo ese producto', async (_que, change) => {
    catalog = [product(1), product(2)];
    const { signed } = await propose({
      items: [{ product_id: 1 }, { product_id: 2 }],
      percent_change: 10,
    });
    Object.assign(catalog[0], change);
    const result = await run(signed);
    expect(catalog.map((row) => row.base_price)).toEqual([1000, 1100]);
    expect(result.data.apartados).toContain('la tarjeta ya no era exacta');
  });

  it('pone oferta sobre el precio normal y no la ofrece deshacer', async () => {
    catalog = [product(1), product(2, { base_price: 0 })];
    const args = {
      apply_to: 'sale',
      percent_change: -15,
      items: [{ product_id: 1 }, { product_id: 2 }],
    };
    const { preview, signed } = await propose(args);
    expect(preview.changes[0]).toMatchObject({ from: 'Sin oferta', to: '$850' });
    expect(await tool.compensate.capture(signed, ctx)).toBeNull();
    await run(signed);
    expect(catalog[0]).toMatchObject({ sale_price: 850, is_on_sale: true });
  });

  it('separa lo rechazado de lo que se cayó sin confirmar', async () => {
    catalog = [product(1), product(2), product(3), product(4)];
    const { signed } = await propose({
      percent_change: 10,
      items: [1, 2, 3, 4].map((product_id) => ({ product_id })),
    });
    const save = service.update.getMockImplementation();
    service.update.mockImplementation(async (id: number, dto: any, options: any) => {
      if (id === 1) throw new BadRequestException('No se puede');
      if (id === 3) throw new Error('se cayó antes');
      await save(id, dto, options);
      if (id === 2) throw new Error('connection lost');
    });
    const answer = await run(signed);
    // El 2 alcanzó a guardarse: al releer se ve en $1.100 y cuenta como cambiado.
    expect(answer.summary).toBe(
      '2 de 4 precios quedaron cambiados; 1 no se cambiaron; 1 sin confirmar.',
    );
    expect(answer.data.cambiados.map((row: any[]) => row[0]).sort()).toEqual([2, 4]);
    expect(answer.data.fallaron).toBe('Producto 1: No se puede');
    expect(answer.data.sin_confirmar).toContain('Producto 3');
    expect(answer.next_step).toContain('get_product_pricing');
  });

  it('un solo precio que se cayó después de guardar queda como aplicado', async () => {
    catalog = [product(1)];
    const { signed } = await propose({ percent_change: 10, items: [{ product_id: 1 }] });
    const save = service.update.getMockImplementation();
    service.update.mockImplementation(async (...args: any[]) => {
      await save(...args);
      throw new Error('connection lost');
    });
    expect((await run(signed)).summary).toBe('1 de 1 precio quedó cambiado.');
  });

  it('si tampoco se puede releer, sigue sin confirmar', async () => {
    catalog = [product(1), product(2)];
    const { signed } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }, { product_id: 2 }],
    });
    const save = service.update.getMockImplementation();
    const read = service.findProductsForPriceChangeForAgent.getMockImplementation();
    service.update.mockImplementation(async (id: number, dto: any, options: any) => {
      await save(id, dto, options);
      if (id === 1) throw new Error('connection lost');
      service.findProductsForPriceChangeForAgent.mockRejectedValue(new Error('caída'));
    });
    const answer = await run(signed);
    service.findProductsForPriceChangeForAgent.mockImplementation(read);
    expect(answer.data.sin_confirmar).toContain('Producto 1');
    expect(answer.data.fallaron).toBeUndefined();
  });

  it('un fallo no frena a los demás y se dice cuál fue', async () => {
    catalog = [product(1), product(2)];
    const { signed } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }, { product_id: 2 }],
    });
    const save = service.update.getMockImplementation();
    service.update.mockImplementation(async (id: number, dto: any, options: any) => {
      if (id === 1) throw new BadRequestException('bloqueado');
      return save(id, dto, options);
    });
    const answer = await run(signed);
    expect(answer.summary).toContain('1 de 2');
    expect(answer.data.fallaron).toBe('Producto 1: bloqueado');
    expect(catalog[1].base_price).toBe(1100);
  });

  it('no dice «quedó» si al releer el precio es otro', async () => {
    catalog = [product(1)];
    const { signed } = await propose({
      percent_change: 10,
      items: [{ product_id: 1 }],
    });
    service.update.mockImplementation(async () => undefined);
    const answer = await run(signed);
    expect(answer.summary).toContain('0 de 1');
    expect(answer.data.no_quedaron).toEqual(['Producto 1']);
  });

  it('deshacer restaura solo lo que sigue como lo dejó el lote', async () => {
    catalog = [
      product(1),
      product(2),
      product(3, {
        product_variants: [{ id: 31, name: 'M', price_override: null }],
      }),
    ];
    const { signed } = await propose({
      percent_change: 10,
      items: [
        { product_id: 1 },
        { product_id: 2 },
        { product_id: 3, product_variant_id: 31 },
      ],
    });
    const snapshot = await tool.compensate.capture(signed, ctx);
    await run(signed);
    expect(catalog[2].product_variants[0].price_override).toBe(1100);
    catalog[1].base_price = 7777;
    const said = await tool.compensate.undo({
      args: signed,
      snapshot,
      handlerOutput: '',
      context: ctx,
    });
    expect(said).toContain('2 precios restaurados. 1 no');
    expect(catalog[0].base_price).toBe(1000);
    expect(catalog[1].base_price).toBe(7777);
    // La variante vuelve a usar el precio del producto, no una copia de él.
    expect(catalog[2].product_variants[0].price_override).toBeNull();
    await expect(
      tool.compensate.undo({ args: signed, snapshot, handlerOutput: '', context: ctx }),
    ).rejects.toThrow();
  });

  it('una variante con unidades apartadas se deja por fuera', async () => {
    catalog = [
      product(3, {
        product_variants: [
          { id: 31, name: 'M', price_override: 900 },
          { id: 32, name: 'L', price_override: 900 },
        ],
      }),
    ];
    reserved = [31];
    const { preview } = await propose({
      percent_change: 10,
      items: [31, 32].map((id) => ({ product_id: 3, product_variant_id: id })),
    });
    expect(preview.changes).toHaveLength(1);
    expect(preview.message).toContain('unidades apartadas');
  });

  describe('ofertas con variantes', () => {
    const shirt = (over: any, ...variants: any[]) =>
      product(3, {
        name: 'Camisa',
        base_price: 10000,
        product_variants: variants.map((row, i) => ({
          id: 31 + i,
          name: 'ML'[i],
          price_override: null,
          sale_price: null,
          is_on_sale: false,
          cost_price: null,
          ...row,
        })),
        ...over,
      });
    const offer = (sale_price: number) => ({ is_on_sale: true, sale_price });
    const M = { product_id: 3, product_variant_id: 31 };

    it('aparta el producto si una variante quedaría cobrando una oferta más cara', async () => {
      catalog = [shirt({}, offer(9500), {})];
      for (const new_price of [9000, 9500]) {
        const { preview } = await propose({ items: [{ product_id: 3, new_price }] });
        expect(preview.status).toBe('error');
        expect(preview.message).toContain(
          'variantes en oferta que el precio nuevo no supera (M a $9.500, id 31)',
        );
      }
    });

    it('si el precio nuevo supera esa oferta, avisa que la variante la sigue cobrando', async () => {
      catalog = [shirt({}, offer(9500), {})];
      for (const args of [
        { items: [{ product_id: 3, new_price: 12000 }] },
        { apply_to: 'sale', items: [{ product_id: 3, new_price: 9000 }] },
      ]) {
        const { preview } = await propose(args);
        expect(preview.status).toBe('warning');
        expect(preview.message).toContain(
          'siguen cobrando esa oferta: Camisa (M a $9.500)',
        );
      }
    });

    it('un porcentaje no le quita a la variante la oferta del producto', async () => {
      catalog = [shirt(offer(8000), {})];
      for (const args of [
        { percent_change: 8 },
        { percent_change: -15, apply_to: 'sale' },
      ]) {
        const { preview } = await propose({ ...args, items: [M] });
        expect(preview.status).toBe('error');
        expect(preview.message).toContain(
          'hoy cobra $8.000 por la oferta del producto y la perdería',
        );
      }
    });

    it('con precio exacto muestra lo que cobra hoy, y se aparta si la oferta cambió', async () => {
      catalog = [shirt(offer(8000), {})];
      const args = { items: [{ ...M, new_price: 10000 }] };
      const { preview, signed } = await propose(args);
      expect(preview.changes[0].from).toBe(
        '$10.000 (hoy cobra $8.000 por la oferta del producto)',
      );
      expect(preview.message).toContain('Camisa — M (de $8.000 a $10.000)');

      catalog[0].sale_price = 7000;
      expect((await run(signed)).error).toContain('la oferta del producto cambió');
      catalog[0].sale_price = 8000;
      await run(signed);
      expect(catalog[0].product_variants[0].price_override).toBe(10000);
    });

    it.each([
      ['el precio', { base_price: 20000 }],
      ['la oferta', offer(7000)],
    ])(
      'si mientras se guarda cambia %s del producto, la variante que lo hereda no se toca',
      async (_what, change) => {
        catalog = [
          shirt({}, {}, { price_override: 9000 }),
          product(4, { product_variants: [{ id: 41, name: 'U', price_override: 500 }] }),
        ];
        const { signed } = await propose({
          percent_change: 8,
          items: [
            { product_id: 4, product_variant_id: 41 },
            M,
            { product_id: 3, product_variant_id: 32 },
          ],
        });
        const save = service.updateVariant.getMockImplementation();
        service.updateVariant.mockImplementationOnce(async (...args: any[]) => {
          await save(...args);
          Object.assign(catalog[0], change);
        });
        const answer = await run(signed);
        expect(answer.summary).toContain('2 de 3');
        expect(answer.data.fallaron).toContain('Camisa — M');
        const [m, l] = catalog[0].product_variants;
        expect(m.price_override).toBeNull();
        // La que tiene precio propio no depende del producto.
        expect(l.price_override).toBe(9720);
      },
    );

    it('cambia el producto y su variante en la misma lista', async () => {
      catalog = [shirt({}, {})];
      const { signed } = await propose({
        items: [
          { product_id: 3, new_price: 12000 },
          { ...M, new_price: 15000 },
        ],
      });
      expect((await run(signed)).summary).toBe('2 de 2 precios quedaron cambiados.');
      expect(catalog[0].base_price).toBe(12000);
      expect(catalog[0].product_variants[0].price_override).toBe(15000);
    });

    it('la variante con precio propio no depende de la oferta del producto', async () => {
      catalog = [shirt(offer(8000), { price_override: 9000 })];
      const { preview } = await propose({ percent_change: 10, items: [M] });
      expect(preview.status).toBe('ok');
      expect(preview.changes[0]).toMatchObject({ from: '$9.000', to: '$9.900' });
    });

    it('el costo es el de la variante más cara que cobra ese precio', async () => {
      const cheap = async (...variants: any[]) => {
        catalog = [shirt({ cost_price: 100 }, ...variants)];
        const { preview } = await propose({
          items: [{ product_id: 3, new_price: 7000 }],
        });
        return preview.changes[0].to;
      };
      expect(await cheap({ cost_price: 9000 }, { cost_price: 5000 })).toBe(
        '$7.000 ⚠ por debajo del costo ($9.000)',
      );
      expect(await cheap({ cost_price: 5000 }, {})).toBe('$7.000');
      // La que tiene oferta propia no va a cobrar este precio.
      expect(await cheap({ cost_price: 9000, ...offer(6000) }, {})).toBe('$7.000');
    });
  });

  it.each([
    [{ percent_change: 8 }, 'items'],
    [{ items: [{ product_id: 1 }], category_id: 7, percent_change: 8 }, 'uno de los dos'],
    [{ items: [{ product_id: 1 }], percent_change: 8, amount_change: 5 }, 'no los dos'],
    [{ items: [{ product_id: 1 }], percent_change: -100 }, 'en cero'],
    [{ items: [{ product_id: 1 }], percent_change: 8, round_to: 0 }, 'round_to'],
    [{ items: [{ product_id: 1 }] }, 'falta decir su precio nuevo'],
    [{ category_id: 7 }, 'percent_change o amount_change'],
    [{ category_id: 8, percent_change: 8 }, 'no existe en esta tienda'],
  ])('%j no llega a tarjeta', async (args, text) => {
    catalog = [product(1)];
    categories[7] = [1];
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain(text);
  });

  it('más de 100 se rechaza diciendo cuántos son', async () => {
    catalog = Array.from({ length: 101 }, (_, i) => product(i + 1));
    categories[7] = catalog.map((row) => row.id);
    const byCategory = await tool.preview(
      { category_id: 7, percent_change: 8 },
      ctx,
    );
    expect(byCategory.message).toContain('tiene 101 productos');
    const byList = await tool.preview(
      { percent_change: 8, items: catalog.map((r) => ({ product_id: r.id })) },
      ctx,
    );
    expect(byList.message).toContain('llegaron 101');
  });

  it('sin tienda no lee ni escribe', async () => {
    const answer = await run({ category_id: 7, percent_change: 8 }, {} as any);
    expect(answer.error).toContain('Sin tienda');
    expect(service.findProductsForPriceChangeForAgent).not.toHaveBeenCalled();
  });
});

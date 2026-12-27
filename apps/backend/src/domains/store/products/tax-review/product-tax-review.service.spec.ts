import { RequestContextService } from '@common/context/request-context.service';
import {
  EXENTO,
  fakeStore,
  INC_8,
  IVA_19,
  IVA_5,
  organizationTax,
  product,
  stateOf,
  STORE_ID,
  storeTax,
} from '../../../../testing/product-tax.test-helper';
import type { ProductTaxChange } from './product-tax-review.types';

const BATCH = '3f0f6a2e-4a53-4f0e-9d0a-1b2c3d4e5f60';

describe('ProductTaxReviewService (QUI-1209)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  const changesOf = async (store: ReturnType<typeof fakeStore>) =>
    (await store.review.review()).items.flatMap((item) =>
      item.change ? [item.change] : [],
    );

  describe('revisar', () => {
    it('revisa 50 productos, pagina el resto y no escribe nada', async () => {
      const store = fakeStore(
        Array.from({ length: 60 }, (_, i) =>
          product(i + 1, `Queso campesino ${i + 1}`, IVA_19),
        ),
      );
      const page = await store.review.review({ limit: 50 });
      expect(page).toMatchObject({ total: 60, reviewed: 50, next_after_id: 50 });
      expect(page.items.every((row) => row.status === 'no_corresponde')).toBe(
        true,
      );
      const rest = await store.review.review({ limit: 50, after_id: 50 });
      expect(rest).toMatchObject({ reviewed: 10, next_after_id: null });
      expect(store.update).not.toHaveBeenCalled();
    });

    it('distingue correcto, sin impuesto, equivocado y excluido contra exento', async () => {
      const store = fakeStore([
        product(1, 'Queso campesino', EXENTO),
        product(2, 'Queso campesino'),
        product(3, 'Queso campesino', IVA_19),
        product(4, 'Queso campesino', null, { iva_excluded: true }),
        product(5, 'Cosa rara'),
      ]);
      const { items } = await store.review.review();
      expect(items.map((row) => row.status)).toEqual([
        'correcto',
        'sin_impuesto',
        'no_corresponde',
        'excluido_vs_exento',
        'sin_sugerencia',
      ]);
      expect(items[2]).toMatchObject({
        confidence: 'alta',
        suggestion: { tax: 'Exento (IVA 0 %)', treatment: 'exento' },
      });
      expect(items[2].suggestion?.source).toContain('477');
    });

    it('dice si el precio final cambia: incluido no, sumado sí', async () => {
      const store = fakeStore([
        product(1, 'Queso campesino', IVA_19, { inclusive: true }),
        product(2, 'Queso campesino', IVA_19, {
          inclusive: false,
          base_price: 10000,
        }),
      ]);
      const [inside, added] = await changesOf(store);
      expect(inside.price).toMatchObject({ before: 11900, after: 11900, changes: false });
      expect(inside.price.text).toContain('no cambia');
      expect(added.price).toMatchObject({ before: 11900, after: 10000, changes: true });
    });

    it('con variantes de precio propio dice que la cifra es del precio base', async () => {
      const [change] = await changesOf(
        fakeStore([
          product(1, 'Queso campesino', IVA_19, {
            inclusive: false,
            product_variants: [{ id: 1 }],
          }),
        ]),
      );
      expect(change.price.text).toContain('variantes con precio propio');
    });

    it('cuenta las ventas recientes que no se tocan', async () => {
      const store = fakeStore([product(1, 'Queso campesino', IVA_19)]);
      store.prisma.order_items.groupBy.mockResolvedValue([
        { product_id: 1, _count: { _all: 12 } },
      ]);
      expect((await store.review.review()).items[0].recent_sales).toBe(12);
    });

    it('conserva los impuestos que no son IVA ni consumo', async () => {
      const bag = storeTax(30, 'Saludable', 'ibua', 0.1);
      const row = product(1, 'Queso campesino', IVA_19);
      row.product_tax_assignments.push({ is_inclusive: true, tax_categories: bag });
      const [change] = await changesOf(
        fakeStore([row], { taxes: [IVA_19, EXENTO, bag] }),
      );
      expect(change.after.assignments.map((a) => a.tax_category_id)).toEqual([
        30, 10,
      ]);
    });
  });

  describe('lo dudoso no se cambia y dice quién lo resuelve', () => {
    it.each([
      ['nombre parecido', product(1, 'Leche condensada', IVA_19), {}],
      [
        'artículo en un restaurante',
        product(1, 'Queso campesino', IVA_19),
        { industries: ['restaurant'] },
      ],
      [
        'plato preparado en una tienda',
        product(1, 'Queso campesino', IVA_19, {
          product_type: 'prepared',
          fiscal_category_code: 'QUESO_FRESCO',
        }),
        {},
      ],
      [
        'servicio con categoría de artículo',
        product(1, 'Domicilio', IVA_19, {
          product_type: 'service',
          fiscal_category_code: 'QUESO_FRESCO',
        }),
        {},
      ],
      [
        'tienda que no es responsable de IVA',
        product(1, 'Queso campesino'),
        { responsibilities: ['O-49'] },
      ],
    ])('%s: al contador', async (_name, row, options) => {
      const store = fakeStore([row], options);
      const [item] = (await store.review.review()).items;
      expect(item).toMatchObject({ change: null, doubt_for: 'contador' });
      expect(item.doubt).toBeTruthy();
    });

    it('dos impuestos principales a la vez: al contador', async () => {
      const row = product(1, 'Queso campesino', IVA_19);
      row.product_tax_assignments.push({
        is_inclusive: true,
        tax_categories: INC_8,
      });
      const [item] = (await fakeStore([row]).review.review()).items;
      expect(item).toMatchObject({ change: null, doubt_for: 'contador' });
    });

    it('impuesto que la tienda no ha creado: lo resuelve la tienda', async () => {
      const store = fakeStore([product(1, 'Queso campesino', IVA_19)], {
        taxes: [IVA_19],
      });
      const [item] = (await store.review.review()).items;
      expect(item).toMatchObject({ change: null, doubt_for: 'tienda' });
    });

    describe('un plato de restaurante sin impuesto', () => {
      const dish = () =>
        fakeStore(
          [product(1, 'Bandeja de la casa', null, { product_type: 'prepared' })],
          { industries: ['restaurant'] },
        );

      it('pregunta antes por la franquicia y no lo cambia', async () => {
        const [item] = (await dish().review.review()).items;
        expect(item).toMatchObject({
          suggestion: { code: 'RESTAURANTE' },
          change: null,
          doubt_for: 'tienda',
          asks_business: true,
        });
        expect(item.doubt).toContain('franquicia');
      });

      it('sin ser franquicia, recibe consumo del 8 % sin otra pregunta', async () => {
        const { items } = await dish().review.evaluateProposals([
          {
            product_id: 1,
            fiscal_category_code: 'RESTAURANTE',
            confidence: 'media',
            not_franchise: true,
          },
        ]);
        expect(items[0]).toMatchObject({ doubt: null, asks_business: false });
        expect(items[0].change?.after.assignments[0].tax_category_id).toBe(INC_8.id);
      });

      it('confirmado, recibe consumo del 8 %', async () => {
        const { items } = await dish().review.evaluateProposals([
          {
            product_id: 1,
            fiscal_category_code: 'RESTAURANTE',
            confidence: 'media',
            condition_ok: true,
          },
        ]);
        expect(items[0].doubt).toBeNull();
        expect(items[0].change?.after.assignments).toEqual([
          expect.objectContaining({ tax_category_id: INC_8.id }),
        ]);
      });
    });
  });

  describe('cafetería y bar: la franquicia es del negocio; «solo lo preparado», del producto', () => {
    const ask = async (
      fiscal_category_code: string,
      answers: { condition_ok?: boolean; not_franchise?: boolean } = {},
    ) =>
      (
        await fakeStore(
          [product(1, 'Zxqwv', null, { product_type: 'prepared' })],
          { industries: ['restaurant'] },
        ).review.evaluateProposals([
          { product_id: 1, fiscal_category_code, confidence: 'media', ...answers },
        ])
      ).items[0];

    it('una cafetería pregunta las dos cosas y no cambia con una sola respuesta', async () => {
      expect(await ask('CAFETERIA')).toMatchObject({
        change: null,
        asks_business: true,
        asks_product: true,
        doubt: expect.stringContaining('Solo lo preparado'),
      });
      // Confirmar que se prepara aquí no dice si el negocio es franquicia.
      expect(await ask('CAFETERIA', { condition_ok: true })).toMatchObject({
        change: null,
        asks_business: true,
        asks_product: false,
      });
      expect(await ask('CAFETERIA', { not_franchise: true })).toMatchObject({
        change: null,
        asks_business: false,
        asks_product: true,
      });
      const both = await ask('CAFETERIA', { condition_ok: true, not_franchise: true });
      expect(both.change?.after.assignments[0].tax_category_id).toBe(INC_8.id);
    });

    it('un bar solo pregunta por la franquicia: que cobra consumo ya se comprobó', async () => {
      const item = await ask('BAR');
      expect(item).toMatchObject({ asks_business: true, asks_product: false });
      expect(item.doubt).toContain('franquicia');
      expect(item.doubt).toContain('IVA 19 %');
      expect((await ask('BAR', { not_franchise: true })).change).not.toBeNull();
    });
  });

  it('avisa si cobra IVA sin que la tienda figure como responsable', async () => {
    const flags = async (responsibilities: string[]) =>
      (
        await fakeStore(
          [
            product(1, 'Camisas', IVA_19),
            product(2, 'Queso campesino', EXENTO),
            product(3, 'Camisas'),
          ],
          { responsibilities },
        ).review.review()
      ).items.map((item) => item.vat_not_allowed);
    expect(await flags(['O-49'])).toEqual([true, false, false]);
    expect(await flags(['O-48'])).toEqual([false, false, false]);
  });

  describe('un producto gravado no pierde el IVA por parecerse a otro', () => {
    const NAMES = [
      'Empanada carne de res',
      'Hamburguesa carne de res',
      'Leche entera chocolatada',
      'Agua con gas limón',
      'Pizza pan tajado',
      'Salero sal de mesa',
      'Sal de frutas',
      'Sal de baño',
      'Lápiz labial',
      'Lápiz de ojos',
      'Colores para el cabello',
    ];

    it.each(NAMES)('%s: queda en duda y sin cambio', async (name) => {
      const [item] = (await fakeStore([product(1, name, IVA_19)]).review.review())
        .items;
      expect(item.change).toBeNull();
      expect(item.doubt).toBeTruthy();
    });

    it('la duda dice qué palabra sobra y la condición de la norma', async () => {
      const store = fakeStore([product(1, 'Leche entera chocolatada', IVA_19)]);
      const [item] = (await store.review.review()).items;
      expect(item.doubt_for).toBe('tienda');
      expect(item.doubt).toContain('«chocolatada»');
      expect(item.doubt).toContain('bebidas lácteas');
    });

    it('sin confirmación, insistir con confianza alta no lo cambia', async () => {
      const row = product(1, 'Lápiz labial', IVA_19);
      const propose = async (condition_ok: boolean) =>
        (
          await fakeStore([row]).review.evaluateProposals([
            {
              product_id: 1,
              fiscal_category_code: 'LAPICES',
              confidence: 'alta',
              condition_ok,
            },
          ])
        ).items[0];
      expect(await propose(false)).toMatchObject({
        change: null,
        confidence: 'media',
        doubt_for: 'tienda',
      });
      expect((await propose(true)).change).not.toBeNull();
    });

    it('una palabra suelta tampoco baja el impuesto sin confirmar', async () => {
      const [item] = (
        await fakeStore([product(1, 'Mortadela', IVA_19)]).review.review()
      ).items;
      expect(item).toMatchObject({ change: null, doubt_for: 'tienda', lowers: true });
    });

    it('si Vex clasifica un nombre desconocido, bajar el IVA se confirma', async () => {
      const { items } = await fakeStore([
        product(1, 'Zxqwv', IVA_19),
      ]).review.evaluateProposals([
        { product_id: 1, fiscal_category_code: 'SAL', confidence: 'alta' },
      ]);
      expect(items[0]).toMatchObject({ change: null, confidence: 'media' });
    });

    it('la tarifa general se asigna aunque el nombre traiga más palabras', async () => {
      const [item] = (
        await fakeStore([product(1, 'Camisas polo azul')]).review.review()
      ).items;
      expect(item.change?.after.assignments[0].tax_category_id).toBe(19);
    });
  });

  describe('la clasificación guardada no contradice el impuesto que alguien puso', () => {
    const labial = () =>
      product(1, 'Lápiz labial', IVA_19, { fiscal_category_code: 'LAPICES' });

    it('proponerla con confianza alta tampoco baja el IVA sin confirmar', async () => {
      const propose = async (condition_ok: boolean) =>
        (
          await fakeStore([labial()]).review.evaluateProposals([
            {
              product_id: 1,
              fiscal_category_code: 'LAPICES',
              confidence: 'alta',
              condition_ok,
            },
          ])
        ).items[0];
      expect(await propose(false)).toMatchObject({
        change: null,
        confidence: 'media',
        doubt_for: 'tienda',
      });
      expect((await propose(true)).change).not.toBeNull();
    });

    it('si el cambio sube el impuesto, se propone sin darlo por seguro', async () => {
      const [item] = (
        await fakeStore([
          product(1, 'Zxqwv', EXENTO, { fiscal_category_code: 'ROPA' }),
        ]).review.review()
      ).items;
      expect(item.confidence).toBe('media');
      expect(item.change).not.toBeNull();
    });

    it('clasificado y sin impuesto: la clasificación sigue siendo segura', async () => {
      const [item] = (
        await fakeStore([
          product(1, 'Zxqwv', null, { fiscal_category_code: 'ROPA' }),
        ]).review.review()
      ).items;
      expect(item.confidence).toBe('alta');
      expect(item.change).not.toBeNull();
    });
  });

  describe('una propuesta no quita la duda del nombre', () => {
    const propose = async (
      name: string,
      fiscal_category_code: string,
      over: Parameters<typeof product>[3] = {},
    ) => {
      const store = fakeStore([product(1, name, IVA_19, over)]);
      return (
        await store.review.evaluateProposals([
          {
            product_id: 1,
            fiscal_category_code,
            confidence: 'alta',
            condition_ok: true,
          },
        ])
      ).items[0];
    };

    it('coincidencia débil: sigue siendo para el contador', async () => {
      expect(await propose('Leche condensada', 'LECHE')).toMatchObject({
        change: null,
        confidence: 'baja',
        doubt_for: 'contador',
      });
    });

    it('el nombre es claro y la propuesta paga otro impuesto: al contador', async () => {
      const item = await propose('Queso campesino', 'COMPUTADOR_50');
      expect(item).toMatchObject({ change: null, doubt_for: 'contador' });
      expect(item.doubt).toContain('Queso fresco');
    });

    it('un nombre que la tabla no conoce sí se puede clasificar', async () => {
      expect((await propose('Zxqwv', 'QUESO_FRESCO')).change).not.toBeNull();
    });

    it('lo que ya está clasificado así no vuelve a quedar en duda', async () => {
      const item = await propose('Leche condensada', 'LECHE', {
        fiscal_category_code: 'LECHE',
      });
      expect(item.change).not.toBeNull();
    });
  });

  describe('impuestos de la organización', () => {
    const ORG_19 = organizationTax(119, 'IVA 19 %', 0.19);
    const ORG_0 = organizationTax(110, 'Exento', 0);
    const FOREIGN_0 = organizationTax(90, 'Exento', 0, 2);
    const scoped = (taxes = [FOREIGN_0, ORG_19, ORG_0]) =>
      fakeStore([product(1, 'Queso campesino', ORG_19)], {
        taxes,
        fiscal_scope: 'ORGANIZATION',
      });

    it('revisa, aplica y deshace con ellos, sin tomar los de otra', async () => {
      const store = scoped();
      const before = store.products.map(stateOf);
      const changes = await changesOf(store);
      expect(changes[0].after.assignments[0].tax_category_id).toBe(110);
      await store.review.apply(changes, { via: 'vex', batch_id: BATCH });
      expect(await store.review.revertBatch(BATCH)).toMatchObject({
        applied: 1,
        failed: 0,
      });
      expect(store.products.map(stateOf)).toEqual(before);
    });

    it('si falta el impuesto, no manda a crearlo en la tienda', async () => {
      const [item] = (await scoped([FOREIGN_0, ORG_19]).review.review()).items;
      expect(item.change).toBeNull();
      expect(item.doubt).toContain('Tu organización no tiene creado');
    });

    it('una tienda con impuestos propios no recibe los de la organización', async () => {
      const store = fakeStore([product(1, 'Queso campesino', IVA_19)], {
        taxes: [IVA_19, ORG_0],
      });
      const [item] = (await store.review.review()).items;
      expect(item).toMatchObject({ change: null, doubt_for: 'tienda' });
    });
  });

  describe('aplicar y deshacer', () => {
    const three = () =>
      fakeStore([
        product(1, 'Queso campesino A', IVA_19),
        product(2, 'Queso campesino B', IVA_19, { inclusive: false }),
        product(3, 'Queso campesino C'),
      ]);

    it('aprobar una parte cambia solo esa parte, con su registro', async () => {
      const store = three();
      const [first] = await changesOf(store);
      const untouched = store.products.slice(1).map(stateOf);
      const result = await store.review.apply([first], {
        via: 'vex',
        batch_id: BATCH,
        reason: 'Es queso fresco',
      });
      expect(result).toMatchObject({ batch_id: BATCH, applied: 1, failed: 0 });
      expect(stateOf(store.products[0]).assignments[0].tax_category_id).toBe(10);
      expect(store.products.slice(1).map(stateOf)).toEqual(untouched);

      const [entry] = await store.review.history();
      expect(entry).toMatchObject({
        batch_id: BATCH,
        via: 'vex',
        approved_by: 'Ana Prueba',
        reason: 'Es queso fresco',
        products: 1,
        reverted: false,
      });
      expect(entry.items[0].from).toContain('IVA 19 %');
      expect(entry.items[0].to).toContain('Exento');
      expect(entry.created_at).toBeInstanceOf(Date);
    });

    it('deshacer deja cada producto exactamente como estaba', async () => {
      const store = three();
      const before = store.products.map(stateOf);
      const changes = await changesOf(store);
      expect(changes).toHaveLength(3);
      await store.review.apply(changes, { via: 'vex', batch_id: BATCH });
      expect(store.products.map(stateOf)).not.toEqual(before);

      const undone = await store.review.revertBatch(BATCH);
      expect(undone).toMatchObject({ applied: 3, failed: 0, remaining: 0 });
      expect(store.products.map(stateOf)).toEqual(before);
      const [revert, original] = await store.review.history();
      expect(revert.via).toBe('revert');
      expect(original.reverted).toBe(true);
    });

    it('deshacer un grupo deja el resto del lote por deshacer', async () => {
      const store = three();
      await store.review.apply(await changesOf(store), {
        via: 'vex',
        batch_id: BATCH,
      });
      await store.review.revertBatch(BATCH, { product_ids: [1] });
      const original = (await store.review.history()).find(
        (row) => row.batch_id === BATCH,
      );
      expect(original?.reverted).toBe(false);
      expect(await store.review.revertBatch(BATCH)).toMatchObject({ applied: 2 });
    });

    it('por tandas avisa cuántos faltan y el historial queda en una fila', async () => {
      const store = three();
      await store.review.apply(await changesOf(store), {
        via: 'excel',
        batch_id: BATCH,
      });
      expect(await store.review.revertBatch(BATCH, { limit: 2 })).toMatchObject({
        applied: 2,
        remaining: 1,
      });
      expect(await store.review.revertBatch(BATCH, { limit: 2 })).toMatchObject({
        applied: 1,
        remaining: 0,
      });
      expect(await store.review.history()).toHaveLength(2);
    });

    it('un cambio más grande que la lectura del historial muestra su total', async () => {
      const store = three();
      await store.review.apply((await changesOf(store)).slice(0, 1), {
        via: 'excel',
        batch_id: BATCH,
      });
      const [log] = store.logs;
      for (let id = 2; id <= 5200; id++) {
        store.logs.push({ ...log, id, resource_id: id });
      }
      const [entry] = await store.review.history();
      expect(entry).toMatchObject({ products: 5200, reverted: false });
    });

    it('no deshace lo que alguien cambió después', async () => {
      const store = three();
      await store.review.apply(await changesOf(store), {
        via: 'vex',
        batch_id: BATCH,
      });
      store.products[0].product_tax_assignments = [
        { is_inclusive: true, tax_categories: INC_8 },
      ];
      const result = await store.review.revertBatch(BATCH);
      expect(result).toMatchObject({ applied: 2, failed: 1 });
      expect(stateOf(store.products[0]).assignments[0].tax_category_id).toBe(8);
    });

    it('si el producto cambió después de revisarlo, ese falla y los demás siguen', async () => {
      const store = three();
      const changes = await changesOf(store);
      store.products[0].iva_excluded = true;
      const result = await store.review.apply(changes, { via: 'vex' });
      expect(result).toMatchObject({ applied: 2, failed: 1 });
      expect(result.results[0]).toMatchObject({ product_id: 1, status: 'error' });
    });

    it('lo que ya está bien no se escribe', async () => {
      const store = three();
      const change = {
        ...(await changesOf(store))[0],
        unchanged: true,
      } as ProductTaxChange;
      expect(await store.review.apply([change], { via: 'vex' })).toMatchObject({
        applied: 0,
        unchanged: 1,
      });
      expect(store.update).not.toHaveBeenCalled();
    });

    it('no devuelve IVA si la tienda dejó de ser responsable', async () => {
      const store = three();
      await store.review.apply(await changesOf(store), {
        via: 'vex',
        batch_id: BATCH,
      });
      const applied = store.products.map(stateOf);
      store.fiscal.tax_responsibilities = ['O-49'];
      const result = await store.review.revertBatch(BATCH);
      // El tercero no tenía impuesto: ese sí vuelve a como estaba.
      expect(result).toMatchObject({ applied: 1, failed: 2 });
      expect(result.results[1].message).toContain('responsable de IVA');
      expect(store.products.slice(0, 2).map(stateOf)).toEqual(applied.slice(0, 2));
    });

    it('no devuelve consumo si la tienda dejó de ser responsable', async () => {
      const store = fakeStore([
        product(1, 'Almuerzo', INC_8),
        product(2, 'Bandeja', INC_8),
      ]);
      const plain = { product_tax_assignments: [] };
      const changes = store.products.map((row) => ({
        product_id: row.id,
        name: row.name,
        before: stateOf(row),
        after: stateOf({ ...row, ...plain }),
        unchanged: false,
      })) as unknown as ProductTaxChange[];
      await store.review.apply(changes, { via: 'excel', batch_id: BATCH });
      expect(store.products[0].product_tax_assignments).toEqual([]);

      store.fiscal.tax_responsibilities = ['O-48'];
      const result = await store.review.revertBatch(BATCH);
      expect(result).toMatchObject({ applied: 0, failed: 2 });
      expect(result.results[0].message).toContain('impuesto al consumo');
      expect(store.products[0].product_tax_assignments).toEqual([]);

      store.fiscal.tax_responsibilities = ['O-48', 'O-33'];
      expect(await store.review.revertBatch(BATCH)).toMatchObject({ applied: 2 });
    });

    it('lo que ya se devolvió no cuenta como fallido', async () => {
      const store = three();
      await store.review.apply(await changesOf(store), {
        via: 'vex',
        batch_id: BATCH,
      });
      await store.review.revertBatch(BATCH, { limit: 2 });
      expect(await store.review.revertBatch(BATCH, { limit: 2 })).toMatchObject({
        applied: 1,
        unchanged: 2,
        failed: 0,
      });
    });

    it('un lote deshecho y vuelto a aplicar no figura como deshecho', async () => {
      const store = three();
      const changes = await changesOf(store);
      const reverted = async () =>
        (await store.review.history()).find((row) => row.batch_id === BATCH)
          ?.reverted;
      await store.review.apply(changes, { via: 'vex', batch_id: BATCH });
      await store.review.revertBatch(BATCH);
      expect(await reverted()).toBe(true);
      await store.review.apply(changes, { via: 'vex', batch_id: BATCH });
      expect(await reverted()).toBe(false);
      await store.review.revertBatch(BATCH);
      expect(await reverted()).toBe(true);
    });

    it('si alguien lo cambió a mano entre dos pasadas del lote, vuelve a ESE impuesto', async () => {
      const store = fakeStore([product(1, 'Queso campesino', IVA_19)]);
      const sameBatch = async () =>
        store.review.apply(await changesOf(store), { via: 'vex', batch_id: BATCH });
      await sameBatch(); // 19 % → exento
      await store.update(
        1,
        {
          tax_category_ids: [IVA_5.id],
          tax_inclusive_map: { [IVA_5.id]: true },
          iva_excluded: false,
          fiscal_category_code: null,
        },
        { tax_change: { via: 'manual' } },
      );
      const byHand = store.products.map(stateOf);
      await sameBatch(); // 5 % → exento
      expect(await store.review.revertBatch(BATCH)).toMatchObject({ applied: 1 });
      expect(store.products.map(stateOf)).toEqual(byHand);
    });

    it('un cambio a mano de un solo producto también se deshace', async () => {
      const store = fakeStore([product(1, 'Queso campesino', EXENTO)]);
      const before = store.products.map(stateOf);
      await store.update(
        1,
        {
          tax_category_ids: [IVA_19.id],
          tax_inclusive_map: { [IVA_19.id]: true },
          iva_excluded: false,
          fiscal_category_code: null,
        },
        { tax_change: { via: 'manual' } },
      );
      const [entry] = await store.review.history();
      expect(entry).toMatchObject({ via: 'manual', products: 1, reverted: false });
      expect(entry.batch_id).toBeTruthy();
      expect(await store.review.revertBatch(entry.batch_id!)).toMatchObject({
        applied: 1,
      });
      expect(store.products.map(stateOf)).toEqual(before);
    });

    it('un lote inexistente o un id mal escrito no existe', async () => {
      const store = three();
      await expect(store.review.planRevert('nada')).rejects.toMatchObject({
        errorCode: 'SYS_NOT_FOUND_001',
      });
      await expect(store.review.planRevert(BATCH)).rejects.toMatchObject({
        errorCode: 'SYS_NOT_FOUND_001',
      });
    });
  });
});

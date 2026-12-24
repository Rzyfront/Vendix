import { RequestContextService } from '@common/context/request-context.service';
import {
  EXENTO,
  fakeStore,
  INC_8,
  IVA_19,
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

    it('un plato de restaurante sin impuesto recibe consumo', async () => {
      const store = fakeStore(
        [product(1, 'Bandeja de la casa', null, { product_type: 'prepared' })],
        { industries: ['restaurant'] },
      );
      const [item] = (await store.review.review()).items;
      expect(item.suggestion?.code).toBe('RESTAURANTE');
      expect(
        item.change?.after.assignments[0].tax_category_id ?? item.doubt,
      ).toBeTruthy();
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

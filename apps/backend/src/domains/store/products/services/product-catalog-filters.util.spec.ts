import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ProductQueryDto } from '../dto';
import {
  catalogFilterCacheKey,
  catalogFilterSql,
  catalogFilterWhere,
  type CatalogFilterQuery,
} from './product-catalog-filters.util';
import {
  buildTrigramCountQuery,
  buildTrigramRankedQuery,
} from './product-search-trigram.util';

/**
 * QUI-1410 — filtros de varios valores de la edición masiva. Lo que se cuida:
 * el listado (Prisma) y la búsqueda con texto (SQL) filtran por lo mismo, para
 * que «Seleccionar todos los del filtro» tome exactamente lo que se ve.
 */
const toSql = (query: CatalogFilterQuery) => {
  const params: unknown[] = [];
  const sql = catalogFilterSql(query, (value) => `$${params.push(value)}`);
  return { sql, params };
};

const SAMPLES: Record<string, CatalogFilterQuery> = {
  marcas: { brand_ids: [3, 4] },
  tipos: { product_types: ['physical', 'prepared'] },
  estados: { states: ['active'] },
  canales: { channels: ['pos', 'ecommerce'] },
  impuestos: { tax_category_ids: [7] },
  'sin impuesto': { without_tax: true },
  tarifas: { price_tier_ids: [2] },
  'sin tarifa': { without_price_tier: true },
  estación: { kds_ids: [5] },
  'sin estación': { without_kds: true },
  'entrega por KDS': { kds_delivery_modes: ['yes', 'inherit'] },
  uso: { uses: ['ingredient'] },
  'con existencias': { has_stock: true },
  agotado: { has_stock: false },
  'en oferta': { is_on_sale: false },
  'sin foto': { has_image: false },
};

describe('filtros de catálogo (QUI-1410)', () => {
  it.each(Object.entries(SAMPLES))(
    '%s: filtra igual en la lista, en la búsqueda y en la caché',
    (_name, query) => {
      expect(catalogFilterWhere(query)).toHaveLength(1);
      expect(toSql(query).sql).toHaveLength(1);
      expect(catalogFilterCacheKey(query)).not.toBe('');
    },
  );

  it('sin filtros no cambia nada', () => {
    expect(catalogFilterWhere({})).toEqual([]);
    expect(toSql({})).toEqual({ sql: [], params: [] });
    expect(catalogFilterCacheKey({})).toBe('');
    // «Sin marca» sola ya la resolvía el listado: aquí solo se une a marcas.
    expect(catalogFilterWhere({ without_brand: true })).toEqual([]);
  });

  it('los filtros se combinan y los valores de uno mismo se unen', () => {
    const query = { brand_ids: [3], without_brand: true, kds_ids: [5] };
    expect(catalogFilterWhere(query)).toEqual([
      { OR: [{ brand_id: { in: [3] } }, { brand_id: null }] },
      { kds_id: { in: [5] } },
    ]);
    expect(toSql(query)).toEqual({
      sql: [
        '(p.brand_id = ANY($1::int[]) OR p.brand_id IS NULL)',
        'p.kds_id = ANY($2::int[])',
      ],
      params: [[3], [5]],
    });
  });

  it('un valor fuera de la lista no llega al SQL', () => {
    expect(() => toSql({ channels: ['desconocido'] })).toThrow();
    expect(() => toSql({ brand_ids: [-1] })).toThrow();
  });

  it('la búsqueda con texto y su conteo llevan los mismos filtros', () => {
    const filters = { catalog: { tax_category_ids: [7], has_stock: true } };
    const ranked = buildTrigramRankedQuery(1, ['cafe'], filters, 'cafe', 20, 0);
    const counted = buildTrigramCountQuery(1, ['cafe'], filters);
    for (const { sql, params } of [ranked, counted]) {
      expect(sql).toContain('public.product_tax_assignments');
      expect(sql).toContain('public.stock_levels');
      expect(params).toContainEqual([7]);
    }
  });

  it('la URL admite listas y rechaza valores desconocidos y «archivado»', () => {
    const parse = (raw: object) =>
      plainToInstance(ProductQueryDto, raw, { enableImplicitConversion: true });
    const ok = parse({
      brand_ids: '1,2',
      states: 'active',
      kds_delivery_modes: ['yes', 'no'],
      has_stock: 'false',
    });
    expect(validateSync(ok)).toEqual([]);
    expect(ok).toMatchObject({
      brand_ids: [1, 2],
      states: ['active'],
      kds_delivery_modes: ['yes', 'no'],
      has_stock: false,
    });
    for (const bad of [
      { states: 'archived' },
      { channels: 'otro' },
      { brand_ids: 'x' },
    ]) {
      expect(validateSync(parse(bad))).toHaveLength(1);
    }
  });
});

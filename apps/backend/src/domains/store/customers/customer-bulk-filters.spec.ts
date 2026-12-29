import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BulkCustomerFilterDto } from './dto/bulk-edit-customers.dto';
import {
  bulkCustomerFilterWhere,
  creditWhere,
  debtWhere,
} from './customer-bulk-filters.util';

/** QUI-1411 — filtros combinables de la edición masiva de clientes. */
const STORE = 2;

/** Igual que el `ValidationPipe` global. */
const parse = (query: Record<string, unknown>) => {
  const filters = plainToInstance(BulkCustomerFilterDto, query, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(filters, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { filters, errors };
};

/** Condiciones que agrega el filtro, sin las tres fijas (tienda, rol, archivado). */
const whereOf = (query: Record<string, unknown>) => {
  const { filters, errors } = parse(query);
  expect(errors).toEqual([]);
  return bulkCustomerFilterWhere(STORE, filters).slice(3);
};

describe('Filtros de la edición masiva de clientes (QUI-1411)', () => {
  it('sin filtros solo quedan la tienda, el rol y no archivados', () => {
    expect(bulkCustomerFilterWhere(STORE, parse({}).filters)).toEqual([
      { store_users: { some: { store_id: STORE } } },
      { user_roles: { some: { roles: { name: 'customer' } } } },
      { state: { not: 'archived' } },
    ]);
  });

  it('un solo valor sigue sirviendo, como antes', () => {
    expect(whereOf({ state: 'active' })).toEqual([{ state: { in: ['active'] } }]);
    expect(whereOf({ price_tier_id: '5' })).toEqual([
      { store_users: { some: { store_id: STORE, OR: [{ price_tier_id: { in: [5] } }] } } },
    ]);
  });

  it('etiquetas: alguna es una condición; todas son una por etiqueta', () => {
    expect(whereOf({ tag_ids: '1,2' })).toHaveLength(1);
    expect(whereOf({ tag_ids: '1,2', tag_match: 'all' })).toEqual([
      { crm_customer_tags: { some: { store_id: STORE, tag_id: { in: [1] } } } },
      { crm_customer_tags: { some: { store_id: STORE, tag_id: { in: [2] } } } },
    ]);
  });

  it('una ciudad con coma no se parte', () => {
    const [where] = whereOf({ city: ['Bogotá, D.C.', 'Cali'] }) as any[];
    expect(where.addresses.some.AND[0].OR.map((c: any) => c.city.equals)).toEqual([
      'Bogotá, D.C.',
      'Cali',
    ]);
    expect(
      whereOf({ city: ['Bogotá, D.C.', 'Cali'], city_match: 'all' }),
    ).toHaveLength(2);
  });

  it('«Sin régimen» y «Sin canal» se combinan con los demás valores', () => {
    expect(whereOf({ tax_regime: ['SIMPLIFICADO', 'none'] })).toEqual([
      { OR: [{ tax_regime: { in: ['SIMPLIFICADO'] } }, { tax_regime: null }] },
    ]);
    expect(whereOf({ source: ['none'] })).toEqual([
      { store_users: { some: { store_id: STORE, OR: [{ crm_source: null }] } } },
    ]);
  });

  it('le falta algún dato, o le faltan todos', () => {
    expect(whereOf({ missing: ['email', 'phone'] })).toEqual([
      {
        OR: [
          { OR: expect.arrayContaining([{ email: null }, { email: '' }]) },
          { OR: [{ phone: null }, { phone: '' }] },
        ],
      },
    ]);
    expect(
      whereOf({ missing: ['email', 'phone'], missing_match: 'all' }),
    ).toHaveLength(2);
  });

  it('un correo de relleno también es «le falta el correo»', () => {
    const [where] = whereOf({ missing: ['email'] }) as any[];
    for (const domain of ['@noemail.local', '@placeholder.vendix.com']) {
      expect(where.OR[0].OR).toContainEqual({
        email: { endsWith: domain, mode: 'insensitive' },
      });
    }
  });

  it('un plan separé con saldo también es deuda', () => {
    expect((debtWhere(STORE) as any).OR).toContainEqual({
      layaway_plans_as_customer: {
        some: {
          store_id: STORE,
          state: { in: ['active', 'overdue'] },
          remaining_amount: { gt: 0 },
        },
      },
    });
  });

  it('el sobrante de un pago en línea también es saldo a favor', () => {
    const [where] = bulkCustomerFilterWhere(
      STORE,
      { has_credit: true },
      { surplus_customers: [9] },
    ).slice(3);
    expect(where).toEqual({ OR: [creditWhere(STORE), { id: { in: [9] } }] });
  });

  it('si debe o tiene saldo usa la misma regla que el aviso al desactivar', () => {
    expect(whereOf({ has_debt: 'true', has_credit: 'false' })).toEqual([
      debtWhere(STORE),
      { NOT: creditWhere(STORE) },
    ]);
  });

  it('última compra: hay una en el rango y ninguna después', () => {
    const lte = new Date('2026-12-31T04:59:59.999Z');
    const [where] = bulkCustomerFilterWhere(
      STORE,
      {},
      { last_purchase: { lte } },
    ).slice(3) as any[];
    expect(where.orders.some.created_at).toEqual({ lte });
    expect(where.orders.none.created_at).toEqual({ gt: lte });
  });

  it('rechaza valores que no existen', () => {
    expect(parse({ state: 'archived' }).errors).toHaveLength(1);
    expect(parse({ source: 'inventado' }).errors).toHaveLength(1);
    expect(parse({ tag_match: 'some' }).errors).toHaveLength(1);
  });

  it('pasarse de 50 valores se rechaza, no se recorta', () => {
    const list = (n: number) =>
      Array.from({ length: n }, (_, i) => i + 1).join(',');
    for (const key of ['tag_ids', 'segment_ids', 'price_tier_id']) {
      expect(parse({ [key]: list(50) }).errors).toEqual([]);
      expect(parse({ [key]: list(51) }).errors[0].constraints).toEqual({
        arrayMaxSize: 'Elige hasta 50 valores en cada filtro',
      });
    }
  });
});

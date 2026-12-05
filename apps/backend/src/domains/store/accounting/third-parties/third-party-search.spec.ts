import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService } from '../journal-entries/journal-entries.service';
import { OrgJournalEntriesService } from '../../../organization/accounting/journal-entries/journal-entries.service';
import { thirdPartyExactLineWhere, thirdPartyLineWhere, thirdPartyTaxDigits } from './third-party-search';

/**
 * FT2 · TT2.3 (RT2.2): `GET …/accounting/third-parties?search=` busca por NIT
 * o nombre en las líneas contables y en clientes, proveedores y empleados,
 * siempre dentro de la organización y, desde una tienda, solo lo de esa
 * tienda. Nunca devuelve ids (DT-68).
 *
 * Organización 1 con tiendas A (70) y B (71); organización 2 con tienda 90.
 * El SQL que arma el servicio se ejecuta contra estos datos en memoria leyendo
 * sus parámetros (organización, tienda y texto buscado).
 */

const CUSTOMERS = [
  { name: 'Ana Pérez', tax_id: '1010', org: 1, stores: [70] },
  { name: 'Ana Gómez', tax_id: '2020', org: 1, stores: [71] }, // solo tienda B
  { name: 'Ana Ruiz', tax_id: '3030', org: 2, stores: [90] }, // otra organización
];
const SUPPLIERS = [
  { name: 'Ana Distribuciones', tax_id: '900111222', org: 1, store: null }, // compartido
  { name: 'Ana Insumos', tax_id: '900333444', org: 1, store: 71 }, // solo tienda B
  { name: 'Ana Foránea', tax_id: '900555666', org: 2, store: null },
];
const EMPLOYEES = [
  { name: 'Ana Torres', tax_id: '5050', org: 1, stores: [70] },
  { name: 'Ana López', tax_id: '6060', org: 1, stores: [71] },
  { name: 'Ana Vega', tax_id: '7070', org: 2, stores: [90] },
];
// Líneas contables: tercero tal como quedó en el asiento.
const LINES = [
  { org: 1, store_id: 70, entry: { store_id: 70 }, third_party_type: 'customer', third_party_name: 'Ana Contable', third_party_tax_id: '800100200', third_party_dv: null, third_party_document_type: null },
  { org: 1, store_id: null, entry: { store_id: 70 }, third_party_type: 'supplier', third_party_name: 'Ana Distribuciones', third_party_tax_id: '900111222', third_party_dv: '5', third_party_document_type: 'NIT' },
  { org: 1, store_id: 71, entry: { store_id: 71 }, third_party_type: 'customer', third_party_name: 'Ana Tienda B', third_party_tax_id: '800300400', third_party_dv: null, third_party_document_type: null },
  // NIT guardado con DV en la línea (verificador FT2, advertencia 1).
  { org: 1, store_id: 70, entry: { store_id: 70 }, third_party_type: 'customer', third_party_name: 'Ana Con DV', third_party_tax_id: '811222333-4', third_party_dv: null, third_party_document_type: null },
  { org: 2, store_id: 90, entry: { store_id: 90 }, third_party_type: 'customer', third_party_name: 'Ana Otra Org', third_party_tax_id: '800500600', third_party_dv: null, third_party_document_type: null },
];

function fieldMatches(value: any, cond: any): boolean {
  if (cond === null) return value == null;
  if (typeof cond !== 'object') return value === cond;
  return Object.entries(cond).every(([op, arg]: [string, any]) => {
    const text = String(value ?? '').toLowerCase();
    if (op === 'contains') return value != null && text.includes(String(arg).toLowerCase());
    if (op === 'equals') return value != null && text === String(arg).toLowerCase();
    if (op === 'startsWith') return value != null && String(value).startsWith(arg);
    if (op === 'mode') return true;
    throw new Error(`operador no soportado: ${op}`);
  });
}
function matches(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'AND') return cond.every((c: any) => matches(row, c));
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (key === 'entry') return matches(row.entry, cond);
    return fieldMatches(row[key], cond);
  });
}

/** Patrones ILIKE del SQL: el del nombre y, si el texto es un NIT, el de sus dígitos. */
const likesOf = (values: unknown[]) =>
  values
    .filter((v): v is string => typeof v === 'string' && v.startsWith('%'))
    .map((v) => v.replace(/%/g, '').toLowerCase());

/**
 * Cliente con el scope de Prisma de la organización `org` (como
 * StorePrismaService / OrganizationPrismaService): las líneas ya llegan
 * acotadas a la organización; el SQL crudo no tiene scope y filtra solo.
 */
function prismaFor(org: number, entity_store: number | null = null) {
  return {
    accounting_entry_lines: {
      findMany: jest.fn(async ({ where }: any) =>
        LINES.filter(
          (l) =>
            l.org === org &&
            // fiscal_scope STORE: el scope de la entidad (NIT de la tienda).
            (entity_store == null || l.entry.store_id === entity_store) &&
            matches(l, where),
        ),
      ),
    },
    $queryRaw: jest.fn(async (q: any) => {
      const sql: string = q.sql;
      const [org_param, second] = q.values;
      const [name_like, digits_like] = likesOf(q.values);
      const hit = (r: { name: string; tax_id: string }) =>
        r.name.toLowerCase().includes(name_like) || (digits_like != null && r.tax_id.includes(digits_like));
      const row = (r: { name: string; tax_id: string }) => ({ name: r.name, tax_id: r.tax_id, dv: null, document_type: null });
      if (sql.includes('FROM users u')) {
        const store = sql.includes('su.store_id =') ? second : null;
        return CUSTOMERS.filter((c) => c.org === org_param && (store == null || c.stores.includes(store)) && hit(c)).map(row);
      }
      if (sql.includes('FROM suppliers s')) {
        const store = sql.includes('s.store_id =') ? second : null;
        return SUPPLIERS.filter(
          (s) => s.org === org_param && (store == null || s.store === store || s.store === null) && hit(s),
        ).map(row);
      }
      if (sql.includes('FROM employees e')) {
        const store = sql.includes('es.store_id =') ? second : null;
        return EMPLOYEES.filter((e) => e.org === org_param && (store == null || e.stores.includes(store)) && hit(e)).map(row);
      }
      throw new Error('consulta inesperada');
    }),
  } as any;
}

const fiscal = (scope: 'STORE' | 'ORGANIZATION') => ({ getFiscalScope: jest.fn().mockResolvedValue(scope) }) as any;

async function fromStore(store_id: number, search: string, scope: 'STORE' | 'ORGANIZATION' = 'ORGANIZATION') {
  const service = new JournalEntriesService(prismaFor(1, scope === 'STORE' ? store_id : null), fiscal(scope));
  return RequestContextService.run(
    { organization_id: 1, store_id, app_type: 'STORE_ADMIN', user_id: 9 } as any,
    () => service.searchThirdParties({ search }),
  );
}

async function fromOrg(org: number, search: string, store_id?: number) {
  const orgScope = {
    requireOrgId: () => org,
    assertStoreInOrg: jest.fn(async (id: number) => ({ id, name: `Tienda ${id}` })),
  } as any;
  const service = new OrgJournalEntriesService(prismaFor(org), orgScope, {} as any, {} as any, fiscal('ORGANIZATION'));
  return RequestContextService.run({ organization_id: org, app_type: 'ORG_ADMIN', user_id: 9 } as any, () =>
    service.searchThirdParties({ search, store_id }),
  );
}

const names = (rows: Array<{ name: string | null }>) => rows.map((r) => r.name).sort();

describe('Búsqueda de terceros (FT2 · TT2.3, RT2.2)', () => {
  it('desde la tienda A: líneas, clientes, proveedores y empleados de la tienda A', async () => {
    const result = await fromStore(70, 'ana');
    expect(names(result)).toEqual(['Ana Con DV', 'Ana Contable', 'Ana Distribuciones', 'Ana Pérez', 'Ana Torres']);
  });

  it('un NIT guardado con DV o con puntos se elige por su número, sin el DV pegado', async () => {
    const [found] = await fromStore(70, 'con dv');
    expect(found.value).toBe('811222333');
    expect(found.display).toBe('Ana Con DV · NIT 811222333-4');
  });

  it('desde la tienda A no salen los que solo existen en la tienda B', async () => {
    const result = names(await fromStore(70, 'ana'));
    for (const only_b of ['Ana Gómez', 'Ana Insumos', 'Ana López', 'Ana Tienda B']) {
      expect(result).not.toContain(only_b);
    }
    // Y desde la tienda B sí salen (el filtro no los esconde a todos).
    expect(names(await fromStore(71, 'ana'))).toEqual(
      expect.arrayContaining(['Ana Gómez', 'Ana Insumos', 'Ana López', 'Ana Tienda B']),
    );
  });

  it('nunca devuelve terceros de otra organización (tienda ni organización)', async () => {
    const other = ['Ana Ruiz', 'Ana Foránea', 'Ana Vega', 'Ana Otra Org'];
    for (const rows of [await fromStore(70, 'ana'), await fromStore(71, 'ana'), await fromOrg(1, 'ana')]) {
      for (const name of other) expect(names(rows)).not.toContain(name);
    }
  });

  it('desde la organización: todas sus tiendas; con tienda, solo esa', async () => {
    expect(names(await fromOrg(1, 'ana'))).toEqual([
      'Ana Con DV', 'Ana Contable', 'Ana Distribuciones', 'Ana Gómez', 'Ana Insumos', 'Ana López', 'Ana Pérez', 'Ana Tienda B', 'Ana Torres',
    ]);
    const only_b = names(await fromOrg(1, 'ana', 71));
    expect(only_b).toEqual(['Ana Distribuciones', 'Ana Gómez', 'Ana Insumos', 'Ana López', 'Ana Tienda B']);
  });

  it('por NIT (con puntos y DV) y sin ids en la respuesta', async () => {
    const [found] = await fromStore(70, '900.111.222-5');
    expect(found).toEqual({
      value: '900111222',
      name: 'Ana Distribuciones',
      tax_id: '900111222',
      dv: '5',
      document_type: 'NIT',
      type_label: 'Proveedor',
      display: 'Ana Distribuciones · NIT 900111222-5',
      origins: ['Contabilidad', 'Proveedor'],
    });
    expect(Object.keys(found)).not.toEqual(expect.arrayContaining(['id']));
  });

  it('el mismo tercero en líneas y maestro sale una sola vez', async () => {
    const rows = await fromOrg(1, 'distribuciones');
    expect(rows).toHaveLength(1);
  });

  it('en tienda con fiscal_scope STORE el scope de Prisma acota las líneas (sin filtro extra)', async () => {
    const result = names(await fromStore(70, 'ana', 'STORE'));
    expect(result).toEqual(['Ana Con DV', 'Ana Contable', 'Ana Distribuciones', 'Ana Pérez', 'Ana Torres']);
  });

  it('menos de 2 letras → vacío, sin consultar', async () => {
    expect(await fromStore(70, 'a')).toEqual([]);
  });
});

describe('Tercero en filtros: NIT o nombre, nunca id', () => {
  it('normaliza el NIT y no confunde nombres con números', () => {
    expect(thirdPartyTaxDigits('900.123.456-7')).toBe('900123456');
    expect(thirdPartyTaxDigits('900123456')).toBe('900123456');
    expect(thirdPartyTaxDigits('ACME 2024')).toBe('');
    expect(thirdPartyLineWhere('ACME 2024')).toEqual({
      OR: [{ third_party_name: { contains: 'ACME 2024', mode: 'insensitive' } }],
    });
  });

  it('el tercero elegido se lee exacto por NIT (también guardado como NIT-DV) o por nombre', () => {
    expect(thirdPartyExactLineWhere('900123456')).toEqual({
      OR: [
        { third_party_tax_id: '900123456' },
        { third_party_tax_id: { startsWith: '900123456-' } },
        { third_party_tax_id: '900.123.456' },
        { third_party_tax_id: { startsWith: '900.123.456-' } },
      ],
    });
    expect(thirdPartyExactLineWhere('Beta Ltda')).toEqual({
      third_party_name: { equals: 'Beta Ltda', mode: 'insensitive' },
    });
  });
});

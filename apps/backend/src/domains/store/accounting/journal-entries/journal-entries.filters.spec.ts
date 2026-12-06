import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService } from './journal-entries.service';
import { OrgJournalEntriesService } from '../../../organization/accounting/journal-entries/journal-entries.service';

/**
 * FT2 · TT2.2 (RT2.1): filtros de la lista de asientos — fechas, tipo, estado,
 * tipo y número de documento origen (incluido «Sin documento origen»), cuenta
 * con subcuentas, tercero por NIT o nombre (nunca id), tienda y montos — igual
 * desde la tienda y desde la organización.
 *
 * El `where` que arma el servicio se evalúa contra un conjunto de asientos en
 * memoria, así que cada caso prueba qué asientos devuelve, no la forma del
 * objeto.
 */

const ACME = { third_party_name: 'ACME S.A.S.', third_party_tax_id: '900123456' };
const BETA = { third_party_name: 'Beta Ltda', third_party_tax_id: '800555111' };
// El mismo ACME, con el NIT guardado como se escribió a mano (P1 de la revisión).
const ACME_DV_DOTS = { third_party_name: 'ACME S.A.S.', third_party_tax_id: '900.123.456-7' };
const ACME_DOTS = { third_party_name: 'Acme SAS', third_party_tax_id: '900.123.456' };
const ACME_DV = { third_party_name: 'ACME', third_party_tax_id: '900123456-7' };
// NIT que contiene el de ACME como subcadena: nunca debe salir al elegir ACME.
const GAMMA = { third_party_name: 'Gamma SA', third_party_tax_id: '19001234560' };
// Terceros sin NIT: se eligen por su nombre exacto.
const ANA = { third_party_name: 'Ana' };
const ANA_TORRES = { third_party_name: 'Ana Torres' };
const account = (code: string) => ({ code });
// FV6 fix1 (P-FV6.2 = A): centro de costo de la línea, por código.
const VENTAS = { code: 'VEN', name: 'Ventas' };
const ln = (code: string, store_id: number | null, tp: Record<string, string> = {}) => ({
  account: account(code),
  store_id,
  third_party_name: null,
  third_party_tax_id: null,
  ...tp,
});
const entry = (over: Record<string, any>) => ({
  organization_id: 1,
  store_id: 70,
  status: 'posted',
  entry_type: 'auto_invoice',
  fiscal_period_id: 3,
  description: '',
  source_type: null,
  source_id: null,
  source_document_type: null,
  source_document_id: null,
  source_reference: null,
  reversal_of_entry_id: null,
  reversal_of_entry: null,
  ...over,
});

const ENTRIES = [
  // Factura nueva (M4): FE-1045 de ACME.
  entry({
    id: 1, entry_number: 'AS-1', entry_date: new Date('2026-02-10'), total_debit: 1000,
    source_document_type: 'invoice', source_document_id: 501, source_reference: 'FE-1045',
    accounting_entry_lines: [ln('130505', 70, ACME), ln('4135', 70, ACME)],
  }),
  // Manual en borrador con un proveedor.
  entry({
    id: 2, entry_number: 'AS-2', entry_date: new Date('2026-03-05'), total_debit: 300,
    status: 'draft', entry_type: 'manual',
    accounting_entry_lines: [ln('1105', 70), ln('2205', 70, BETA)],
  }),
  // Factura vieja: el origen se resuelve al leer (source_type del catálogo).
  entry({
    id: 3, entry_number: 'AS-3', entry_date: new Date('2026-04-01'), total_debit: 5000,
    source_type: 'invoice.validated', source_id: 600,
    accounting_entry_lines: [ln('13050501', 70, ACME_DV_DOTS), ln('4135', 70, ACME_DV_DOTS)],
  }),
  // Sin documento origen (no manual, sin tipo de origen).
  entry({
    id: 4, entry_number: 'AS-4', entry_date: new Date('2026-05-01'), total_debit: 50,
    entry_type: 'auto_expense',
    // FV6 fix1: la línea de gasto lleva centro de costo (Ventas); la de caja, no.
    accounting_entry_lines: [{ ...ln('5105', 70), cost_center: VENTAS }, ln('1105', 70)],
  }),
  // Otra tienda de la organización (solo para la organización).
  entry({
    id: 5, entry_number: 'AS-5', entry_date: new Date('2026-02-20'), total_debit: 800,
    store_id: 71,
    source_document_type: 'invoice', source_document_id: 700, source_reference: 'FE-1045',
    accounting_entry_lines: [ln('130505', 71, ACME_DOTS), ln('4135', 71, ACME_DOTS)],
  }),
  // Tienda 72 (FT2 fix1): NIT supercadena, nombres parecidos y cruces por línea.
  entry({
    id: 6, entry_number: 'AS-6', entry_date: new Date('2026-06-01'), total_debit: 60,
    store_id: 72, source_document_type: 'invoice', source_document_id: 906, source_reference: 'FE-9006',
    accounting_entry_lines: [ln('130505', 72, GAMMA), ln('4135', 72, GAMMA)],
  }),
  // La línea 1305 es de BETA; ACME está en 4135 (P2: cuenta + tercero cruzados).
  entry({
    id: 7, entry_number: 'AS-7', entry_date: new Date('2026-06-02'), total_debit: 70,
    store_id: 72, source_document_type: 'invoice', source_document_id: 907, source_reference: 'FE-9007',
    accounting_entry_lines: [ln('130505', 72, BETA), ln('4135', 72, ACME_DV)],
  }),
  entry({
    id: 8, entry_number: 'AS-8', entry_date: new Date('2026-06-03'), total_debit: 80,
    store_id: 72, source_document_type: 'invoice', source_document_id: 908, source_reference: 'FE-9008',
    accounting_entry_lines: [ln('1105', 72, ANA), ln('4135', 72)],
  }),
  entry({
    id: 9, entry_number: 'AS-9', entry_date: new Date('2026-06-04'), total_debit: 90,
    store_id: 72, source_document_type: 'invoice', source_document_id: 909, source_reference: 'FE-9009',
    accounting_entry_lines: [ln('1105', 72, ANA_TORRES), ln('4135', 72)],
  }),
  // Asiento de la tienda 72 cuya línea de BETA es de la tienda 73 (P2: tienda + tercero).
  entry({
    id: 10, entry_number: 'AS-10', entry_date: new Date('2026-06-05'), total_debit: 100,
    store_id: 72, source_document_type: 'invoice', source_document_id: 910, source_reference: 'FE-9010',
    accounting_entry_lines: [ln('1105', 72), ln('2205', 73, BETA)],
  }),
];

const INVOICES = [
  { id: 501, reference: 'FE-1045', store_id: 70 },
  { id: 600, reference: 'FE-2000', store_id: 70 },
  { id: 700, reference: 'FE-1045', store_id: 71 },
];

function fieldMatches(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date || typeof cond !== 'object') return value === cond;
  return Object.entries(cond).every(([op, arg]: [string, any]) => {
    const text = String(value ?? '').toLowerCase();
    switch (op) {
      case 'in': return arg.includes(value);
      case 'notIn': return value != null && !arg.includes(value);
      case 'not': return value !== arg;
      case 'startsWith': return value != null && String(value).startsWith(arg);
      case 'contains': return value != null && text.includes(String(arg).toLowerCase());
      case 'equals': return value != null && text === String(arg).toLowerCase();
      case 'gte': return value != null && value >= arg;
      case 'lte': return value != null && value <= arg;
      case 'lt': return value != null && value < arg;
      case 'mode': return true;
      default: throw new Error(`operador no soportado en el fake: ${op}`);
    }
  });
}

function matches(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'AND') return (cond as any[]).every((c) => matches(row, c));
    if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
    const value = row[key];
    if (Array.isArray(value)) {
      if (cond.some) return value.some((child) => matches(child, cond.some));
      throw new Error(`relación sin some: ${key}`);
    }
    if (cond && typeof cond === 'object' && 'is' in cond) {
      return value != null && matches(value, cond.is);
    }
    if (key === 'account' || key === 'entry') return matches(value, cond);
    if (key === 'cost_center') return value != null && matches(value, cond);
    return fieldMatches(value, cond);
  });
}

function prismaMock(scope_store: number | null) {
  const visible = ENTRIES.filter((e) => scope_store == null || e.store_id === scope_store);
  const findMany = jest.fn(async ({ where }: any) => visible.filter((e) => matches(e, where)));
  return {
    findMany,
    accounting_entries: {
      findMany,
      count: jest.fn(async ({ where }: any) => visible.filter((e) => matches(e, where)).length),
    },
    $queryRaw: jest.fn(async (q: any) => {
      if (q.sql.includes('FROM invoices i') && q.sql.includes('ILIKE')) {
        // [organization_id, store_id?, like, limit]
        const like = String(q.values.find((v: unknown) => typeof v === 'string' && v.includes('%')));
        const needle = like.replace(/%/g, '').toLowerCase();
        const store = q.sql.includes('d.store_id =') ? q.values[1] : null;
        return INVOICES.filter(
          (i) => i.reference.toLowerCase().includes(needle) && (store == null || i.store_id === store),
        ).map((i) => ({
          id: i.id, reference: i.reference, variant: 'sales_invoice', third_party_name: null,
          third_party_tax_id: null, document_date: null, organization_id: 1, store_id: i.store_id, link_id: i.id,
        }));
      }
      return [];
    }),
  } as any;
}

const STORE_CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN', user_id: 9 } as any;
const ORG_CTX = { organization_id: 1, app_type: 'ORG_ADMIN', user_id: 9 } as any;
const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') } as any;

async function storeList(query: Record<string, unknown>, store_id = 70): Promise<string[]> {
  const prisma = prismaMock(store_id);
  const service = new JournalEntriesService(prisma, fiscalScope);
  // Sin decoración: este spec mira qué asientos salen.
  (service as any).decorate = async (rows: any[]) => rows;
  const result = await RequestContextService.run({ ...STORE_CTX, store_id }, () =>
    service.findAll({ page: 1, limit: 50, ...query } as any),
  );
  return result.data.map((e: any) => e.entry_number).sort();
}

async function orgList(query: Record<string, unknown>): Promise<string[]> {
  const prisma = prismaMock(null);
  const orgScope = {
    requireOrgId: () => 1,
    assertStoreInOrg: jest.fn(async (id: number) => ({ id, name: `Tienda ${id}` })),
  } as any;
  const service = new OrgJournalEntriesService(prisma, orgScope, {} as any, {} as any, fiscalScope);
  (service as any).source_documents.decorateEntries = async (_db: unknown, _org: number, rows: any[]) => rows;
  // La tienda de la organización filtra por la tienda de la línea (F9).
  const result = await RequestContextService.run(ORG_CTX, () =>
    service.findAll({ page: 1, limit: 50, ...query } as any),
  );
  return result.data.map((e: any) => e.entry_number).sort();
}

describe('Filtros de asientos (FT2 · TT2.2, RT2.1)', () => {
  describe('desde la tienda', () => {
    it('sin filtros: todos los asientos de la tienda', async () => {
      expect(await storeList({})).toEqual(['AS-1', 'AS-2', 'AS-3', 'AS-4']);
    });

    it('tercero por NIT (con puntos y DV): solo asientos con una línea de ese NIT', async () => {
      expect(await storeList({ third_party: '900.123.456-7' })).toEqual(['AS-1', 'AS-3']);
      expect(await storeList({ third_party: '800555111' })).toEqual(['AS-2']);
    });

    it('tercero por NIT elegido: incluye el NIT guardado con puntos o DV y nunca un NIT que lo contiene', async () => {
      expect(await storeList({ third_party: '900123456' })).toEqual(['AS-1', 'AS-3']);
      expect(await storeList({ third_party: '900123456' }, 72)).toEqual(['AS-7']);
      expect(await storeList({ third_party: '19001234560' }, 72)).toEqual(['AS-6']);
    });

    it('tercero sin NIT: por su nombre exacto (sin distinguir mayúsculas), no por parte del nombre', async () => {
      expect(await storeList({ third_party: 'Ana' }, 72)).toEqual(['AS-8']);
      expect(await storeList({ third_party: 'ana torres' }, 72)).toEqual(['AS-9']);
    });

    it('cuenta + tercero se cruzan en la misma línea, como el libro auxiliar', async () => {
      // AS-7: la línea 1305 es de BETA y la de ACME está en 4135.
      expect(await storeList({ account_code: '1305', third_party: '900123456' }, 72)).toEqual([]);
      expect(await storeList({ account_code: '4135', third_party: '900123456' }, 72)).toEqual(['AS-7']);
      expect(await storeList({ account_code: '1305', third_party: '800555111' }, 72)).toEqual(['AS-7']);
    });

    it('FV6 fix1: centro de costo por su código (sin distinguir mayúsculas), en la misma línea que la cuenta', async () => {
      expect(await storeList({ cost_center: 'VEN' })).toEqual(['AS-4']);
      expect(await storeList({ cost_center: 'ven' })).toEqual(['AS-4']);
      expect(await storeList({ cost_center: 'ADM' })).toEqual([]);
      expect(await storeList({ cost_center: 'VEN', account_code: '5105' })).toEqual(['AS-4']);
      // La línea de caja 1105 no tiene centro: cuenta + centro no se cruzan.
      expect(await storeList({ cost_center: 'VEN', account_code: '1105' })).toEqual([]);
    });

    it('cuenta con subcuentas: 1305 trae 130505 y 13050501', async () => {
      expect(await storeList({ account_code: '1305' })).toEqual(['AS-1', 'AS-3']);
      expect(await storeList({ account_code: '130505' })).toEqual(['AS-1', 'AS-3']);
      expect(await storeList({ account_code: '13050501' })).toEqual(['AS-3']);
      expect(await storeList({ account_code: '1105' })).toEqual(['AS-2', 'AS-4']);
    });

    it('tipo de documento origen: factura nueva y vieja', async () => {
      expect(await storeList({ source_document_type: 'invoice' })).toEqual(['AS-1', 'AS-3']);
    });

    it('«Sin documento origen» y «Manual»', async () => {
      expect(await storeList({ source_status: 'without_source' })).toEqual(['AS-4']);
      expect(await storeList({ source_status: 'manual' })).toEqual(['AS-2']);
    });

    it('número de documento origen: el nuevo por su referencia y el viejo resuelto al leer', async () => {
      expect(await storeList({ source_document_type: 'invoice', source_document_number: 'FE-1045' })).toEqual(['AS-1']);
      expect(await storeList({ source_document_type: 'invoice', source_document_number: 'fe-2000' })).toEqual(['AS-3']);
      // Sin tipo solo se busca en la referencia guardada.
      expect(await storeList({ source_document_number: '1045' })).toEqual(['AS-1']);
    });

    it('fechas: desde, hasta (sin desde) y rango', async () => {
      expect(await storeList({ date_from: '2026-03-01' })).toEqual(['AS-2', 'AS-3', 'AS-4']);
      expect(await storeList({ date_to: '2026-03-05' })).toEqual(['AS-1', 'AS-2']);
      expect(await storeList({ date_from: '2026-03-01', date_to: '2026-04-30' })).toEqual(['AS-2', 'AS-3']);
    });

    it('tipo y estado', async () => {
      expect(await storeList({ entry_type: 'manual' })).toEqual(['AS-2']);
      expect(await storeList({ status: 'draft' })).toEqual(['AS-2']);
    });

    it('rango de montos sobre el total del asiento', async () => {
      expect(await storeList({ amount_min: 300, amount_max: 1000 })).toEqual(['AS-1', 'AS-2']);
    });

    it('combinados: tercero + cuenta + fechas + tipo de documento', async () => {
      expect(
        await storeList({
          third_party: '900123456',
          account_code: '1305',
          source_document_type: 'invoice',
          date_from: '2026-03-01',
        }),
      ).toEqual(['AS-3']);
      expect(await storeList({ third_party: '800555111', source_status: 'without_source' })).toEqual([]);
    });
  });

  describe('desde la organización', () => {
    it('FV6 fix1: el centro de costo también filtra desde la organización', async () => {
      expect(await orgList({ cost_center: 'VEN' })).toEqual(['AS-4']);
    });

    it('los mismos filtros, sobre todas las tiendas', async () => {
      expect(await orgList({ third_party: '900123456' })).toEqual(['AS-1', 'AS-3', 'AS-5', 'AS-7']);
      expect(await orgList({ account_code: '1305', date_to: '2026-02-28' })).toEqual(['AS-1', 'AS-5']);
      expect(await orgList({ source_status: 'without_source' })).toEqual(['AS-4']);
      expect(await orgList({ source_document_type: 'invoice', source_document_number: 'FE-1045' })).toEqual(['AS-1', 'AS-5']);
    });

    it('tienda + tercero + número: solo los de esa tienda', async () => {
      expect(await orgList({ store_id: 71, third_party: '900123456' })).toEqual(['AS-5']);
      expect(
        await orgList({ store_id: 70, source_document_type: 'invoice', source_document_number: 'FE-1045' }),
      ).toEqual(['AS-1']);
    });

    it('tienda + tercero + cuenta se cruzan en la misma línea', async () => {
      // AS-10 es de la tienda 72, pero su línea de BETA es de la tienda 73.
      expect(await orgList({ store_id: 72, third_party: '800555111' })).toEqual(['AS-7']);
      expect(await orgList({ store_id: 73, third_party: '800555111' })).toEqual(['AS-10']);
      expect(await orgList({ store_id: 72, account_code: '1305', third_party: '900123456' })).toEqual([]);
      expect(await orgList({ account_code: '4135', third_party: '900123456' })).toEqual(['AS-1', 'AS-3', 'AS-5', 'AS-7']);
    });
  });
});

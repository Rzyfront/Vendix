/**
 * Libro de prueba en memoria para los specs de FF2 (TF2.1-TF2.3).
 *
 * `createFakeExogenousDb()` imita las consultas que hacen el motor, las
 * validaciones y `ExogenousConfigService.getConfig` (findMany/findFirst/
 * groupBy con filtros de igualdad, `in`, rangos, `startsWith`, `OR` y
 * relaciones anidadas). Cualquier escritura lanza y queda registrada, y
 * `hashExogenousTables()` resume las tablas de exógena para comparar
 * antes/después.
 */
import { createHash } from 'crypto';
import { computeNitDv } from '@common/utils/nit.util';

type Row = Record<string, any>;

const isPlainObject = (v: unknown): v is Row =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

const OPERATORS = ['in', 'gte', 'lt', 'lte', 'gt', 'startsWith', 'not'];

function matchValue(value: any, cond: any): boolean {
  if (isPlainObject(cond) && Object.keys(cond).some((k) => OPERATORS.includes(k))) {
    if ('in' in cond && !cond.in.includes(value)) return false;
    if ('gte' in cond && !(value >= cond.gte)) return false;
    if ('gt' in cond && !(value > cond.gt)) return false;
    if ('lt' in cond && !(value < cond.lt)) return false;
    if ('lte' in cond && !(value <= cond.lte)) return false;
    if ('startsWith' in cond && !(typeof value === 'string' && value.startsWith(cond.startsWith))) return false;
    if ('not' in cond && value === cond.not) return false;
    return true;
  }
  if (isPlainObject(cond)) {
    return isPlainObject(value) && matchWhere(value, cond);
  }
  return value === cond;
}

export function matchWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matchWhere(row, w));
    if (key === 'AND') return (cond as Row[]).every((w) => matchWhere(row, w));
    return matchValue(row[key], cond);
  });
}

export const WRITE_METHODS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
];

export interface FakeDb {
  tables: Record<string, Row[]>;
  writes: string[];
  client: any;
}

export function createFakeExogenousDb(tables: Record<string, Row[]>): FakeDb {
  const writes: string[] = [];
  const delegate = (name: string) => {
    const rows = () => tables[name] ?? [];
    const api: Row = {
      findMany: jest.fn(async (args: Row = {}) => rows().filter((r) => matchWhere(r, args.where))),
      findFirst: jest.fn(async (args: Row = {}) => rows().find((r) => matchWhere(r, args.where)) ?? null),
      groupBy: jest.fn(async (args: Row) => {
        const groups = new Map<string, Row>();
        for (const r of rows().filter((x) => matchWhere(x, args.where))) {
          const key = args.by.map((b: string) => r[b]).join('|');
          const g = groups.get(key) ?? {
            ...Object.fromEntries(args.by.map((b: string) => [b, r[b]])),
            _sum: Object.fromEntries(Object.keys(args._sum).map((k) => [k, 0])),
          };
          for (const k of Object.keys(args._sum)) g._sum[k] += Number(r[k] ?? 0);
          groups.set(key, g);
        }
        return [...groups.values()];
      }),
    };
    for (const method of WRITE_METHODS) {
      api[method] = jest.fn(async () => {
        writes.push(`${name}.${method}`);
        throw new Error(`write attempted: ${name}.${method}`);
      });
    }
    return api;
  };
  const cache = new Map<string, Row>();
  const client = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === '$transaction' || prop === '$executeRaw' || prop === '$executeRawUnsafe') {
          return jest.fn(async () => {
            writes.push(prop);
            throw new Error(`write attempted: ${prop}`);
          });
        }
        if (prop === 'withoutScope') {
          return () => {
            throw new Error('withoutScope() is not allowed in the exogenous engine');
          };
        }
        if (prop === 'then') return undefined;
        if (!cache.has(prop)) cache.set(prop, delegate(prop));
        return cache.get(prop);
      },
    },
  );
  return { tables, writes, client };
}

/** Hash estable de las tablas de exógena (sin relaciones circulares). */
export function hashExogenousTables(tables: Record<string, Row[]>): string {
  const names = Object.keys(tables).filter((n) => n.startsWith('exogenous_')).sort();
  const plain = names.map((n) => [
    n,
    tables[n].map((row) =>
      Object.fromEntries(
        Object.entries(row)
          .filter(([, v]) => !isPlainObject(v) && !Array.isArray(v))
          .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
      ),
    ),
  ]);
  return createHash('sha256').update(JSON.stringify(plain)).digest('hex');
}

// ── Libro de prueba ─────────────────────────────────────────────────────────

export const ORG = 1;
export const ENTITY = 10;
export const OTHER_ENTITY = 11;
export const OTHER_ORG = 2;
export const OTHER_ORG_ENTITY = 20;

/** Tercero A: proveedor con NIT y dirección. */
export const NIT_A = '900123456';
/** Tercero B: cliente con cédula y sin dirección. */
export const NIT_B = '1020304050';
export const NIT_C = '79000001';
export const NIT_D = '79000002';
export const EMPLOYEE_DOC = '1010101010';

export interface LedgerOptions {
  /** Línea extra sin tercero en 511025 (provoca descuadre). */
  line_without_third_party?: number;
  /** Movimiento en 5115 (cuenta sin asignar). */
  unassigned_5115?: number;
  /** Reglas de 1001 (por defecto las del caso base). */
  rules?: Row[];
  /** Conceptos de la plantilla 1001 (por defecto 5001 y 5002). */
  concepts?: Row[];
  /** Cómo mide el tope la configuración (sin valor: columna ausente, como antes de EXO-T0). */
  minor_amount_basis?: 'total_tercero' | 'por_columna';
}

export function buildLedger(options: LedgerOptions = {}): Record<string, Row[]> {
  const account = (id: number, code: string, name: string, nature: 'debit' | 'credit', organization_id = ORG) => ({
    id,
    organization_id,
    code,
    name,
    nature,
  });
  const accounts = [
    account(1, '511025', 'Honorarios asesoría jurídica', 'debit'),
    account(2, '511095', 'Otros honorarios', 'debit'),
    account(3, '236515', 'Retención en la fuente por honorarios', 'credit'),
    account(4, '5115', 'Impuestos', 'debit'),
    account(5, '413595', 'Ventas de otros productos', 'credit'),
    account(91, '511025', 'Honorarios (otra organización)', 'debit', OTHER_ORG),
  ];
  const acc = (id: number) => accounts.find((a) => a.id === id)!;

  let entry_seq = 0;
  let line_seq = 0;
  const entries: Row[] = [];
  const lines: Row[] = [];
  const entry = (opts: {
    date: string;
    org?: number;
    entity?: number;
    status?: string;
    reference?: string;
    doc_type?: string;
    lines: Array<{
      account: number;
      debit?: number;
      credit?: number;
      nit?: string | null;
      name?: string;
      doc?: string | null;
      dv?: string | null;
      type?: string | null;
      party_id?: number | null;
      cost_center?: { code: string; name: string } | null;
    }>;
  }) => {
    const e = {
      id: ++entry_seq,
      organization_id: opts.org ?? ORG,
      accounting_entity_id: opts.entity ?? ENTITY,
      status: opts.status ?? 'posted',
      entry_number: `CE-${String(entry_seq).padStart(4, '0')}`,
      entry_date: new Date(`${opts.date}T12:00:00.000Z`),
      description: `Asiento ${entry_seq}`,
      source_document_type: opts.doc_type ?? 'expense',
      source_reference: opts.reference ?? `GA-${entry_seq}`,
    };
    entries.push(e);
    for (const l of opts.lines) {
      const id = ++line_seq;
      lines.push({
        id,
        entry_id: e.id,
        account_id: l.account,
        description: null,
        debit_amount: l.debit ?? 0,
        credit_amount: l.credit ?? 0,
        third_party_tax_id: l.nit ?? null,
        third_party_name: l.name ?? null,
        third_party_document_type: l.doc ?? null,
        third_party_dv: l.dv ?? null,
        third_party_type: l.type ?? null,
        third_party_id: l.party_id ?? null,
        cost_center: l.cost_center ?? null,
        entry: e,
        account: acc(l.account),
      });
    }
  };

  const A = { nit: NIT_A, name: 'Asesores Andinos SAS', doc: '31', dv: computeNitDv(NIT_A), type: 'supplier', party_id: 301 };
  const B = { nit: NIT_B, name: 'Beatriz Bernal', doc: '13', type: 'customer', party_id: 501 };

  // Tercero A: honorarios 1.000.000 y retención 110.000.
  entry({ date: '2026-03-01', reference: 'GA-1001', lines: [
    { account: 1, debit: 1_000_000, ...A, cost_center: { code: 'ADM', name: 'Administrativo' } },
    { account: 3, credit: 110_000, ...A },
  ] });
  // Tercero B: honorarios 500.000.
  entry({ date: '2026-04-01', lines: [{ account: 1, debit: 500_000, ...B }] });
  // Excluido (511095): no entra a 5002.
  entry({ date: '2026-05-01', lines: [{ account: 2, debit: 300_000, ...A }] });
  // Cuantías menores (tope 100.000): C 60.000 y D 40.000 → NIT genérico.
  entry({ date: '2026-06-01', lines: [
    { account: 1, debit: 60_000, nit: NIT_C, name: 'Carlos Cuervo', doc: '13' },
    { account: 1, debit: 40_000, nit: NIT_D, name: 'Diana Díaz', doc: '13' },
  ] });
  // No cuentan: borrador, otro año, otra entidad, otra organización.
  entry({ date: '2026-07-01', status: 'draft', lines: [{ account: 1, debit: 999, ...A }] });
  entry({ date: '2025-12-31', lines: [{ account: 1, debit: 777, ...A }] });
  entry({ date: '2026-07-02', entity: OTHER_ENTITY, lines: [{ account: 1, debit: 5_000_000, ...A }] });
  entry({ date: '2026-07-03', org: OTHER_ORG, entity: OTHER_ORG_ENTITY, lines: [{ account: 91, debit: 7_000_000, ...A }] });

  if (options.line_without_third_party) {
    entry({ date: '2026-08-01', lines: [{ account: 1, debit: options.line_without_third_party }] });
  }
  if (options.unassigned_5115) {
    entry({ date: '2026-09-01', lines: [{ account: 4, debit: options.unassigned_5115, ...A }] });
  }

  const concepts = options.concepts ?? [
    { concept_code: '5001', name: 'Salarios, prestaciones sociales y demás pagos laborales', default_source: 'ACCOUNTING', alternative_source: 'PAYROLL', default_rules: [], sort_order: 0 },
    { concept_code: '5002', name: 'Honorarios', default_source: 'ACCOUNTING', alternative_source: null, default_rules: [], sort_order: 1 },
  ];
  const template = {
    id: 100,
    fiscal_year: 2026,
    format_code: '1001',
    version: 1,
    format_version: '10',
    name: 'Pagos o abonos en cuenta y retenciones practicadas',
    dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
    columns: [
      { code: 'pago_deducible', name: 'Pago o abono en cuenta deducible' },
      { code: 'ret_renta', name: 'Retención en la fuente practicada en renta' },
    ],
    minor_amount_threshold: '100000.00',
    generic_nit: '222222222',
    is_system: true,
    concepts,
  };
  const config = (id: number, organization_id: number, accounting_entity_id: number) => ({
    id,
    organization_id,
    accounting_entity_id,
    fiscal_year: 2026,
    format_code: '1001',
    template_id: 100,
    version: 3,
    ...(options.minor_amount_basis ? { minor_amount_basis: options.minor_amount_basis } : {}),
    template,
  });
  const configs = [config(200, ORG, ENTITY), config(201, ORG, OTHER_ENTITY)];
  const rule = (r: Row, i: number, config_id = 200) => ({
    id: 1000 + i + config_id * 10,
    config_id,
    source: 'ACCOUNTING',
    match_type: 'PREFIX',
    exclude: false,
    movement: null,
    source_field: null,
    account_pattern: null,
    sort_order: i,
    ...r,
    config: configs.find((c) => c.id === config_id),
  });
  const base_rules = options.rules ?? [
    { concept_code: '5001', column_code: 'pago_deducible', source: 'PAYROLL', source_field: 'total_earnings' },
    { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5110', movement: 'DEBIT' },
    { concept_code: '5002', column_code: 'pago_deducible', account_pattern: '511095', exclude: true, movement: 'DEBIT' },
    { concept_code: '5002', column_code: 'ret_renta', account_pattern: '236515', movement: 'CREDIT' },
  ];
  const rules = [
    ...base_rules.map((r, i) => rule(r, i)),
    // La otra entidad excluye todo 5110: si se mezclara, cambiaría el cálculo.
    rule({ concept_code: '5002', column_code: 'pago_deducible', account_pattern: '5', movement: 'CREDIT' }, 99, 201),
  ];

  const employee = (id: number, document_number: string, first_name: string, address: string | null) => ({
    id,
    organization_id: ORG,
    first_name,
    last_name: 'Empleado',
    document_type: 'CC',
    document_number,
    address,
    city_code: address ? '11001' : null,
  });
  const employees = [employee(700, EMPLOYEE_DOC, 'Elena', 'Calle 1 # 2-3'), employee(701, '2020202020', 'Otro', 'Calle 9')];
  const run = (id: number, accounting_entity_id: number, status: string) => ({
    id,
    organization_id: ORG,
    accounting_entity_id,
    payroll_number: `NOM-${id}`,
    status,
    period_start: new Date('2026-02-01T00:00:00.000Z'),
    period_end: new Date('2026-02-28T00:00:00.000Z'),
  });
  const runs = [run(800, ENTITY, 'paid'), run(801, OTHER_ENTITY, 'paid'), run(802, ENTITY, 'draft')];
  const item = (id: number, run_id: number, employee_id: number, total_earnings: number) => ({
    id,
    accounting_entity_id: runs.find((r) => r.id === run_id)!.accounting_entity_id,
    dian_status: 'not_applicable',
    base_salary: total_earnings,
    total_earnings,
    total_deductions: 0,
    total_employer_costs: 0,
    net_pay: total_earnings,
    deductions: { health: 80_000, pension: 80_000 },
    employee: employees.find((e) => e.id === employee_id),
    payroll_run: runs.find((r) => r.id === run_id),
  });

  return {
    accounting_entry_lines: lines,
    chart_of_accounts: accounts,
    exogenous_configs: configs,
    exogenous_config_rules: rules,
    exogenous_format_templates: [template],
    exogenous_concept_templates: concepts,
    exogenous_config_audit: [{ id: 1, config_id: 200, action: 'CREATE_FROM_TEMPLATE', config_version: 1 }],
    exogenous_reports: [{ id: 1, organization_id: ORG, fiscal_year: 2025, format_code: '1001', status: 'generated', generation_number: null }],
    exogenous_report_lines: [{ id: 1, report_id: 1, third_party_nit: NIT_A, concept_code: '5002', payment_amount: 1 }],
    payroll_items: [item(900, 800, 700, 2_000_000), item(901, 801, 701, 9_000_000), item(902, 802, 700, 3_000_000)],
    suppliers: [
      { id: 301, organization_id: ORG, tax_id: NIT_A, addresses: { address_line1: 'Carrera 7 # 10-20', municipality_code: '11001' } },
    ],
    addresses: [],
    employees,
    users: [],
  };
}

export const CTX = { organization_id: ORG, accounting_entity_id: ENTITY, user_id: 5 };

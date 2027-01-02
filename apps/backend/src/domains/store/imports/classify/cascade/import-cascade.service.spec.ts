import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import { INVENTORY_ADJUSTMENT_IMPORT_FIELDS } from '../../adapters/inventory-adjustments.import-target';
import { MENU_ITEMS_IMPORT_FIELDS } from '../../adapters/menu-items-import-target.adapter';
import { PRODUCTS_IMPORT_FIELDS } from '../../adapters/products-import-target.adapter';
import { SERVICES_IMPORT_FIELDS } from '../../adapters/services-import-target.adapter';
import { IMPORT_CLASSIFIER_PROFILE } from '../../ai/import-ai.constants';
import { ImportClassifierQuotaService } from '../../ai/import-classifier-quota.service';
import { IMPORT_DEFERRED_KINDS, type ImportDeferredKind, type ImportDeferredKindEntry } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { isClassifierSafeText } from '../masker';
import { MappingCacheService } from '../mapping-cache.service';
import { cascadeCanConfirm, cascadeConfirmableTables } from './can-confirm';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { IMPORT_CASCADE_MAX_K_CALLS, cascadeTableRef } from './cascade.types';
import { formatDoubts, formatOpForChoice } from './format-ops';
import { ImportCascadeService } from './import-cascade.service';
import { historyEvidence } from './signatures';
import { ImportSourceProfileRegistry } from './source-profiles';
import {
  CascadeTargetCatalog,
  RegistryCascadeTargetCatalog,
  StaticCascadeTargetCatalog,
  defaultMovementImpact,
  type CascadeTargetSpec,
} from './target-catalog';
import { IMPORT_CASCADE_NOTICES, IMPORT_UNSUPPORTED_LABELS } from './target-labels';

/**
 * u2-02 · Cascade R → C → K → L → U (plan §3.3). The K level runs through
 * the REAL `ClassifierClientService` (Decisions adapter, fake HTTP) and the
 * REAL `ImportClassifierQuotaService` (fake pool / Redis), so the specs
 * also prove that every text of the call is app-safe (§3.4 rule 9: an
 * unsafe text would refuse the call without I/O) and the exact charge.
 */

const normalizer = new TableNormalizer({ today: '2026-12-13' });

function sheet(id: string, rows: string[][], extra: Partial<CascadeTableInput> = {}): CascadeTableInput {
  const [table] = normalizer.normalize({ table_key: id, locator: id, rows });
  return { table_id: id, source_id: 1, table_key: id, locator: id, format: 'sheet', table, ...extra };
}

const INVENTORY_SPEC: CascadeTargetSpec = {
  key: 'inventory_adjustments',
  fields: [
    { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku', 'codigo', 'referencia'] },
    { key: 'quantity', label: 'Cantidad', type: 'number', required: true, synonyms: ['cantidad', 'existencias', 'stock', 'unidades'] },
    { key: 'location', label: 'Bodega', type: 'string', required: false, synonyms: ['bodega', 'ubicacion'] },
  ],
  required_groups: [['sku'], ['quantity']],
  movements: ['initial_stock', 'stock_count', 'stock_adjustment'],
  impact: defaultMovementImpact,
};

const BANK_SPEC: CascadeTargetSpec = {
  key: 'bank_statement',
  fields: [
    { key: 'date', label: 'Fecha', type: 'date', required: true, synonyms: ['fecha'] },
    { key: 'amount', label: 'Valor', type: 'money', required: true, synonyms: ['valor'] },
  ],
  required_groups: [['date'], ['amount']],
  movements: ['bank_statement'],
  impact: defaultMovementImpact,
};

function catalog(extra: CascadeTargetSpec[] = []): StaticCascadeTargetCatalog {
  return new StaticCascadeTargetCatalog([...new RegistryCascadeTargetCatalog().list(), INVENTORY_SPEC, ...extra]);
}

type Answer = { choice: string; confidence?: number };
type Responder = (id: string, criteria: Record<string, string>) => Answer | undefined;

interface Harness {
  service: ImportCascadeService;
  http: jest.Mock;
  pool: { check: jest.Mock; consume: jest.Mock };
  cachePrisma: ReturnType<typeof memoryCachePrisma>;
  bodies: () => { state: string; questions: Record<string, { instructions: string; criteria: Record<string, string> }> }[];
}

function memoryCachePrisma() {
  const rows: Record<string, any>[] = [];
  let id = 0;
  const match = (row: Record<string, any>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    rows,
    import_mapping_cache: {
      findFirst: jest.fn(async ({ where }) => rows.find((r) => match(r, where)) ?? null),
      findMany: jest.fn(async ({ where, take }) =>
        rows
          .filter((r) => match(r, where))
          .sort((a, b) => b.last_used_at.getTime() - a.last_used_at.getTime())
          .slice(0, take),
      ),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = rows.filter((r) => match(r, where));
        for (const row of hit)
          for (const [k, v] of Object.entries(data as Record<string, any>))
            row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
        return { count: hit.length };
      }),
      create: jest.fn(async ({ data }) => {
        const row = { id: ++id, hits: 0, created_at: new Date(), ...data };
        rows.push(row);
        return row;
      }),
    },
  };
}

const USAGE = { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 };

function harness(
  options: {
    respond?: Responder;
    httpStatus?: number;
    paused?: boolean;
    deferredKinds?: Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>;
    extraSpecs?: CascadeTargetSpec[];
    catalog?: CascadeTargetCatalog;
    cachePrisma?: ReturnType<typeof memoryCachePrisma>;
    profiles?: ImportSourceProfileRegistry;
    usage?: typeof USAGE;
    /** Calls (0-based) whose body is not JSON: `invalid_response`. */
    invalidCalls?: number[];
  } = {},
): Harness {
  let callIndex = 0;
  const http = jest.fn(async (_url: string, init: { body: string }) => {
    if (options.httpStatus && options.httpStatus !== 200) return { status: options.httpStatus, json: async () => ({}) };
    if (options.invalidCalls?.includes(callIndex++))
      return { status: 200, json: async () => { throw new SyntaxError('not json'); } };
    const body = JSON.parse(init.body);
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries(body.questions as Record<string, { criteria: Record<string, string> }>)) {
      const a = options.respond?.(id, q.criteria);
      if (a) answers[id] = { type: 'choice', choice: a.choice, confidence: a.confidence ?? 0.9 };
    }
    return { status: 200, json: async () => ({ answers, usage: options.usage ?? USAGE }) };
  });
  const appRow = {
    key: 'import_classifier',
    is_active: true,
    rate_limit: { max_calls_per_turn: 10 },
    retry_config: { max_retries: 0 },
    metadata: { timeout_ms: 1000, total_timeout_ms: 5000 },
    config: { provider: 'openrouter', model_id: 'typesafe/classifier-1', base_url: null, api_key_ref: 'sk-spec', is_active: true },
  };
  const prisma = { ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(appRow) } };
  const classifier = new ClassifierClientService(prisma as any, undefined, http as any);
  const pool = {
    check: jest.fn(async () =>
      options.paused
        ? { allowed: false, source: 'plan', blockedBy: { key: 'month', tokens_cap: 0, resets_at: null } }
        : { allowed: true, source: 'plan', blockedBy: null },
    ),
    consume: jest.fn(async () => undefined),
  };
  const redis = { eval: jest.fn().mockResolvedValue(1) };
  const quota = new ImportClassifierQuotaService(
    redis as any,
    { ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(null) } } as any,
    pool as any,
  );
  const cachePrisma = options.cachePrisma ?? memoryCachePrisma();
  const cache = new MappingCacheService(cachePrisma as any);
  const service = new ImportCascadeService(
    options.catalog ?? catalog(options.extraSpecs),
    classifier,
    quota,
    cache,
    options.profiles,
    options.deferredKinds ?? {},
  );
  return {
    service,
    http,
    pool,
    cachePrisma,
    bodies: () => http.mock.calls.map(([, init]) => JSON.parse(init.body)),
  };
}

const RUN = {
  run_id: 7,
  run_public_id: 'run7',
  revision: 3,
  attempt: 1,
  store_id: 11,
  organization_id: 5,
  user_id: 2,
};

const PRODUCT_TEMPLATE = [
  ['Nombre', 'Sku', 'Precio', 'Costo'],
  ['Camiseta básica', 'CAM-001', '25000', '12000'],
  ['Pantalón dril', 'PAN-002', '60000', '30000'],
];

const CUSTOMERS = [
  ['Nombres', 'Apellidos', 'Cédula', 'Correo', 'Teléfono'],
  ['Juan', 'Pérez', '1020304050', 'juan@correo.co', '3001234567'],
  ['Ana', 'Gómez', '52987654', 'ana@correo.co', '3109876543'],
];

/** Headers R cannot decide alone (no synonym of any target). */
const ODD_PRODUCTS = [
  ['Desc art', 'Ref int', 'Vlr pub'],
  ['Camiseta básica', 'CAM-001', '25000'],
  ['Pantalón dril', 'PAN-002', '60000'],
];
const oddResponder: Responder = (id) =>
  id === 'target'
    ? { choice: 'products', confidence: 0.92 }
    : id === 'col_0'
      ? { choice: 'name' }
      : id === 'col_1'
        ? { choice: 'sku' }
        : id === 'col_2'
          ? { choice: 'base_price' }
          : undefined;

function table(result: { tables: CascadeTableResult[] }, id: string): CascadeTableResult {
  const t = result.tables.find((x) => x.table_id === id);
  if (!t) throw new Error(`no table ${id}`);
  return t;
}

describe('ImportCascadeService · nivel R (reglas)', () => {
  it('plantilla de Vendix → productos por regla, 0 llamadas de IA y se puede confirmar', async () => {
    const h = harness();
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', PRODUCT_TEMPLATE)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(t.source_system).toBe('vendix_template');
    expect(t.column_map.map((c) => c.field)).toEqual(['name', 'sku', 'base_price', 'cost_price']);
    expect(t.column_map.every((c) => c.decided_by === 'rule')).toBe(true);
    expect(t.decisions).toEqual([]);
    expect(result.k).toEqual({ calls: 0, tokens: 0, estimated: false });
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('perfil de sistema de origen registrado (u2-12) → decide sin IA y deja lo desconocido a C/K', async () => {
    const profiles = new ImportSourceProfileRegistry();
    profiles.registerSourceProfile({
      system: 'siigo',
      version: '2024.1',
      label: 'Siigo',
      sheets: [
        {
          target: 'products',
          required_headers: ['Código producto', 'Nombre producto'],
          columns: { 'Código producto': 'sku', 'Nombre producto': 'name' },
        },
      ],
    });
    const h = harness({ profiles });
    const result = await h.service.classify({
      ...RUN,
      ai_disabled: true,
      tables: [sheet('s1', [['Código producto', 'Nombre producto', 'Línea X'], ['P1', 'Arroz', 'A'], ['P2', 'Frijol', 'B']])],
    });
    const t = table(result, 's1');
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(t.source_system).toBe('siigo');
    expect(t.notices).toContainEqual({
      key: IMPORT_CASCADE_NOTICES.sourceSystemDetected,
      params: { system: 'Siigo', target: 'Productos' },
    });
    expect(t.column_map.slice(0, 2).map((c) => c.field)).toEqual(['sku', 'name']);
    // The column the profile does not know is U without AI (D20).
    expect(t.decisions).toContainEqual(
      expect.objectContaining({ kind: 'column', column: 'Línea X', status: 'open', suggested: null }),
    );
    expect(h.http).not.toHaveBeenCalled();
  });

  it('una lista «Nombre · Sku · Precio» es Productos; con «Menú»/«Sección» es menú y con «Servicio»/«Duración» es servicios', async () => {
    const h = harness({ paused: true });
    const plain = [['Nombre', 'Sku', 'Precio'], ['Arroz', 'A1', '3000'], ['Frijol', 'F1', '5000']];
    const menu = [['Menú', 'Sección', 'Plato', 'Precio'], ['Almuerzo', 'Sopas', 'Ajiaco', '18000'], ['Almuerzo', 'Carnes', 'Sobrebarriga', '25000']];
    const services = [['Servicio', 'Duración minutos', 'Precio'], ['Corte de cabello', '30', '25000'], ['Manicure', '45', '30000']];
    const result = await h.service.classify({
      ...RUN,
      tables: [sheet('s1', plain), sheet('s2', menu), sheet('s3', services)],
    });
    expect(table(result, 's1').target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(table(result, 's2').target).toMatchObject({ key: 'menu_items', decided_by: 'rule' });
    expect(table(result, 's3').target).toMatchObject({ key: 'services', decided_by: 'rule' });
    expect(h.http).not.toHaveBeenCalled();
  });

  it('una columna incidental que parece firma (Segmento, Centro de costos, Pedido mínimo, Requiere serial) no saca la tabla de su módulo', async () => {
    const h = harness({
      paused: true,
      deferredKinds: {
        crm_segment_members: { label_key: 'imports.deferred.crm_segment_members', route: '/admin/crm', phase: 'O5' },
        document_lines: { label_key: 'imports.deferred.document_lines', route: '/admin/purchases', phase: 'O5' },
        serial_numbers: { label_key: 'imports.deferred.serial_numbers', route: '/admin/products', phase: 'O5' },
      },
    });
    const customers = [[...CUSTOMERS[0], 'Segmento'], [...CUSTOMERS[1], 'VIP'], [...CUSTOMERS[2], 'Regular']];
    const employees = [
      ['Nombre', 'Cédula', 'Salario', 'Centro de costos', 'Fecha ingreso'],
      ['Juan Pérez', '1020304050', '1500000', 'Ventas', '2026-01-10'],
      ['Ana Gómez', '52987654', '1800000', 'Bodega', '2026-02-01'],
    ];
    const distributor = [
      ['Nombre', 'Sku', 'Precio', 'Pedido mínimo', 'Unidades por caja'],
      ['Arroz', 'A1', '3000', '10', '24'],
      ['Frijol', 'F1', '5000', '5', '12'],
    ];
    const serial = [['Nombre', 'Sku', 'Precio', 'Requiere serial'], ['Celular', 'C1', '900000', 'Sí'], ['Funda', 'F1', '20000', 'No']];
    const result = await h.service.classify({
      ...RUN,
      tables: [sheet('s1', customers), sheet('s2', employees), sheet('s3', distributor), sheet('s4', serial)],
    });
    expect(result.tables.map((t) => [t.table_id, t.status, t.deferred_kind ?? null])).toEqual([
      ['s1', 'classified', null],
      ['s2', 'classified', null],
      ['s3', 'classified', null],
      ['s4', 'classified', null],
    ]);
    expect(table(result, 's1').target.key).toBe('customers');
    expect(table(result, 's2').target.key).toBe('employees');
    expect(table(result, 's4').target.key).toBe('products');
    // «Pedido mínimo» / «Unidades por caja» also fit other targets: R leaves
    // the tie to K / U, but the table stays loadable (never deferred).
    expect(['products', null]).toContain(table(result, 's3').target.key);
  });

  /** La unidad de cada fila va con su cantidad; nunca es una talla ni un tipo de producto (u5-55). */
  describe('la columna de la unidad en una lista de productos', () => {
    const list = (title: string, ...units: string[]) => [
      ['Código', 'Producto', title, 'Cantidad', 'Costo', 'Precio'],
      ...units.map((unit, i) => [`A${i}`, `Queso ${i}`, unit, '12', '21000', '32000']),
    ];
    const columnOf = async (title: string, ...units: string[]) => {
      const h = harness({ paused: true });
      const t = table(await h.service.classify({ ...RUN, tables: [sheet('s1', list(title, ...units))] }), 's1');
      expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule' });
      return { field: t.column_map.find((c) => c.column === title)?.field ?? null, asked: t.decisions.some((d) => d.kind === 'column' && d.column === title) };
    };

    it.each(['Unidad de medida', 'Unidad medida', 'Und medida', 'U. de medida', 'Unidad de medida (UM)', 'Tipo de unidad', 'Unidad', 'U.M.', 'Medida'])('«%s» con kg y und: ni campo ni pregunta', async (title) => {
      expect(await columnOf(title, 'kg', 'und', 'Rollo')).toEqual({ field: null, asked: false });
    });

    it('«Medida» con el código y el nombre de la unidad tampoco es talla (u5-55)', async () => {
      expect(await columnOf('Medida', 'Kilogramo (kg)', 'KG - Kilogramo', 'KGM')).toEqual({ field: null, asked: false });
    });

    it('«Unidad de medida» con los códigos de la DIAN tampoco es talla', async () => {
      expect((await columnOf('Unidad de medida', '94', 'KGM')).field).toBeNull();
    });

    it.each([
      ['Medida', ['40x60', '50x70']],
      ['Medida', ['M', 'L']],
      ['Medida', ['S', 'M', 'XL']],
      ['Medida', ['500 g', '1 kg']],
      ['Talla', ['M', 'L']],
    ])('«%s» con %j sigue siendo la talla', async (title, cells) => {
      expect((await columnOf(title, ...cells)).field).toBe('variant_size');
    });

    it('«Talla» se lee aunque el archivo traiga «Medida» con la unidad', async () => {
      const h = harness({ paused: true });
      const rows = [['Código', 'Producto', 'Talla', 'Medida', 'Precio'], ['A1', 'Camisa', 'M', 'und', '32000'], ['A2', 'Camisa', 'L', 'und', '32000']];
      const t = table(await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] }), 's1');
      expect(t.column_map.map((c) => c.field)).toEqual(['sku', 'name', 'variant_size', null, 'base_price']);
    });
  });

  it('una firma de encabezados sin destino que la explique decide unsupported con una tarjeta para corregirla', async () => {
    const h = harness({ paused: true });
    const rows = [['Centro de costo', 'Responsable'], ['Ventas', 'Juan'], ['Bodega', 'Ana']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'cost_centers' });
    expect(t.decisions[0]).toMatchObject({ kind: 'target', status: 'resolved', chosen: 'unsupported:cost_centers' });
    expect(t.decisions[0].options.map((o) => o.value)).toContain('employees');
  });

  it('registerSourceProfile rechaza un perfil mal formado al arrancar', () => {
    const profiles = new ImportSourceProfileRegistry();
    expect(() =>
      profiles.registerSourceProfile({ system: 'Siigo X', version: '', label: '', sheets: [] } as any),
    ).toThrow(/Source profile/);
  });
});

describe('ImportCascadeService · contexto como pista y varias entidades (D11)', () => {
  it('entrando desde Productos con un archivo de clientes → Clientes con «Este archivo trae Clientes»', async () => {
    const h = harness();
    const result = await h.service.classify({
      ...RUN,
      context_hint: 'products',
      tables: [sheet('s1', CUSTOMERS)],
    });
    const t = table(result, 's1');
    expect(t.target).toMatchObject({ key: 'customers', decided_by: 'rule' });
    expect(t.notices).toContainEqual({
      key: IMPORT_CASCADE_NOTICES.contextMismatch,
      params: { target: 'Clientes' },
    });
  });

  it('un libro con hoja de productos y hoja de clientes → dos tablas de módulos distintos en el mismo run', async () => {
    const h = harness();
    const result = await h.service.classify({
      ...RUN,
      context_hint: 'products',
      tables: [sheet('s1', PRODUCT_TEMPLATE), sheet('s2', CUSTOMERS)],
    });
    expect(result.tables.map((t) => [t.table_id, t.target.key])).toEqual([
      ['s1', 'products'],
      ['s2', 'customers'],
    ]);
  });

  it('la pista solo desempata en R: con dos destinos igual de probables gana el de la pista', async () => {
    const twin = (key: 'customers' | 'suppliers'): CascadeTargetSpec => ({
      key,
      fields: [
        { key: 'name', label: 'Nombre', type: 'string', required: true, synonyms: ['nombre', 'razon social'] },
        { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: ['correo'] },
      ],
      required_groups: [['name']],
      movements: ['create'],
      impact: defaultMovementImpact,
    });
    const quota = { check: jest.fn(), charge: jest.fn() };
    const service = new ImportCascadeService(
      new StaticCascadeTargetCatalog([twin('customers'), twin('suppliers')]),
      { openBudget: jest.fn(), askPayload: jest.fn() } as any,
      quota as any,
      undefined,
      undefined,
      {},
    );
    const rows = [['Razón social', 'Correo'], ['Acme SAS', 'a@acme.co'], ['Beta SAS', 'b@beta.co']];
    const hinted = await service.classify({ ...RUN, context_hint: 'suppliers', ai_disabled: true, tables: [sheet('s1', rows)] });
    expect(hinted.tables[0].target).toMatchObject({ key: 'suppliers', decided_by: 'context' });
    const plain = await service.classify({ ...RUN, ai_disabled: true, tables: [sheet('s1', rows)] });
    expect(plain.tables[0].target.key).toBeNull();
    expect(plain.tables[0].decisions[0]).toMatchObject({ kind: 'target', status: 'open', suggested: null });
  });

  it('K recibe la pista como dato y TODOS los destinos como opción (nunca filtra)', async () => {
    const h = harness({ respond: oddResponder });
    await h.service.classify({ ...RUN, context_hint: 'customers', tables: [sheet('s1', ODD_PRODUCTS)] });
    const [body] = h.bodies();
    expect(body.questions.target.instructions).toContain('Clientes');
    expect(Object.keys(body.questions.target.criteria)).toEqual(
      expect.arrayContaining(['products', 'customers', 'suppliers', 'inventory_adjustments']),
    );
  });

  it('K ve Bodegas una sola vez, como hasta ahora, y los demás destinos de O6 como apagados (u6-01b)', async () => {
    const h = harness({ respond: oddResponder, deferredKinds: IMPORT_DEFERRED_KINDS });
    await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const choices = Object.keys(h.bodies()[0].questions.target.criteria);
    expect(choices.filter((c) => c.endsWith('locations'))).toEqual(['unsupported:locations']);
    expect(choices).toEqual(
      expect.arrayContaining(['inventory_adjustments', 'deferred:wallets_opening', 'deferred:layaway_opening', 'deferred:bookings_opening', 'unsupported:other']),
    );
    expect(choices.length).toBeLessThanOrEqual(99);
  });

  it('las existencias con lote no se ofrecen como «aún no se importa aquí»: son inventario inicial (u6-08)', async () => {
    const h = harness({ respond: oddResponder, deferredKinds: IMPORT_DEFERRED_KINDS });
    await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const choices = Object.keys(h.bodies()[0].questions.target.criteria);
    expect(choices.filter((c) => c.includes('inventory_batches'))).toEqual([]);
    expect(choices).toContain('inventory_adjustments');
  });

  it('una tabla que alguien dejó en «Lotes y vencimientos» antes de u6-08 vuelve a inventario inicial', async () => {
    const rows = [['Código', 'Cantidad', 'Lote', 'Vencimiento'], ['A1', '30', 'L1', '2027-05-01'], ['A1', '20', 'L2', '2027-08-01']];
    const h = harness({ deferredKinds: IMPORT_DEFERRED_KINDS });
    const table = sheet('s1', rows);
    const { tables } = await h.service.classify({
      ...RUN, ai_disabled: true, tables: [table], person_targets: { [cascadeTableRef(table.source_id, table.table_key)]: 'deferred:inventory_batches' },
    });
    expect(tables[0].target.key).toBe('inventory_adjustments');
    expect(tables[0].status).not.toBe('deferred');
  });
});

describe('ImportCascadeService · nivel K (clasificador) y cobro al pool (D1)', () => {
  it('todas las preguntas de una tabla en UNA llamada, con textos de app seguros y carga enmascarada', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(h.http).toHaveBeenCalledTimes(1);
    const [body] = h.bodies();
    expect(Object.keys(body.questions)).toEqual(['target', 'col_0', 'col_1', 'col_2']);
    for (const q of Object.values(body.questions)) {
      for (const [choice, text] of Object.entries(q.criteria)) {
        expect(isClassifierSafeText(choice)).toBe(true);
        expect(isClassifierSafeText(text)).toBe(true);
      }
    }
    const t = table(result, 's1');
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'classifier', confidence: 0.92 });
    expect(t.decisions.find((d) => d.kind === 'target')).toMatchObject({
      status: 'resolved',
      chosen_by: 'suggested',
      suggested_by: 'classifier',
    });
    expect(t.column_map.map((c) => [c.field, c.decided_by])).toEqual([
      ['name', 'classifier'],
      ['sku', 'classifier'],
      ['base_price', 'classifier'],
    ]);
    expect(t.classifier_payload).not.toBeNull();
    expect(t.classifier_payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('2 llamadas K con usage → el pool sube en la suma exacta, una entrada por llamada', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS), sheet('s2', ODD_PRODUCTS)] });
    expect(h.pool.consume).toHaveBeenCalledTimes(2);
    expect(h.pool.consume.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
      [11, 320, 'import-run-run7:k:3:1:0:pool'],
      [11, 320, 'import-run-run7:k:3:1:1:pool'],
    ]);
    expect(result.k).toEqual({ calls: 2, tokens: 640, estimated: false });
  });

  it('reintento del job → entradas nuevas con otro <intento>', async () => {
    const h = harness({ respond: oddResponder });
    await h.service.classify({ ...RUN, attempt: 2, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(h.pool.consume.mock.calls[0][2]).toBe('import-run-run7:k:3:2:0:pool');
  });

  it(`techo de ${IMPORT_CASCADE_MAX_K_CALLS} llamadas K por run: el resto pasa a U con call_cap`, async () => {
    const h = harness({ respond: oddResponder });
    const tables = Array.from({ length: IMPORT_CASCADE_MAX_K_CALLS + 2 }, (_, i) => sheet(`s${i}`, ODD_PRODUCTS));
    const result = await h.service.classify({ ...RUN, tables });
    expect(h.http).toHaveBeenCalledTimes(IMPORT_CASCADE_MAX_K_CALLS);
    const last = result.tables[result.tables.length - 1];
    expect(last.target).toMatchObject({ key: null, decided_by: 'user', reason: 'call_cap' });
    expect(result.k_stopped).toBe('call_cap');
  });

  it('el techo es por run: con k_calls_used = 20 de análisis anteriores no sale ninguna llamada K', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({ ...RUN, k_calls_used: IMPORT_CASCADE_MAX_K_CALLS, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.consume).not.toHaveBeenCalled();
    expect(table(result, 's1').target).toMatchObject({ key: null, reason: 'call_cap' });
    expect(result.k_stopped).toBe('call_cap');
  });

  it('una respuesta inválida puntual solo manda esa tabla a U (unusable_answer); K sigue con las demás y la mala también se cobra (D1)', async () => {
    const h = harness({ respond: oddResponder, invalidCalls: [0] });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS), sheet('s2', ODD_PRODUCTS)] });
    expect(h.http).toHaveBeenCalledTimes(2);
    expect(table(result, 's1').target).toMatchObject({ key: null, reason: 'unusable_answer' });
    expect(table(result, 's2').target).toMatchObject({ key: 'products', decided_by: 'classifier' });
    // The provider billed both calls: both are charged, each with its own dedup id.
    expect(h.pool.consume.mock.calls.map((c) => c[2])).toEqual(['import-run-run7:k:3:1:0:pool', 'import-run-run7:k:3:1:1:pool']);
    expect(result.k.calls).toBe(2);
    expect(result.k_stopped).toBeUndefined();
  });

  it('respuestas inválidas seguidas → K se detiene para el run con unusable_answer (no se culpa a la plataforma)', async () => {
    const h = harness({ respond: oddResponder, invalidCalls: [0, 1] });
    const tables = [sheet('s1', ODD_PRODUCTS), sheet('s2', ODD_PRODUCTS), sheet('s3', ODD_PRODUCTS)];
    const result = await h.service.classify({ ...RUN, tables });
    expect(h.http).toHaveBeenCalledTimes(2);
    expect(result.k_stopped).toBe('unusable_answer');
    expect(table(result, 's3').target).toMatchObject({ key: null, reason: 'unusable_answer' });
    // Both calls reached the provider: charged; the third was never sent.
    expect(h.pool.consume).toHaveBeenCalledTimes(2);
  });

  it('un carril que manda sus tablas una por una se detiene igual: la cuenta de respuestas malas sigue', async () => {
    const h = harness({ respond: oddResponder, invalidCalls: [0, 1] });
    const first = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(first).toMatchObject({ k_bad_answers: 1 });
    expect(first.k_stopped).toBeUndefined();
    const second = await h.service.classify({ ...RUN, k_previous: first, tables: [sheet('s2', ODD_PRODUCTS)] });
    expect(second).toMatchObject({ k_bad_answers: 2, k_stopped: 'unusable_answer' });
    const third = await h.service.classify({ ...RUN, k_previous: second, tables: [sheet('s3', ODD_PRODUCTS)] });
    expect(table(third, 's3').target).toMatchObject({ key: null, reason: 'unusable_answer' });
    expect(h.http).toHaveBeenCalledTimes(2);
  });

  it('K sugiere «No importar esta columna» con confianza 0,3 → tarjeta abierta con la sugerencia; la columna no se descarta sola', async () => {
    const h = harness({
      respond: (id) =>
        id === 'target' ? { choice: 'products', confidence: 0.92 }
        : id === 'col_0' ? { choice: 'name' }
        : id === 'col_1' ? { choice: 'ignore', confidence: 0.3 }
        : id === 'col_2' ? { choice: 'base_price' }
        : undefined,
    });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(t.decisions.find((d) => d.kind === 'column' && d.column_index === 1)).toMatchObject({
      status: 'open',
      suggested: 'ignore',
      suggested_by: 'classifier',
      chosen: null,
      impact: 'low',
    });
    expect(t.column_map[1]).toMatchObject({ field: null, decided_by: 'user' });
  });

  it('K sugiere «No importar» con confianza alta → resuelta, pero queda la tarjeta para cambiarla', async () => {
    const h = harness({
      respond: (id) =>
        id === 'target' ? { choice: 'products', confidence: 0.92 }
        : id === 'col_1' ? { choice: 'ignore', confidence: 0.9 }
        : oddResponder(id, {}),
    });
    const t = table(await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] }), 's1');
    expect(t.decisions.find((d) => d.kind === 'column' && d.column_index === 1)).toMatchObject({
      status: 'resolved',
      suggested: 'ignore',
      chosen: 'ignore',
      chosen_by: 'suggested',
    });
    expect(t.column_map[1]).toMatchObject({ field: null, decided_by: 'classifier' });
  });

  it('sin candidatos de R, las preguntas de columna ofrecen primero los campos del módulo de la pista', async () => {
    const h = harness({ respond: oddResponder });
    await h.service.classify({ ...RUN, context_hint: 'customers', tables: [sheet('s1', ODD_PRODUCTS)] });
    const criteria = Object.keys(h.bodies()[0].questions.col_0.criteria);
    expect(criteria).not.toContain('account_code');
    expect(criteria.length).toBeLessThanOrEqual(99);
  });

  it('confianza baja del destino (0,4) → tarjeta abierta con low_confidence y las columnas quedan como pistas, sin decidir', async () => {
    const h = harness({
      respond: (id) => (id === 'target' ? { choice: 'products', confidence: 0.4 } : id === 'col_1' ? { choice: 'sku', confidence: 0.95 } : undefined),
    });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(t.target).toMatchObject({ key: null, reason: 'low_confidence' });
    expect(t.decisions.find((d) => d.kind === 'target')).toMatchObject({ status: 'open', suggested: 'products', details: { reason: 'low_confidence' } });
    expect(t.decisions.find((d) => d.column === 'Ref int')).toMatchObject({ status: 'open', suggested: 'sku', chosen: null });
    expect(t.column_map.every((c) => c.field === null)).toBe(true);
  });

  it('respuesta incierta → «no reconocido» abierto, sin preselección', async () => {
    const h = harness({ respond: (id) => (id === 'target' ? { choice: 'uncertain' } : undefined) });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(t.target.key).toBeNull();
    expect(t.decisions.find((d) => d.kind === 'target')).toMatchObject({
      status: 'open',
      suggested: null,
      details: { reason: 'low_confidence' },
    });
  });
});

describe('ImportCascadeService · degradación a U sin error (D20, D3)', () => {
  it('pool agotado → 0 llamadas, tarjetas «Elige tú» sin error y sin cobro', async () => {
    const h = harness({ paused: true, respond: oddResponder });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.consume).not.toHaveBeenCalled();
    expect(t.target).toMatchObject({ key: null, decided_by: 'user', reason: 'pool_paused' });
    const open = t.decisions.filter((d) => d.status === 'open');
    // Without a target there are no fields to offer: only the target card;
    // the columns are asked once the person picks it (or in Columnas, D20).
    expect(open.map((d) => d.kind)).toEqual(['target']);
    expect(open.every((d) => d.suggested === null && d.suggested_by === null)).toBe(true);
    expect(t.column_map.every((c) => c.field === null && c.decided_by === 'user')).toBe(true);
    expect(result.k_stopped).toBe('pool_paused');
  });

  it('tope 0: un Excel estructurado llega a la vista previa con 0 llamadas K y lo no resuelto en «Elige tú»', async () => {
    const h = harness({ paused: true });
    const rows = [['Nombre', 'Sku', 'Precio', 'Campo libre'], ['Arroz', 'A1', '3000', 'x'], ['Frijol', 'F1', '5000', 'y']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(t.status).toBe('classified');
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(t.decisions).toEqual([
      expect.objectContaining({ kind: 'column', column: 'Campo libre', status: 'open', suggested: null }),
    ]);
    expect(t.format_ops).toEqual([]);
  });

  it('«Seguir sin IA» → 0 llamadas K aunque el pool tenga saldo', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({ ...RUN, ai_disabled: true, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(table(result, 's1').target).toMatchObject({ key: null, reason: 'ai_disabled' });
  });

  it('K caído por la plataforma → U con platform_unavailable, sin tocar el saldo y sin más llamadas', async () => {
    const h = harness({ httpStatus: 500 });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS), sheet('s2', ODD_PRODUCTS)] });
    expect(h.http).toHaveBeenCalledTimes(1);
    expect(h.pool.consume).not.toHaveBeenCalled();
    for (const t of result.tables) {
      expect(t.target).toMatchObject({ key: null, decided_by: 'user', reason: 'platform_unavailable' });
    }
    expect(result.k_stopped).toBe('platform_unavailable');
  });
});

describe('ImportCascadeService · stock y contabilidad siempre preguntan (§3.3, D13)', () => {
  // Counts and adjustments open with O2: the rule is proven with all of them.
  useImportScope();

  it('tabla de inventario por regla → decisión de movimiento abierta de alto impacto con sus opciones; can_confirm = false', async () => {
    const h = harness({ paused: true });
    const rows = [['SKU', 'Cantidad'], ['A1', '10'], ['B2', '5']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows), sheet('s2', PRODUCT_TEMPLATE)] });
    const t = table(result, 's1');
    expect(t.target.key).toBe('inventory_adjustments');
    expect(t.movement.kind).toBeNull();
    const card = t.decisions.find((d) => d.kind === 'movement')!;
    expect(card).toMatchObject({ impact: 'high', status: 'open', chosen: null, chosen_by: null });
    expect(card.options.map((o) => o.value)).toEqual(['initial_stock', 'stock_count', 'stock_adjustment']);
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('plantilla de inventario con pool disponible → 0 llamadas de IA y el movimiento queda abierto', async () => {
    const h = harness({ respond: (id) => (id === 'movement' ? { choice: 'stock_count', confidence: 0.99 } : undefined) });
    const rows = [['SKU', 'Cantidad'], ['A1', '10'], ['B2', '5']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.consume).not.toHaveBeenCalled();
    expect(table(result, 's1').decisions.find((d) => d.kind === 'movement')).toMatchObject({
      impact: 'high',
      status: 'open',
      suggested_by: 'rule',
      chosen: null,
    });
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('una tabla de stock con columnas desconocidas: K no pregunta el movimiento (todos de alto impacto), solo las columnas', async () => {
    const h = harness({ respond: () => undefined });
    const rows = [['SKU', 'Cantidad', 'Zona rara'], ['A1', '10', 'x'], ['B2', '5', 'y']];
    await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(h.http).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.bodies()[0].questions)).toEqual(['col_2']);
  });

  it('contabilidad: el movimiento de saldos iniciales siempre pregunta (alto impacto) y bloquea can_confirm', async () => {
    const ACCOUNTING: CascadeTargetSpec = {
      key: 'opening_balances',
      fields: [
        { key: 'account_code', label: 'Código cuenta', type: 'string', required: true, synonyms: ['codigo cuenta', 'cuenta'] },
        { key: 'debit', label: 'Débito', type: 'money', required: false, synonyms: ['debito', 'debe'] },
        { key: 'credit', label: 'Crédito', type: 'money', required: false, synonyms: ['credito', 'haber'] },
      ],
      required_groups: [['account_code'], ['debit', 'credit']],
      movements: ['opening_balance'],
      impact: defaultMovementImpact,
    };
    const quota = { check: jest.fn(), charge: jest.fn() };
    const askPayload = jest.fn();
    const service = new ImportCascadeService(
      new StaticCascadeTargetCatalog([ACCOUNTING]),
      { openBudget: jest.fn(), askPayload } as any,
      quota as any,
      undefined,
      undefined,
      {},
    );
    const rows = [['Código cuenta', 'Débito', 'Crédito'], ['110505', '1000', '0'], ['310505', '0', '1000']];
    const result = await service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t.target.key).toBe('opening_balances');
    expect(t.movement.kind).toBeNull();
    expect(t.decisions.find((d) => d.kind === 'movement')).toMatchObject({ impact: 'high', status: 'open', chosen: null });
    expect(askPayload).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('columna de stock dentro de Productos → tarjeta column_movement abierta de alto impacto', async () => {
    const h = harness({ paused: true });
    const rows = [['Nombre', 'Sku', 'Precio', 'Stock'], ['Arroz', 'A1', '3000', '10'], ['Frijol', 'F1', '5000', '4']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(table(result, 's1').decisions).toContainEqual(
      expect.objectContaining({ kind: 'column_movement', column: 'Stock', impact: 'high', status: 'open' }),
    );
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('K sugiere «No importar» una columna de una tabla de inventario (0,9) → tarjeta abierta de alto impacto, K nunca decide ahí', async () => {
    const h = harness({ respond: (id) => (id === 'col_2' ? { choice: 'ignore', confidence: 0.9 } : undefined) });
    const rows = [['SKU', 'Cantidad', 'Sucursal destino zz'], ['A1', '10', 'Norte'], ['B2', '4', 'Sur']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t.target.key).toBe('inventory_adjustments');
    expect(t.decisions.find((d) => d.kind === 'column' && d.column_index === 2)).toMatchObject({
      impact: 'high',
      status: 'open',
      suggested: 'ignore',
      chosen: null,
    });
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });
});

describe('ImportCascadeService · destino elegido por la persona (reanálisis)', () => {
  it('la persona pasó una hoja de Productos a Inventario → el reanálisis la clasifica PARA Inventario: movimiento de alto impacto abierto y can_confirm = false', async () => {
    const h = harness({ paused: true });
    const rows = [['Nombre', 'Sku', 'Cantidad'], ['Arroz', 'A1', '10'], ['Frijol', 'F1', '4']];
    const result = await h.service.classify({
      ...RUN,
      person_targets: { '1|s1': 'inventory_adjustments' },
      tables: [sheet('s1', rows)],
    });
    const t = table(result, 's1');
    expect(t.target).toMatchObject({ key: 'inventory_adjustments', decided_by: 'user' });
    expect(t.movement.kind).toBeNull();
    expect(t.decisions.find((d) => d.kind === 'movement')).toMatchObject({
      impact: 'high',
      status: 'open',
      options: expect.arrayContaining([expect.objectContaining({ value: 'initial_stock' })]),
    });
    expect(t.column_map.map((c) => c.field)).toEqual([null, 'sku', 'quantity']);
    // No products column card survives under the inventory target.
    expect(t.decisions.filter((d) => d.kind === 'column').every((d) => d.options.every((o) => ['sku', 'quantity', 'location', 'ignore'].includes(o.value)))).toBe(true);
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('la persona marcó una tabla como no soportada → queda unsupported por la persona, sin K ni L', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({
      ...RUN,
      person_targets: { '1|s1': 'unsupported:historical_sales' },
      tables: [sheet('s1', ODD_PRODUCTS)],
    });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales' });
    expect(t.target.decided_by).toBe('user');
    expect(t.decisions).toEqual([
      expect.objectContaining({ kind: 'target', status: 'resolved', chosen: 'unsupported:historical_sales', chosen_by: 'user' }),
    ]);
  });

  it('una elección vieja que ya no vale (módulo fuera del catálogo) se ignora y los niveles deciden', async () => {
    const h = harness({ paused: true });
    const result = await h.service.classify({
      ...RUN,
      person_targets: { '1|s1': 'no_such_target' },
      tables: [sheet('s1', PRODUCT_TEMPLATE)],
    });
    expect(table(result, 's1').target).toMatchObject({ key: 'products', decided_by: 'rule' });
  });
});

describe('ImportCascadeService · nivel C (caché de la tienda)', () => {
  /** What the confirm / apply post-process (u2-05) hands to `rememberConfirmed`. */
  const confirmed = (input: CascadeTableInput, t: CascadeTableResult) => ({
    store_id: RUN.store_id,
    organization_id: RUN.organization_id,
    tables: [
      {
        headers: input.table!.columns.map((c) => c.header),
        format: t.format,
        target_key: t.target.key!,
        movement: t.movement.kind,
        column_map: t.column_map,
      },
    ],
  });

  it('el análisis NO enseña a la caché: una sugerencia sin confirmar no vuelve como «Recordado»', async () => {
    const cachePrisma = memoryCachePrisma();
    const first = harness({ respond: oddResponder, cachePrisma });
    await first.service.run({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(cachePrisma.rows).toHaveLength(0);
    const second = harness({ respond: oddResponder, cachePrisma });
    const result = await second.service.run({ ...RUN, run_id: 8, run_public_id: 'run8', tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(second.http).toHaveBeenCalledTimes(1);
    expect(table(result, 's1').target.decided_by).toBe('classifier');
  });

  it('lo que la persona corrigió al confirmar es lo que se recuerda', async () => {
    const cachePrisma = memoryCachePrisma();
    const first = harness({ respond: oddResponder, cachePrisma });
    const input = sheet('s1', ODD_PRODUCTS);
    const analysed = table(await first.service.run({ ...RUN, tables: [input] }), 's1');
    // In Revisar the person moves «Ref int» from sku to barcode.
    const corrected = {
      ...analysed,
      column_map: analysed.column_map.map((c) => (c.column_index === 1 ? { ...c, field: 'barcode', decided_by: 'user' as const } : c)),
    };
    await first.service.rememberConfirmed(confirmed(input, corrected));
    const second = harness({ respond: oddResponder, cachePrisma });
    const result = await second.service.run({ ...RUN, run_id: 8, run_public_id: 'run8', tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(second.http).not.toHaveBeenCalled();
    expect(table(result, 's1').column_map.map((c) => c.field)).toEqual(['name', 'barcode', 'base_price']);
  });

  it('un mapeo confirmado de un Excel dentro de un ZIP se recuerda para la misma hoja', async () => {
    const cachePrisma = memoryCachePrisma();
    const first = harness({ respond: oddResponder, cachePrisma });
    const input = sheet('s1', ODD_PRODUCTS);
    const analysed = table(await first.service.run({ ...RUN, tables: [input] }), 's1');
    // The apply runner hands the format of the FILE.
    await first.service.rememberConfirmed(confirmed(input, { ...analysed, format: 'zip' }));
    const second = harness({ respond: oddResponder, cachePrisma });
    await second.service.run({ ...RUN, run_id: 8, run_public_id: 'run8', tables: [input] });
    expect(second.http).not.toHaveBeenCalled();
  });

  it('lo confirmado gana a la pregunta de R (título fuera de la lista) y sale «Recordado» aunque R decidiera el módulo', async () => {
    const cachePrisma = memoryCachePrisma();
    const h = harness({ paused: true, cachePrisma });
    const rows = [['Nombre', 'Sku', 'Precio', 'Costo prom'], ['Arroz', 'A1', '3000', '1000'], ['Frijol', 'F1', '5000', '2000']];
    const first = table(await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] }), 's1');
    expect(first.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    // «Costo prom» is in no list: it is asked.
    expect(first.column_map[3]).toMatchObject({ field: null, decided_by: 'user' });
    // At confirm the person said it is the barcode.
    await h.service.rememberConfirmed(
      confirmed(sheet('s1', rows), {
        ...first,
        column_map: first.column_map.map((c) => (c.column_index === 3 ? { ...c, field: 'barcode', decided_by: 'user' as const } : c)),
      }),
    );
    const second = table(await h.service.classify({ ...RUN, run_id: 8, tables: [sheet('s1', rows)] }), 's1');
    expect(second.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(second.column_map.map((c) => [c.field, c.decided_by])).toEqual([
      ['name', 'rule'],
      ['sku', 'rule'],
      ['base_price', 'rule'],
      ['barcode', 'cache'],
    ]);
    expect(second.notices.map((n) => n.key)).toContain(IMPORT_CASCADE_NOTICES.remembered);
  });

  it('un acierto parcial de caché (1 de 4 columnas) no decide el módulo por sí solo', async () => {
    const cachePrisma = memoryCachePrisma();
    const h = harness({ paused: true, cachePrisma });
    await h.service.rememberConfirmed({
      store_id: RUN.store_id,
      organization_id: RUN.organization_id,
      tables: [{ headers: ['Nombre'], format: 'sheet', target_key: 'suppliers', movement: 'create', column_map: [{ column_index: 0, field: 'name' }] }],
    });
    const rows = [['Nombre', 'Zeta x', 'Yy w', 'Qq v'], ['Uno', 'a', 'b', 'c'], ['Dos', 'd', 'e', 'f']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(table(result, 's1').target.decided_by).not.toBe('cache');
    // A discarded hit is not use: the entry keeps aging toward the 180-day purge.
    expect(cachePrisma.rows[0].hits).toBe(0);
  });

  it('segunda subida del mismo Excel (ya confirmado) → «Recordado», 0 llamadas; la caché no guarda ningún encabezado en claro', async () => {
    const cachePrisma = memoryCachePrisma();
    const first = harness({ respond: oddResponder, cachePrisma });
    const input = sheet('s1', ODD_PRODUCTS);
    const analysed = await first.service.run({ ...RUN, tables: [input] });
    expect(first.http).toHaveBeenCalledTimes(1);
    await first.service.rememberConfirmed(confirmed(input, table(analysed, 's1')));
    const stored = JSON.stringify(cachePrisma.rows);
    for (const header of ODD_PRODUCTS[0]) {
      expect(stored.toLowerCase()).not.toContain(header.toLowerCase());
    }
    for (const value of ODD_PRODUCTS.slice(1).flat()) expect(stored).not.toContain(value);

    const second = harness({ respond: oddResponder, cachePrisma });
    const result = await second.service.run({ ...RUN, run_id: 8, run_public_id: 'run8', tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(second.http).not.toHaveBeenCalled();
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'cache' });
    expect(t.column_map.map((c) => [c.field, c.decided_by])).toEqual([
      ['name', 'cache'],
      ['sku', 'cache'],
      ['base_price', 'cache'],
    ]);
    expect(t.notices.map((n) => n.key)).toContain(IMPORT_CASCADE_NOTICES.remembered);
    expect(t.cache_hit?.entry_id).toBe(cachePrisma.rows[0].id);
    expect(cachePrisma.rows[0].hits).toBe(1);
  });
});

describe('ImportCascadeService · tipos diferidos (SP4)', () => {
  const BANK: Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>> = {
    bank_statement: { label_key: 'imports.deferred.bank_statement', route: '/admin/accounting/bank-reconciliation', phase: 'O5' },
    expenses: { label_key: 'imports.deferred.expenses', route: '/admin/expenses', phase: 'O5' },
  };
  const OFX = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n<OFX><BANKMSGSRSV1>';

  it('extracto OFX → diferido por R con su enlace, 0 llamadas K y L; el resto del run se puede confirmar', async () => {
    const h = harness({ deferredKinds: BANK, respond: oddResponder });
    const result = await h.service.classify({
      ...RUN,
      tables: [
        { table_id: 'p1', source_id: 2, table_key: 'p1', locator: 'extracto', format: 'bank', table: null, head_text: OFX },
        sheet('s1', PRODUCT_TEMPLATE),
      ],
    });
    const t = table(result, 'p1');
    expect(t).toMatchObject({ status: 'deferred', deferred_kind: 'bank_statement' });
    expect(t.deferred?.route).toBe('/admin/accounting/bank-reconciliation');
    expect(t.decisions).toEqual([]);
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeConfirmableTables(result.tables).map((x) => x.table_id)).toEqual(['s1']);
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('también con el pool agotado (reconocimiento por reglas)', async () => {
    const h = harness({ deferredKinds: BANK, paused: true });
    const result = await h.service.classify({
      ...RUN,
      tables: [{ table_id: 'p1', source_id: 2, table_key: 'p1', locator: 'x', format: 'text', table: null, head_text: OFX }],
    });
    expect(table(result, 'p1').status).toBe('deferred');
  });

  it('CSV de gastos sin firma → K responde deferred:expenses; no pasa a L ni a U', async () => {
    const h = harness({
      deferredKinds: BANK,
      respond: (id) => (id === 'target' ? { choice: 'deferred:expenses', confidence: 0.8 } : undefined),
    });
    const rows = [['Fecha', 'Detalle pago', 'Valor', 'Pagado a'], ['2026-12-01', 'Arriendo local', '1500000', 'Inmobiliaria'], ['2026-12-02', 'Internet', '120000', 'Operador']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(h.http).toHaveBeenCalledTimes(1);
    expect(t).toMatchObject({ status: 'deferred', deferred_kind: 'expenses' });
    expect(t.target).toMatchObject({ decided_by: 'classifier', confidence: 0.8 });
    // A resolved card lets the person move it to a module; it never blocks.
    expect(t.decisions).toEqual([
      expect.objectContaining({ kind: 'target', status: 'resolved', suggested: 'deferred:expenses', chosen: 'deferred:expenses' }),
    ]);
    expect(t.decisions[0].options.map((o) => o.value)).toEqual(expect.arrayContaining(['products', 'deferred:expenses']));
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('K con confianza baja (0,3) en deferred: / unsupported: → la tabla sigue clasificable con la tarjeta de destino abierta', async () => {
    const h = harness({
      deferredKinds: BANK,
      respond: (id) =>
        id === 'target' ? { choice: 'deferred:expenses', confidence: 0.3 } : id === 'col_0' ? { choice: 'name', confidence: 0.9 } : undefined,
    });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    const t = table(result, 's1');
    expect(t.status).toBe('classified');
    expect(t.target).toMatchObject({ key: null, decided_by: 'user', reason: 'low_confidence' });
    expect(t.decisions.find((d) => d.kind === 'target')).toMatchObject({
      status: 'open',
      suggested: 'deferred:expenses',
      suggested_by: 'classifier',
      chosen: null,
      details: { reason: 'low_confidence' },
    });
    expect(t.column_map.every((c) => c.field === null)).toBe(true);

    const low = harness({ respond: (id) => (id === 'target' ? { choice: 'unsupported:other', confidence: 0.1 } : undefined) });
    const r2 = await low.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(table(r2, 's1')).toMatchObject({ status: 'classified', target: { key: null } });
  });

  it('con la clave fuera de la lista (u3-14 integrada) el mismo OFX va a bank_statement', async () => {
    const h = harness({ deferredKinds: {}, extraSpecs: [BANK_SPEC] });
    const result = await h.service.classify({
      ...RUN,
      tables: [{ table_id: 'p1', source_id: 2, table_key: 'p1', locator: 'x', format: 'bank', table: null, head_text: OFX }],
    });
    expect(table(result, 'p1').target).toMatchObject({ key: 'bank_statement', decided_by: 'rule' });
  });
});

describe('ImportCascadeService · tabla pendiente de L con destino de R', () => {
  it('un movimiento de alto impacto no se decide por regla sin tarjeta (D13): queda para L', async () => {
    const OFX = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n<OFX><BANKMSGSRSV1>';
    const high: CascadeTargetSpec = { ...BANK_SPEC, impact: () => 'high' };
    const h = harness({ deferredKinds: {}, extraSpecs: [high] });
    const result = await h.service.classify({
      ...RUN,
      tables: [{ table_id: 'p1', source_id: 2, table_key: 'p1', locator: 'x', format: 'bank', table: null, head_text: OFX }],
    });
    const t = table(result, 'p1');
    expect(t).toMatchObject({ status: 'pending_ai', target: { key: 'bank_statement', decided_by: 'rule' } });
    expect(t.movement).toMatchObject({ kind: null, decided_by: null });
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });
});

describe('ImportCascadeService · datos que Vendix no importa', () => {
  it('exportación de ventas históricas de Siigo → unsupported «Ventas históricas», sin IA y fuera de can_confirm', async () => {
    const h = harness({ respond: oddResponder });
    const rows = [
      ['Comprobante', 'Fecha elaboración', 'Identificación', 'Nombre tercero', 'Valor total', 'CUFE'],
      ['FV-1', '01/12/2026', '900123456', 'Cliente Uno', '119000', 'abc123'],
      ['FV-2', '02/12/2026', '800765432', 'Cliente Dos', '238000', 'def456'],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows), sheet('s2', PRODUCT_TEMPLATE)] });
    const t = table(result, 's1');
    expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales' });
    expect(t.decisions).toEqual([
      expect.objectContaining({ kind: 'target', status: 'resolved', suggested_by: 'rule', chosen: 'unsupported:historical_sales' }),
    ]);
    expect(IMPORT_UNSUPPORTED_LABELS[t.unsupported_kind!]).toBe('Ventas históricas');
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('exportación de ventas POR LÍNEAS (parece Productos) → unsupported por su CUFE o su número de factura, no Productos', async () => {
    const h = harness({ respond: oddResponder });
    const byCufe = [
      ['Factura', 'Fecha', 'Código', 'Producto', 'Cantidad', 'Valor unitario', 'Total', 'CUFE'],
      ['FV-1', '01/12/2026', 'P-1', 'Camisa', '2', '50000', '100000', 'abc123'],
      ['FV-2', '02/12/2026', 'P-2', 'Pantalón', '1', '80000', '80000', 'def456'],
    ];
    const byPrefix = [
      ['Prefijo', 'Número', 'Fecha', 'Referencia', 'Descripción', 'Cantidad', 'Precio unitario', 'IVA', 'Total'],
      ['FV', '1', '01/12/2026', 'P-1', 'Camisa', '2', '50000', '19000', '119000'],
      ['FV', '2', '02/12/2026', 'P-2', 'Pantalón', '1', '80000', '15200', '95200'],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', byCufe), sheet('s2', byPrefix), sheet('s3', PRODUCT_TEMPLATE)] });
    for (const id of ['s1', 's2']) {
      const t = table(result, id);
      // Only the column that says it, so Revisar can name it.
      expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales' });
      expect(t.column_map).toEqual([expect.objectContaining({ field: null, history: true })]);
      expect(t.decisions).toEqual([
        expect.objectContaining({ kind: 'target', status: 'resolved', suggested_by: 'rule', chosen: 'unsupported:historical_sales' }),
      ]);
    }
    expect(table(result, 's3').target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('una lista de clientes de un POS con «Última factura», «Fecha de registro» y «Total compras» sigue siendo Clientes, no ventas históricas', async () => {
    const h = harness({ paused: true });
    const rows = [
      ['Nombres', 'Apellidos', 'Cédula', 'Correo', 'Última factura', 'Fecha de registro', 'Total compras'],
      ['Juan', 'Pérez', '1020304050', 'juan@correo.co', 'FV-10', '01/02/2026', '350000'],
      ['Ana', 'Gómez', '52987654', 'ana@correo.co', 'FV-12', '03/02/2026', '120000'],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t.status).not.toBe('unsupported');
    expect(t.target).toMatchObject({ key: 'customers', decided_by: 'rule' });
  });

  it('K también puede reconocerlo (unsupported:<kind>) y la tabla no se asigna a otro módulo', async () => {
    const h = harness({ respond: (id) => (id === 'target' ? { choice: 'unsupported:fixed_assets', confidence: 0.7 } : undefined) });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(table(result, 's1')).toMatchObject({ status: 'unsupported', unsupported_kind: 'fixed_assets', column_map: [] });
  });
});

describe('ImportCascadeService · formateo asistido (D19) y a mano (D20)', () => {
  const DATES = [
    ['Nombre', 'Sku', 'Precio', 'Fecha compra'],
    ['Arroz', 'A1', '3000', '03/04/2026'],
    ['Frijol', 'F1', '5000', '05/06/2026'],
  ];
  const SHIRTS = [
    ['Producto', 'Precio'],
    ['Camisa roja talla M', '45000'],
    ['Camisa azul talla L', '45000'],
    ['Blusa blanca talla S', '52000'],
  ];

  it('fecha 03/04/2026 ambigua → pregunta format con opciones cerradas en la misma llamada; dmy → op date_order', async () => {
    const h = harness({ respond: (id) => (id.startsWith('fmt_') ? { choice: 'dmy', confidence: 0.9 } : undefined) });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', DATES)] });
    expect(h.http).toHaveBeenCalledTimes(1);
    const [body] = h.bodies();
    const fmt = Object.entries(body.questions).find(([id]) => id.startsWith('fmt_'))!;
    expect(Object.keys(fmt[1].criteria).filter((c) => c !== 'uncertain')).toEqual(['dmy', 'mdy', 'ymd']);
    expect(table(result, 's1').format_ops).toEqual([{ op: 'date_order', column: 'Fecha compra', column_index: 3, order: 'dmy' }]);
  });

  it('tope 0 → 0 llamadas, la columna queda «Formato dudoso» y sus fechas con el orden por defecto', async () => {
    const h = harness({ paused: true });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', DATES)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(t.format_ops).toEqual([{ op: 'date_order', column: 'Fecha compra', column_index: 3, order: 'dmy' }]);
    expect(t.doubtful_columns).toEqual(['Fecha compra']);
    expect(t.decisions).toContainEqual(
      expect.objectContaining({ kind: 'format', column: 'Fecha compra', status: 'open', suggested: null }),
    );
  });

  it('«Camisa roja talla M» → K responde split « talla » y la tabla llega con 2 columnas (producto y talla)', async () => {
    const h = harness({ respond: (id) => (id.startsWith('fmt_') ? { choice: 'split', confidence: 0.9 } : undefined) });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', SHIRTS)] });
    const t = table(result, 's1');
    expect(h.http).toHaveBeenCalledTimes(1);
    expect(t.format_ops).toEqual([{ op: 'split', column: 'Producto', column_index: 0, pattern: ' talla ', into: ['Producto', 'Talla'] }]);
    // The card's options never name the header (import_decisions outlives the run, D15).
    expect(JSON.stringify(t.decisions.find((d) => d.kind === 'format')!.options)).not.toContain('Producto');
    expect(t.column_map.map((c) => [c.column, c.field])).toEqual([
      ['Producto', 'name'],
      ['Talla', 'variant_size'],
      ['Precio', 'base_price'],
    ]);
  });

  it('si la tabla ya trae una columna «Talla», la parte nueva del split entra igual en column_map con otro nombre', async () => {
    const h = harness({ respond: (id) => (id.startsWith('fmt_') ? { choice: 'split', confidence: 0.9 } : undefined) });
    const rows = SHIRTS.map((r, i) => [r[0], i === 0 ? 'Talla' : 'Única', r[1]]);
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t.format_ops).toEqual([expect.objectContaining({ op: 'split', column_index: 0, into: ['Producto', 'Talla'] })]);
    expect(t.column_map).toContainEqual(expect.objectContaining({ column: 'Talla (2)', column_index: null, split_of: 0 }));
  });

  it('«INC» salida de una división no toma la tarifa junto a «Valor IVA» (u5-55)', () => {
    const spec = {
      key: 'purchase_orders',
      fields: [{ key: 'tax_rate', label: 'IVA', type: 'number', required: false, synonyms: ['iva', 'inc'] }],
      required_groups: [],
      movements: [],
      impact: defaultMovementImpact,
    } as unknown as CascadeTargetSpec;
    const split = (...others: string[]) => {
      const map = ['Producto', ...others].map((column, column_index) => ({ column, column_index, field: null, confidence: null, decided_by: 'user' as const }));
      const op = { op: 'split' as const, column: 'Producto', column_index: 0, pattern: ' inc ', into: ['Producto', 'INC'] };
      (harness().service as unknown as { addSplitColumn(...args: unknown[]): void }).addSplitColumn(map, op, spec, false, []);
      return map.find((c) => c.column === 'INC');
    };
    expect(split('Valor IVA')).toMatchObject({ field: null, decided_by: 'user' });
    // Sin una columna del IVA sigue siendo la tarifa.
    expect(split('Cantidad')).toMatchObject({ field: 'tax_rate', decided_by: 'rule' });
  });

  it('con tope 0 no hay llamada y la misma partición elegida a mano da la misma op', async () => {
    const h = harness({ paused: true });
    const input = sheet('s1', SHIRTS);
    const result = await h.service.classify({ ...RUN, tables: [input] });
    expect(h.http).not.toHaveBeenCalled();
    expect(table(result, 's1').doubtful_columns).toEqual(['Producto']);
    const [doubt] = formatDoubts(input.table!.columns, input.table!.rows);
    expect(formatOpForChoice(doubt, 'split')).toEqual({
      op: 'split',
      column: 'Producto',
      column_index: 0,
      pattern: ' talla ',
      into: ['Producto', 'Talla'],
    });
  });

  it('una tabla con 3 columnas dudosas hace 1 llamada K, no 4', async () => {
    const h = harness({ respond: (id) => (id.startsWith('fmt_') ? { choice: 'dmy' } : undefined) });
    const rows = [
      ['Nombre', 'Sku', 'Fecha a', 'Fecha b', 'Fecha c'],
      ['Arroz', 'A1', '03/04/2026', '01/02/2026', '05/06/2026'],
      ['Frijol', 'F1', '04/05/2026', '02/03/2026', '06/07/2026'],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(h.http).toHaveBeenCalledTimes(1);
    expect(table(result, 's1').format_ops).toHaveLength(3);
  });
});

describe('ImportCascadeService · columna Proveedor en productos (§18.4.1)', () => {
  const notices = (t: CascadeTableResult) => t.notices.map((n) => n.key);

  it.each([
    ['con NIT', ['Proveedor', 'NIT proveedor'], ['Granos SAS', '900123456']],
    ['sin NIT', ['Proveedor'], ['Granos SAS']],
    ['solo el NIT', ['NIT proveedor'], ['900123456']],
    ...['Nombre del proveedor', 'Proveedores', 'Proveedor principal', 'Razón social proveedor', 'Código proveedor'].map(
      (header): [string, string[], string[]] => [`«${header}»`, [header], ['Granos SAS']],
    ),
  ])('%s: ninguna tabla de proveedores, la columna queda sin mapear y sin tarjeta, y la tabla lo avisa', async (_name, headers, cells) => {
    const h = harness({ paused: true });
    const rows = [
      ['Nombre', 'Sku', 'Precio', ...headers],
      ['Arroz', 'A1', '3000', ...cells],
      ['Frijol', 'F1', '5000', ...cells],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(result.tables.map((t) => [t.table_id, t.target.key])).toEqual([['s1', 'products']]);
    const products = table(result, 's1');
    expect(products.column_map.slice(3).map((c) => [c.column, c.field, c.decided_by])).toEqual(
      headers.map((header) => [header, null, 'rule']),
    );
    expect(products.decisions).toEqual([]);
    expect(notices(products)).toEqual([IMPORT_CASCADE_NOTICES.supplierColumnNotLoaded]);
    expect(IMPORT_CASCADE_NOTICES.supplierColumnNotLoaded).toBe('imports.notice.supplier_column_not_loaded');
  });

  it('una columna Proveedor vacía no avisa nada', async () => {
    const h = harness({ paused: true });
    const rows = [['Nombre', 'Sku', 'Precio', 'Proveedor'], ['Arroz', 'A1', '3000', ''], ['Frijol', 'F1', '5000', '']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(notices(table(result, 's1'))).toEqual([]);
  });

  it.each(['Precio proveedor', 'Marca / Proveedor', 'Código de barras proveedor'])('«%s» no es solo el proveedor: se pregunta', async (header) => {
    const h = harness({ paused: true });
    const rows = [['Nombre', 'Sku', 'Valor', header], ['Arroz', 'A1', '3000', '2000'], ['Frijol', 'F1', '5000', '4000']];
    const products = table(await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] }), 's1');
    expect(products.column_map.map((c) => c.field)).toEqual(['name', 'sku', 'base_price', null]);
    expect(products.decisions).toEqual([expect.objectContaining({ kind: 'column', column_index: 3, status: 'open' })]);
    expect(notices(products)).toEqual([]);
  });
});

describe('ImportCascadeService · nivel L', () => {
  it('página sin texto legible → pending_ai, sin llamadas (L la lee con aceptación, u4-02)', async () => {
    const h = harness({ respond: oddResponder });
    const result = await h.service.classify({
      ...RUN,
      tables: [{ table_id: 'p1', source_id: 3, table_key: 'p1', locator: 'pág. 1', format: 'image', table: null }],
    });
    expect(table(result, 'p1').status).toBe('pending_ai');
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });
});

it('el perfil del clasificador del importador es el de K (import_classifier)', () => {
  expect(IMPORT_CLASSIFIER_PROFILE.appKey).toBe('import_classifier');
});

describe('ImportCascadeService · alcance de B1 (§16.1, §18.4)', () => {
  const b1 = (options: Parameters<typeof harness>[0] = {}) => harness({ deferredKinds: IMPORT_DEFERRED_KINDS, ...options });
  const cell = (header: string) =>
    /fecha|periodo/i.test(header) ? '2025-11-03' : /cantidad|total|valor|saldo|costo|precio|entradas|salidas|abono|comisi/i.test(header) ? '1200' : 'Dato 1';
  const rowsOf = (headers: string[]) => [headers, headers.map(cell), headers.map(cell)];

  it('libro con Productos, Clientes y Ventas: las dos primeras cargan y Ventas no impide confirmar', async () => {
    const h = b1({ respond: oddResponder });
    const result = await h.service.classify({
      ...RUN,
      ai_disabled: true,
      tables: [
        sheet('p', PRODUCT_TEMPLATE, { sheet_name: 'Productos' }),
        sheet('c', CUSTOMERS, { sheet_name: 'Clientes' }),
        sheet('v', rowsOf(['Fecha', 'Producto', 'Cantidad', 'Total']), { sheet_name: 'Ventas' }),
      ],
    });
    expect(table(result, 'p').target.key).toBe('products');
    expect(table(result, 'c').target.key).toBe('customers');
    expect(table(result, 'v')).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales' });
    expect(table(result, 'v').decisions.every((d) => d.status === 'resolved')).toBe(true);
    expect(cascadeConfirmableTables(result.tables).map((t) => t.table_id)).toEqual(['p', 'c']);
    expect(h.http).not.toHaveBeenCalled();
  });

  it.each([
    ['inventory_movements', ['Fecha', 'SKU', 'Producto', 'Tipo de movimiento', 'Cantidad']],
    ['inventory_movements', ['SKU', 'Producto', 'Entradas', 'Salidas', 'Cantidad']],
    ['purchases_history', ['Factura de compra', 'Fecha', 'Proveedor', 'SKU', 'Producto', 'Cantidad']],
    ['payments_history', ['Recibo de caja', 'Fecha', 'Cliente', 'Valor']],
  ])('%s nunca cae en un destino operativo: %j', async (kind, headers) => {
    const h = b1();
    const result = await h.service.classify({
      ...RUN,
      ai_disabled: true,
      // Not even when the person started from inventory adjustments.
      context_hint: 'inventory_adjustments',
      tables: [sheet('s1', rowsOf(headers))],
    });
    expect(table(result, 's1')).toMatchObject({ status: 'unsupported', unsupported_kind: kind, target: { key: null } });
    const cards = table(result, 's1').decisions;
    expect(cards.every((d) => d.status === 'resolved')).toBe(true);
    // No module on the card: by hand neither (§18.3).
    expect(cards.flatMap((d) => d.options.map((o) => o.value))).toEqual([`unsupported:${kind}`]);
  });

  describe('un kardex con las columnas reales de Ajustes', () => {
    const REAL: CascadeTargetSpec = { ...INVENTORY_SPEC, fields: [...INVENTORY_ADJUSTMENT_IMPORT_FIELDS] };
    const real = () => harness({ deferredKinds: IMPORT_DEFERRED_KINDS, catalog: new StaticCascadeTargetCatalog([...new RegistryCascadeTargetCatalog().list(), REAL]) });
    const kardex = (headers: string[]) => {
      const row = (i: number) =>
        headers.map((h) =>
          /fecha/i.test(h) ? `2025-11-0${i + 1}` : /cantidad/i.test(h) ? `${10 - i}` : /costo/i.test(h) ? '1200' : /tipo|motivo|e\/s|operaci/i.test(h) ? (i % 2 ? 'Salida' : 'Entrada') : /sku|c[oó]digo|referencia/i.test(h) ? `A${i}` : `Dato ${i}`,
        );
      return [headers, row(0), row(1), row(2)];
    };

    it.each([
      [['Fecha', 'SKU', 'Producto', 'Tipo', 'Cantidad', 'Bodega']],
      [['Fecha', 'Código', 'Producto', 'Motivo', 'Cantidad', 'Bodega']],
      [['Fecha', 'SKU', 'Tipo', 'Cantidad', 'Costo unitario']],
      [['Fecha', 'Código', 'Descripción', 'Tipo', 'Cantidad', 'Costo']],
      [['Fecha', 'Referencia', 'Producto', 'E/S', 'Cantidad', 'Bodega']],
      [['Fecha', 'SKU', 'Bodega origen', 'Bodega destino', 'Cantidad']],
      [['SKU', 'Tipo', 'Cantidad']],
    ])('%j queda como historial, sin ofrecer Ajustes', async (headers) => {
      for (const context_hint of [null, 'inventory_adjustments', 'products'] as const) {
        const result = await real().service.classify({ ...RUN, ai_disabled: true, context_hint, tables: [sheet('s1', kardex(headers))] });
        const t = table(result, 's1');
        expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'inventory_movements', target: { key: null } });
        expect(t.decisions.flatMap((d) => d.options.map((o) => o.value))).not.toContain('inventory_adjustments');
      }
    });

    it('un nuevo análisis no lo lleva al módulo que la persona eligió antes', async () => {
      const tables = [sheet('s1', kardex(['Fecha', 'SKU', 'Nombre', 'Tipo', 'Cantidad']))];
      const ref = cascadeTableRef(tables[0].source_id, tables[0].table_key);
      for (const target of ['inventory_adjustments', 'products']) {
        const result = await real().service.classify({ ...RUN, ai_disabled: true, person_targets: { [ref]: target }, tables });
        expect(table(result, 's1')).toMatchObject({ status: 'unsupported', unsupported_kind: 'inventory_movements', target: { key: null } });
      }
    });
  });

  it('con evidencia débil ni el clasificador ni lo recordado deciden: tarjeta abierta sin sugerencia', async () => {
    const h = b1({ respond: (id) => (id === 'target' ? { choice: 'products', confidence: 0.95 } : undefined) });
    const rows = [['Fecha', 'SKU', 'Nombre', 'Cantidad', 'Total'], ['2025-11-01', 'A1', 'Café', '2', '18000'], ['2025-11-02', 'B2', 'Té', '1', '7000']];
    const result = await h.service.classify({ ...RUN, context_hint: 'products', tables: [sheet('s1', rows)] });
    const t = table(result, 's1');
    expect(t).toMatchObject({ status: 'classified', target: { key: null } });
    expect(t.decisions).toContainEqual(expect.objectContaining({ kind: 'target', status: 'open', suggested: null, chosen: null }));
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('la firma del kardex reconoce cada nombre que Ajustes toma como su cantidad', () => {
    const quantity = INVENTORY_ADJUSTMENT_IMPORT_FIELDS.find((f) => f.key === 'quantity')!;
    for (const name of [quantity.label, ...(quantity.synonyms ?? [])]) {
      expect([name, historyEvidence(['SKU', 'Tipo Mov', name])]).toMatchObject([name, { level: 'strong', kind: 'inventory_movements' }]);
    }
  });

  describe('una lista de productos sin columnas propias de servicio o plato (columnas reales)', () => {
    const fieldsOf: Partial<Record<string, CascadeTargetSpec['fields']>> = {
      products: PRODUCTS_IMPORT_FIELDS,
      services: SERVICES_IMPORT_FIELDS,
      menu_items: MENU_ITEMS_IMPORT_FIELDS,
    };
    const profiles = new RegistryCascadeTargetCatalog().list();
    const real = profiles.map((s): CascadeTargetSpec => {
      const fields = fieldsOf[s.key];
      return fields ? { ...s, fields, required_groups: fields.filter((f) => f.required).map((f) => [f.key]) } : s;
    });
    const rows = (headers: string[]) => [
      headers,
      ...['Café', 'Té'].map((name, i) =>
        headers.map((h) => (/precio|costo/i.test(h) ? `${1000 * (i + 1)}` : /nombre/i.test(h) ? name : /duraci/i.test(h) ? '30' : `${h} ${i}`)),
      ),
    ];
    const run = async (specs: readonly CascadeTargetSpec[], headers: string[], context_hint: 'products' | null, sheet_name?: string) =>
      table(
        await harness({ deferredKinds: IMPORT_DEFERRED_KINDS, catalog: new StaticCascadeTargetCatalog(specs) }).service.classify({
          ...RUN,
          ai_disabled: true,
          context_hint,
          tables: [sheet('s1', rows(headers), sheet_name ? { sheet_name } : {})],
        }),
        's1',
      );

    it.each([
      [['Nombre', 'Descripción', 'Precio']],
      [['Descripción', 'Nombre', 'Precio']],
      [['Nombre', 'Descripción', 'Precio', 'Categoría']],
      [['Nombre', 'Descripción', 'Precio', 'Costo']],
      [['Nombre', 'Descripción', 'Precio', 'Estado']],
      // «Mínimo», «Máximo» and «Días» are also words of a service plan.
      [['Código', 'Nombre', 'Descripción', 'Precio', 'Stock mínimo', 'Stock máximo']],
    ])('%j carga en Productos, con el nombre en su campo', async (headers) => {
      for (const specs of [real, profiles]) {
        for (const [hint, name] of [[null, undefined], ['products', undefined], ['products', 'Productos']] as const) {
          // Without its handler, «Estado» ties Products with Customers: the context decides.
          if (specs !== real && !hint && headers.includes('Estado')) continue;
          const t = await run(specs, headers, hint, name);
          expect(t).toMatchObject({ status: 'classified', target: { key: 'products' } });
          // The legacy profile (no handler registered) has no «Descripción» of its own.
          if (specs !== real) continue;
          const field = (h: string) => t.column_map.find((c) => c.column === h)?.field;
          expect([field('Nombre'), field('Descripción'), field('Precio')]).toEqual(['name', 'description', 'base_price']);
        }
      }
    });

    it.each([
      [['Código', 'Nombre', 'Precio', 'Stock mínimo', 'Stock máximo']],
      [['Código', 'Nombre', 'Stock mínimo', 'Stock máximo', 'Stock actual', 'Precio']],
      [['Referencia', 'Nombre', 'Precio', 'Punto de reorden', 'Stock mínimo', 'Stock máximo']],
      [['Nombre', 'Precio', 'Mínimo', 'Máximo']],
      [['Código', 'Nombre', 'Precio', 'Días de garantía']],
    ])('%j no es un servicio por «mínimo», «máximo» o «días»', async (headers) => {
      for (const specs of [real, profiles]) {
        for (const [hint, name] of [[null, undefined], ['products', undefined], [null, 'Productos']] as const) {
          expect(await run(specs, headers, hint, name)).toMatchObject({ status: 'classified', target: { key: 'products' } });
        }
      }
    });

    it('solo «Descripción», sin «Nombre», sigue siendo el nombre del producto', async () => {
      const t = await run(real, ['Código', 'Descripción', 'Precio'], null);
      expect(t.column_map.map((c) => c.field)).toEqual(['sku', 'name', 'base_price']);
    });

    it('con una señal propia, o si la hoja lo dice, sigue en su módulo apagado', async () => {
      expect(await run(real, ['Servicio', 'Duración en días', 'Precio'], 'products')).toMatchObject({ deferred_kind: 'services' });
      expect(await run(real, ['Menú', 'Sección', 'Plato', 'Precio'], 'products')).toMatchObject({ deferred_kind: 'menu_items' });
      const named = await run(real, ['Nombre', 'Descripción', 'Precio'], 'products', 'Servicios');
      expect(named).toMatchObject({ deferred_kind: 'services' });
      // …and the person can still move it to Products.
      expect(named.decisions[0].options.map((o) => o.value)).toContain('products');
    });
  });

  it('un destino apagado sale como «próxima versión», nunca como el módulo que se le parece', async () => {
    const h = b1();
    const result = await h.service.classify({
      ...RUN,
      ai_disabled: true,
      tables: [sheet('s1', [['Código cuenta', 'Nombre cuenta'], ['1105', 'Caja'], ['1110', 'Bancos']])],
    });
    expect(table(result, 's1')).toMatchObject({ status: 'deferred', deferred_kind: 'chart_of_accounts', target: { key: null } });
  });

  it('O2 · productos se propone en «Crear»: lo repetido se elige, nunca cambia solo', async () => {
    const h = b1();
    const result = await h.service.classify({ ...RUN, ai_disabled: true, tables: [sheet('p', PRODUCT_TEMPLATE)] });
    expect(table(result, 'p').movement).toMatchObject({ kind: 'create', alternatives: expect.arrayContaining(['update', 'upsert']) });
  });

  it('O2 · el inventario pregunta entre inicial, conteo y ajuste', async () => {
    const h = b1();
    const result = await h.service.classify({
      ...RUN,
      ai_disabled: true,
      tables: [sheet('i', [['SKU', 'Cantidad'], ['A1', '10'], ['B2', '5']])],
    });
    const card = table(result, 'i').decisions.find((d) => d.kind === 'movement');
    expect(card).toMatchObject({ status: 'open', impact: 'high' });
    expect(card?.options.map((o) => o.value).sort()).toEqual(['initial_stock', 'stock_adjustment', 'stock_count']);
  });

  describe('si la entrega solo crea', () => {
    useImportScope({ existing_choices: ['keep'] }, []);
    it('productos solo crea y el inventario solo ofrece stock inicial', async () => {
      const h = b1();
      const result = await h.service.classify({
        ...RUN,
        ai_disabled: true,
        tables: [sheet('p', PRODUCT_TEMPLATE), sheet('i', [['SKU', 'Cantidad'], ['A1', '10'], ['B2', '5']])],
      });
      expect(table(result, 'p').movement.kind).toBe('create');
      const inventory = table(result, 'i');
      expect(inventory.target.key).toBe('inventory_adjustments');
      const card = inventory.decisions.find((d) => d.kind === 'movement');
      if (card) expect(card.options.map((o) => o.value)).toEqual(['initial_stock']);
      else expect(inventory.movement.kind).toBe('initial_stock');
    });
  });

  it('con ai_disabled hay 0 llamadas al clasificador aunque R no decida', async () => {
    const h = b1({ respond: oddResponder });
    const result = await h.service.classify({ ...RUN, ai_disabled: true, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(table(result, 's1').decisions.find((d) => d.kind === 'target')).toMatchObject({ status: 'open' });
  });
});

describe('Tablas que nadie clasifica (u6-21a)', () => {
  const row_ledger = { received: 1, first_row: 2, last_row: 2, discarded: [] };
  const STAFF = [['Nombre', 'Cédula', 'Cargo', 'Salario'], ['Ana Ruiz', '1020304050', 'Cajera', '1800000']];
  const classify = async (extra: Partial<CascadeTableInput>, rows = STAFF) => {
    const h = harness({ respond: () => ({ choice: 'products' }) });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows, extra)] });
    return { h, t: table(result, 's1') };
  };

  it('una hoja oculta queda aparte: sin IA, sin tarjeta, con su cuenta y su marca de nómina', async () => {
    const { h, t } = await classify({ set_aside: 'hidden_sheet', row_ledger });
    expect(t).toMatchObject({
      status: 'unsupported',
      unsupported_kind: 'hidden_sheet',
      is_payroll: true,
      row_ledger,
      column_map: [],
      decisions: [],
      classifier_payload: null,
    });
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(cascadeConfirmableTables([t])).toEqual([]);
  });

  it('su nombre se guarda enmascarado', async () => {
    const { t } = await classify({ set_aside: 'hidden_sheet', locator: 'ana.ruiz@correo.co 1020304050' });
    expect(t.locator).not.toMatch(/ana\.ruiz|1020304050/);
  });

  it('sin encabezados de empleados ni nómina no lleva la marca', async () => {
    const { t } = await classify({ set_aside: 'hidden_sheet' }, [['Código', 'Costo'], ['A1', '3000']]);
    expect(t.is_payroll).toBe(false);
  });

  it('una hoja que se llama nómina lleva la marca aunque sus columnas no lo digan; la lista de empleados, no (QUI-1471)', async () => {
    const paid = [['Cédula', 'Nombre', 'Valor pagado'], ['1020304050', 'Ana Ruiz', '1800000']];
    expect((await classify({ sheet_name: 'Nómina marzo' }, paid)).t.is_payroll).toBe(true);
    expect((await classify({ sheet_name: 'Pagos marzo' }, paid)).t.is_payroll).toBeUndefined();
    const { t } = await classify({ sheet_name: 'Nómina' });
    expect(t.deferred_kind ?? t.target.key).toBe('employees');
    expect(t.is_payroll).toBeUndefined();
  });

  it('una tabla solo con totales se registra omitida, sin tarjeta', async () => {
    const { t } = await classify({ set_aside: 'totals', row_ledger });
    expect(t).toMatchObject({ status: 'skipped', ignored_reason: 'totals', row_ledger, decisions: [] });
  });

  it('una tabla normal, «más adelante» o no soportada conserva su cuenta', async () => {
    for (const rows of [PRODUCT_TEMPLATE, STAFF, [['Activo fijo', 'Valor', 'Vida útil'], ['Nevera', '2000000', '10']]]) {
      expect((await classify({ row_ledger }, rows)).t.row_ledger).toEqual(row_ledger);
    }
  });
});

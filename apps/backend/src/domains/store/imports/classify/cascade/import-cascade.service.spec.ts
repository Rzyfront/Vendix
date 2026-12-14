import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import { IMPORT_CLASSIFIER_PROFILE } from '../../ai/import-ai.constants';
import { ImportClassifierQuotaService } from '../../ai/import-classifier-quota.service';
import type { ImportDeferredKind, ImportDeferredKindEntry } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { isClassifierSafeText } from '../masker';
import { MappingCacheService } from '../mapping-cache.service';
import { cascadeCanConfirm, cascadeConfirmableTables } from './can-confirm';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { IMPORT_CASCADE_MAX_K_CALLS } from './cascade.types';
import { formatDoubts, formatOpForChoice } from './format-ops';
import { ImportCascadeService } from './import-cascade.service';
import { ImportSourceProfileRegistry } from './source-profiles';
import {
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
    cachePrisma?: ReturnType<typeof memoryCachePrisma>;
    profiles?: ImportSourceProfileRegistry;
    usage?: typeof USAGE;
  } = {},
): Harness {
  const http = jest.fn(async (_url: string, init: { body: string }) => {
    if (options.httpStatus && options.httpStatus !== 200) return { status: options.httpStatus, json: async () => ({}) };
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
    catalog(options.extraSpecs),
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
    expect(open.map((d) => d.kind)).toEqual(['target', 'column', 'column', 'column']);
    expect(open.every((d) => d.suggested === null && d.suggested_by === null)).toBe(true);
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

  it('K sugiere el movimiento de stock pero no lo preselecciona', async () => {
    const h = harness({ respond: (id) => (id === 'movement' ? { choice: 'stock_count', confidence: 0.99 } : undefined) });
    const rows = [['SKU', 'Cantidad'], ['A1', '10'], ['B2', '5']];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(table(result, 's1').decisions.find((d) => d.kind === 'movement')).toMatchObject({
      status: 'open',
      suggested: 'stock_count',
      suggested_by: 'classifier',
      chosen: null,
    });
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
});

describe('ImportCascadeService · nivel C (caché de la tienda)', () => {
  it('segunda subida del mismo Excel → «Recordado», 0 llamadas; la caché no guarda ningún encabezado en claro', async () => {
    const cachePrisma = memoryCachePrisma();
    const first = harness({ respond: oddResponder, cachePrisma });
    await first.service.run({ ...RUN, tables: [sheet('s1', ODD_PRODUCTS)] });
    expect(first.http).toHaveBeenCalledTimes(1);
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
  });
});

describe('ImportCascadeService · tipos diferidos (SP4)', () => {
  const BANK: Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>> = {
    bank_statement: { label_key: 'imports.deferred.bank_statement', route: '/admin/accounting/bank-reconciliation', unit: 'u3-14' },
    expenses: { label_key: 'imports.deferred.expenses', route: '/admin/expenses', unit: 'u3-15' },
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
    expect(t).toMatchObject({ status: 'deferred', deferred_kind: 'expenses', decisions: [] });
    expect(t.target.decided_by).toBe('classifier');
    expect(cascadeCanConfirm(result.tables)).toBe(false);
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
    expect(t).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales', decisions: [] });
    expect(IMPORT_UNSUPPORTED_LABELS[t.unsupported_kind!]).toBe('Ventas históricas');
    expect(h.http).not.toHaveBeenCalled();
    expect(cascadeCanConfirm(result.tables)).toBe(true);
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
    expect(table(result, 's1').format_ops).toEqual([{ op: 'date_order', column: 'Fecha compra', order: 'dmy' }]);
  });

  it('tope 0 → 0 llamadas, format_ops vacío y la columna queda «Formato dudoso»', async () => {
    const h = harness({ paused: true });
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', DATES)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(t.format_ops).toEqual([]);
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
    expect(t.format_ops).toEqual([{ op: 'split', column: 'Producto', pattern: ' talla ', into: ['Producto', 'Talla'] }]);
    expect(t.column_map.map((c) => [c.column, c.field])).toEqual([
      ['Producto', 'name'],
      ['Talla', 'variant_size'],
      ['Precio', 'base_price'],
    ]);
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

describe('ImportCascadeService · columna Proveedor en productos', () => {
  it('deriva la tabla Proveedores (emparejar por NIT o nombre, o crear) y avisa el vínculo posterior', async () => {
    const h = harness({ paused: true });
    const rows = [
      ['Nombre', 'Sku', 'Precio', 'Proveedor', 'NIT proveedor'],
      ['Arroz', 'A1', '3000', 'Granos SAS', '900123456'],
      ['Frijol', 'F1', '5000', 'Granos SAS', '900123456'],
    ];
    const result = await h.service.classify({ ...RUN, tables: [sheet('s1', rows)] });
    expect(result.tables.map((t) => [t.table_id, t.target.key])).toEqual([
      ['s1', 'products'],
      ['s1~suppliers', 'suppliers'],
    ]);
    const products = table(result, 's1');
    expect(products.column_map.slice(3).map((c) => [c.column, c.field, c.decided_by])).toEqual([
      ['Proveedor', null, 'rule'],
      ['NIT proveedor', null, 'rule'],
    ]);
    expect(products.notices.map((n) => n.key)).toContain(IMPORT_CASCADE_NOTICES.productSupplierLinkLater);
    expect(products.decisions).toEqual([]);
    const derived = table(result, 's1~suppliers');
    expect(derived.derived).toEqual({
      from_table_id: 's1',
      from_columns: ['NIT proveedor', 'Proveedor'],
      match_by: ['tax_id', 'name'],
      on_missing: 'create',
    });
    expect(derived.column_map.map((c) => [c.column, c.field])).toEqual([
      ['NIT proveedor', 'tax_id'],
      ['Proveedor', 'name'],
    ]);
    expect(derived.notices).toEqual([{ key: IMPORT_CASCADE_NOTICES.productSupplierLinkLater }]);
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

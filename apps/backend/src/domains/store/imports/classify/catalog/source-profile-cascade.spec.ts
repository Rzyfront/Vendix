import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import { ImportClassifierQuotaService } from '../../ai/import-classifier-quota.service';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { cascadeCanConfirm } from '../cascade/can-confirm';
import type { CascadeTableInput, CascadeTableResult } from '../cascade/cascade.types';
import { ImportCascadeService } from '../cascade/import-cascade.service';
import { ImportSourceProfileRegistry } from '../cascade/source-profiles';
import { IMPORT_CASCADE_NOTICES } from '../cascade/target-labels';
import { catalogForSpecs } from './fixtures/catalog-specs.fixtures-spec';
import {
  ALEGRA_THIRD_PARTIES,
  OWN_EXCEL,
  SIIGO_NUBE_PRODUCTS,
  SIIGO_NUBE_THIRD_PARTIES,
  WORLD_OFFICE_TRIAL_BALANCE,
  type SourceExportFixture,
} from './fixtures/source-exports.fixtures-spec';
import {
  IMPORT_SOURCE_PROFILE_DEFINITIONS,
  ImportSourceProfileCatalog,
  sourceProfileColumnSemantics,
  sourceSystemDetectedText,
} from './source-profile-catalog';
import { sourceProfileUnmappedHeaders } from './source-profile-definition';

/**
 * u2-12 · acceptance through the REAL cascade (u2-02): the built-in profiles
 * registered by the Nest catalog at boot, the REAL classifier client (fake
 * HTTP) and the REAL quota service (fake pool). A recognised export costs 0
 * AI calls; an own Excel follows the cascade and, with cap 0, ends in
 * «Elige tú» without an error (D20).
 *
 * The specs use the COMPLETE fixtures (every column the system exports): the
 * columns a profile knows but the target has no field for («Referencia de
 * fábrica», «Celular»…) are settled by R as «No importar esta columna», so
 * they cost no K call and open no «Elige tú» card.
 */

/** Headers the fixture's profile sheet declares without a field. */
function unmappedOf(fixture: SourceExportFixture): string[] {
  const [system, version] = fixture.profile.split('@');
  const definition = IMPORT_SOURCE_PROFILE_DEFINITIONS.find((d) => d.system === system && d.version === version)!;
  return sourceProfileUnmappedHeaders(definition.sheets.find((x) => x.name === fixture.sheet)!);
}

const normalizer = new TableNormalizer({ today: '2026-12-13' });

function input(id: string, fixture: SourceExportFixture): CascadeTableInput {
  const [table] = normalizer.normalize({ table_key: id, locator: id, rows: fixture.rows });
  return { table_id: id, source_id: 1, table_key: id, locator: id, format: 'sheet', table, sheet_name: fixture.sheet_name };
}

/**
 * The declared path the analysis lane follows (handoff in
 * `source-profile-catalog.ts`): a first pass finds the header row, the
 * profile gives `column_semantics` for those headers, and the table is
 * normalized again with them.
 */
function declaredInput(id: string, fixture: SourceExportFixture, profiles: ImportSourceProfileRegistry): CascadeTableInput {
  const [first] = normalizer.normalize({ table_key: id, locator: id, rows: fixture.rows });
  const headers = first.columns.map((c) => c.header);
  const column_semantics = sourceProfileColumnSemantics(profiles, headers, fixture.sheet_name);
  expect(Object.keys(column_semantics).length).toBeGreaterThan(0);
  const [table] = normalizer.normalize({ table_key: id, locator: id, rows: fixture.rows, column_semantics });
  return { table_id: id, source_id: 1, table_key: id, locator: id, format: 'sheet', table, sheet_name: fixture.sheet_name };
}

function harness(options: { paused?: boolean } = {}) {
  const http = jest.fn(async () => ({
    status: 200,
    json: async () => ({ answers: {}, usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }),
  }));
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
  const quota = new ImportClassifierQuotaService(
    { eval: jest.fn().mockResolvedValue(1) } as any,
    { ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(null) } } as any,
    pool as any,
  );
  const profiles = new ImportSourceProfileRegistry();
  new ImportSourceProfileCatalog(profiles).onModuleInit();
  const service = new ImportCascadeService(catalogForSpecs(), classifier, quota, undefined, profiles, IMPORT_DEFERRED_KINDS);
  return { service, http, pool, profiles };
}

const RUN = { run_id: 7, run_public_id: 'run7', revision: 1, attempt: 1, store_id: 11, organization_id: 5, user_id: 2 };

function table(result: { tables: CascadeTableResult[] }, id: string): CascadeTableResult {
  const t = result.tables.find((x) => x.table_id === id);
  if (!t) throw new Error(`no table ${id}`);
  return t;
}

function detected(t: CascadeTableResult): string | null {
  const notice = t.notices.find((n) => n.key === IMPORT_CASCADE_NOTICES.sourceSystemDetected);
  return notice ? sourceSystemDetectedText(notice.params as { system: string; target: string }) : null;
}

// The profiles cover every module: they are proven with all of them open (O5).
useImportScope();

describe('perfiles de origen en la cascada · aceptación u2-12', () => {
  it('Siigo productos y Alegra terceros (exportación completa): nivel R, 0 llamadas de IA, «Detectado…» y ClassifiedTable mapeada y normalizada', async () => {
    const h = harness();
    const siigo = input('s1', SIIGO_NUBE_PRODUCTS);
    const alegra = input('s2', ALEGRA_THIRD_PARTIES);
    const terceros = input('s3', SIIGO_NUBE_THIRD_PARTIES);
    const result = await h.service.classify({ ...RUN, tables: [siigo, alegra, terceros] });

    // 0 AI calls even with the pool open: nothing was left for K.
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(result.k).toEqual({ calls: 0, tokens: 0, estimated: false });

    const s1 = table(result, 's1');
    expect(s1).toMatchObject({ status: 'classified', source_system: 'siigo' });
    expect(s1.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    // The repeated products are chosen one by one: the table creates (§18.4.3).
    expect(s1.movement).toMatchObject({ kind: 'create', decided_by: 'rule' });
    expect(detected(s1)).toBe('Detectado: exportación de Siigo · Productos');
    expect(s1.column_map.map((c) => [c.column, c.field, c.decided_by])).toEqual([
      ['Tipo de producto', 'product_type', 'rule'],
      ['Categoría de inventarios o servicios', 'category_names', 'rule'],
      ['Código del producto', 'sku', 'rule'],
      ['Nombre del producto o servicio', 'name', 'rule'],
      ['Inventariable', 'track_inventory', 'rule'],
      // Known to the profile, no Vendix field: «No importar», by rule.
      ['Referencia de fábrica', null, 'rule'],
      ['Código de barras', 'barcode', 'rule'],
      ['Unidad de medida DIAN', null, 'rule'],
      ['Impuesto cargo', 'tax_category_names', 'rule'],
      ['Precio de venta 1', 'base_price', 'rule'],
      ['Costo promedio', 'cost_price', 'rule'],
      ['Marca', 'brand_name', 'rule'],
      ['Descripción larga', 'description', 'rule'],
    ]);
    expect(s1.decisions).toEqual([]);
    // Amounts as numbers (Siigo writes «4.500,50»).
    const price = s1.column_map.find((c) => c.field === 'base_price')!.column_index!;
    expect(siigo.table!.rows.map((r) => r.cells[price].value)).toEqual([4500.5, 12900, 3200]);

    const s2 = table(result, 's2');
    expect(s2).toMatchObject({ status: 'classified', source_system: 'alegra' });
    expect(s2.target).toMatchObject({ key: 'customers', decided_by: 'rule', confidence: 1 });
    expect(detected(s2)).toBe('Detectado: exportación de Alegra · Clientes');
    expect(s2.column_map.every((c) => c.decided_by === 'rule' && c.confidence === 1)).toBe(true);
    expect(s2.column_map.filter((c) => !c.field).map((c) => c.column)).toEqual(unmappedOf(ALEGRA_THIRD_PARTIES));
    expect(s2.decisions).toEqual([]);
    // NIT normalized: number without DV, DV derived and matching the file.
    const nit = s2.column_map.find((c) => c.field === 'document_number')!.column_index!;
    expect(alegra.table!.rows.map((r) => r.cells[nit].document)).toEqual([
      expect.objectContaining({ kind: 'nit', number: '901555222', dv: '9' }),
      expect.objectContaining({ kind: 'nit', number: '830044781', dv: '4' }),
      expect.objectContaining({ kind: 'nit', number: '860512330', dv: '3' }),
    ]);

    // Dates in the system's order (Siigo writes d/m/a) read as ISO dates.
    const s3 = table(result, 's3');
    expect(detected(s3)).toBe('Detectado: exportación de Siigo · Clientes');
    expect(s3.decisions).toEqual([]);
    const created = s3.column_map.find((c) => c.column === 'Fecha de creación')!;
    expect(created).toMatchObject({ field: null, decided_by: 'rule' });
    expect(terceros.table!.rows.map((r) => r.cells[created.column_index!].value)).toEqual(['2024-03-15', '2023-11-28']);

    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('CSV de Loggro con miles con coma: «$25,000» es 25.000, y lo que solo trae grupos de tres cifras se pregunta', async () => {
    const h = harness({ paused: true });
    const loggro = declaredInput('s1', {
      ...SIIGO_NUBE_PRODUCTS,
      sheet_name: undefined,
      rows: [
        ['Código producto', 'Nombre producto', 'Categoría', 'Precio venta', 'Costo', 'Tipo impuesto'],
        ['P1', 'Nevera', 'Hogar', '$1,250,000', '$900,000', 'IVA'],
        ['P2', 'Olla', 'Hogar', '$25,000', '$12,500', 'IVA'],
        ['P3', 'Vaso', 'Hogar', '$8,500', '$4,000', 'IVA'],
      ],
    } as SourceExportFixture, h.profiles);
    const t = table(await h.service.classify({ ...RUN, tables: [loggro] }), 's1');
    expect(t.source_system).toBe('loggro');
    const at = (field: string) => t.column_map.find((c) => c.field === field)!.column_index!;
    expect(loggro.table!.rows.map((r) => r.cells[at('base_price')].value)).toEqual([1250000, 25000, 8500]);
    // The separator of the profile does not answer for the cost.
    expect(t.format_ops ?? []).toEqual([]);
    expect(t.doubtful_columns).toEqual(['Costo']);
  });

  it('camino declarado de punta a punta (perfil → column_semantics → normalizador → cascada): montos con coma decimal, NIT y fechas como dice el perfil, 0 IA', async () => {
    const h = harness();
    // Siigo writes «,» as decimal: «320,125» is 320.125, never 320125.
    const siigoRows = SIIGO_NUBE_PRODUCTS.rows.map((row, i) => (i === 3 ? row.map((v, j) => (j === 10 ? '320,125' : v)) : row));
    const siigo = declaredInput('s1', { ...SIIGO_NUBE_PRODUCTS, rows: siigoRows }, h.profiles);
    const alegra = declaredInput('s2', ALEGRA_THIRD_PARTIES, h.profiles);
    const terceros = declaredInput('s3', SIIGO_NUBE_THIRD_PARTIES, h.profiles);
    const result = await h.service.classify({ ...RUN, tables: [siigo, alegra, terceros] });

    expect(h.http).not.toHaveBeenCalled();
    expect(result.k).toEqual({ calls: 0, tokens: 0, estimated: false });

    const s1 = table(result, 's1');
    expect(detected(s1)).toBe('Detectado: exportación de Siigo · Productos');
    expect(s1.decisions).toEqual([]);
    const price = s1.column_map.find((c) => c.field === 'base_price')!.column_index!;
    const cost = s1.column_map.find((c) => c.field === 'cost_price')!.column_index!;
    expect(siigo.table!.columns[cost]).toMatchObject({ semantic: 'money', decimal_separator: ',' });
    expect(siigo.table!.columns[cost].decimal_ambiguous).toBeUndefined();
    expect(siigo.table!.rows.map((r) => r.cells[price].value)).toEqual([4500.5, 12900, 3200]);
    expect(siigo.table!.rows.map((r) => r.cells[cost].value)).toEqual([320.125, 9800.75, 2050]);
    expect(siigo.table!.rows.every((r) => r.cells.every((c) => !c.issue))).toBe(true);

    const s2 = table(result, 's2');
    expect(detected(s2)).toBe('Detectado: exportación de Alegra · Clientes');
    expect(s2.decisions).toEqual([]);
    const nit = s2.column_map.find((c) => c.field === 'document_number')!.column_index!;
    // Alegra contacts mix CC and NIT: declared `document`, the kind stays per cell.
    expect(alegra.table!.columns[nit]).toMatchObject({ semantic: 'document', confidence: 1 });
    expect(alegra.table!.rows.map((r) => r.cells[nit].document)).toEqual([
      expect.objectContaining({ kind: 'nit', number: '901555222', dv: '9' }),
      expect.objectContaining({ kind: 'nit', number: '830044781', dv: '4' }),
      expect.objectContaining({ kind: 'nit', number: '860512330', dv: '3' }),
    ]);

    const s3 = table(result, 's3');
    expect(s3.decisions).toEqual([]);
    const created = s3.column_map.find((c) => c.column === 'Fecha de creación')!.column_index!;
    expect(terceros.table!.columns[created]).toMatchObject({ semantic: 'date', date_order: 'dmy' });
    expect(terceros.table!.columns[created].date_ambiguous).toBeUndefined();
    expect(terceros.table!.rows.map((r) => r.cells[created].value)).toEqual(['2024-03-15', '2023-11-28']);
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('el balance de prueba de World Office queda como saldos iniciales (y el movimiento contable pregunta, D13)', async () => {
    const h = harness();
    const result = await h.service.classify({ ...RUN, tables: [input('s1', WORLD_OFFICE_TRIAL_BALANCE)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(t).toMatchObject({ status: 'classified', source_system: 'world_office' });
    expect(t.target).toMatchObject({ key: 'opening_balances', decided_by: 'rule', confidence: 1 });
    expect(detected(t)).toBe('Detectado: exportación de World Office · Saldos iniciales');
    expect(t.column_map.map((c) => c.field)).toEqual([
      'account_code',
      'account_name',
      'third_party_tax_id',
      'third_party_name',
      'previous_balance',
      'debit',
      'credit',
      'final_balance',
    ]);
    // Accounting is high impact: the person confirms the movement.
    expect(t.decisions).toEqual([
      expect.objectContaining({ kind: 'movement', impact: 'high', status: 'open', suggested: 'opening_balance' }),
    ]);
  });

  it('un Excel propio sin perfil sigue la cascada y, con tope 0, queda en «Elige tú» sin error', async () => {
    const h = harness({ paused: true });
    const result = await h.service.classify({ ...RUN, tables: [input('s1', OWN_EXCEL)] });
    const t = table(result, 's1');
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).toHaveBeenCalled();
    expect(t.source_system).toBeUndefined();
    expect(detected(t)).toBeNull();
    expect(t.target).toMatchObject({ key: null, decided_by: 'user', reason: 'pool_paused' });
    expect(t.decisions).toContainEqual(expect.objectContaining({ kind: 'target', status: 'open', suggested: null }));
    expect(cascadeCanConfirm(result.tables)).toBe(false);
  });

  it('una columna que el perfil no conoce (y solo esa) sigue a K; con tope 0 queda en «Elige tú»', async () => {
    const base = SIIGO_NUBE_PRODUCTS;
    const withExtra: SourceExportFixture = {
      ...base,
      rows: base.rows.map((row, i) =>
        i < 2 ? row : [...row, i === 2 ? 'Ubicación en bodega' : `Estante ${i}`],
      ),
    };
    const extraOf = (t: CascadeTableResult) => t.column_map.find((c) => c.column === 'Ubicación en bodega')!;

    // Pool open: R decides the table and the known columns; K is asked only
    // for the unknown one.
    const open = harness();
    const withAi = table(await open.service.classify({ ...RUN, tables: [input('s1', withExtra)] }), 's1');
    expect(open.http).toHaveBeenCalledTimes(1);
    expect(withAi.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    expect(withAi.column_map.filter((c) => c.decided_by === 'rule')).toHaveLength(13);
    expect(extraOf(withAi).decided_by).not.toBe('rule');

    // Cap 0: same table and columns, the unknown one is a «Elige tú» card.
    const paused = harness({ paused: true });
    const capped = table(await paused.service.classify({ ...RUN, tables: [input('s1', withExtra)] }), 's1');
    expect(paused.http).not.toHaveBeenCalled();
    expect(capped.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(capped.column_map.filter((c) => c.decided_by === 'rule')).toHaveLength(13);
    expect(extraOf(capped)).toMatchObject({ field: null, decided_by: 'user' });
    expect(capped.decisions).toEqual([
      expect.objectContaining({ kind: 'column', column: 'Ubicación en bodega', status: 'open', suggested: null }),
    ]);
  });

  it('exportación completa: las columnas conocidas sin campo las resuelve R como «No importar» (0 llamadas de K, sin tarjetas)', async () => {
    const unmapped = unmappedOf(SIIGO_NUBE_PRODUCTS);
    expect(unmapped).toEqual(['Referencia de fábrica', 'Unidad de medida DIAN']);
    const open = harness();
    const result = await open.service.classify({ ...RUN, tables: [input('s1', SIIGO_NUBE_PRODUCTS)] });
    const t = table(result, 's1');
    expect(open.http).not.toHaveBeenCalled();
    expect(result.k).toEqual({ calls: 0, tokens: 0, estimated: false });
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(t.column_map.every((c) => c.decided_by === 'rule' && c.confidence === 1)).toBe(true);
    expect(t.column_map.filter((c) => !c.field).map((c) => c.column)).toEqual(unmapped);
    expect(t.decisions).toEqual([]);
    expect(cascadeCanConfirm(result.tables)).toBe(true);
  });

  it('con tope 0 un perfil reconocido no pierde nada (D20): mismo destino, mismo mapeo y 0 decisiones que con IA', async () => {
    for (const fixture of [SIIGO_NUBE_PRODUCTS, ALEGRA_THIRD_PARTIES, SIIGO_NUBE_THIRD_PARTIES]) {
      const open = table(await harness().service.classify({ ...RUN, tables: [input('s1', fixture)] }), 's1');
      const paused = harness({ paused: true });
      const cappedRun = await paused.service.classify({ ...RUN, tables: [input('s1', fixture)] });
      const capped = table(cappedRun, 's1');
      expect(paused.http).not.toHaveBeenCalled();
      expect(capped.target).toEqual(open.target);
      expect(capped.column_map).toEqual(open.column_map);
      expect(capped.decisions).toEqual([]);
      expect(cascadeCanConfirm(cappedRun.tables)).toBe(true);
    }
  });
});

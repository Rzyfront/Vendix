import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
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
  WORLD_OFFICE_TRIAL_BALANCE,
  type SourceExportFixture,
} from './fixtures/source-exports.fixtures-spec';
import {
  IMPORT_SOURCE_PROFILE_DEFINITIONS,
  ImportSourceProfileCatalog,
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
 * BLOQUEO u2-02: the columns a profile knows but the target has no field for
 * («Referencia de fábrica», «Celular»…) cannot reach the registry
 * (`SourceProfileSheet` carries only header → field), so in a FULL export
 * they go to K and, with cap 0, stay as «Elige tú» cards. The specs below pin
 * that real behaviour with the complete fixtures; the 0-AI acceptance holds
 * for the export with only the columns Vendix stores.
 */

/** The fixture with only the columns its profile maps to a field. */
function mappedOnly(fixture: SourceExportFixture): SourceExportFixture {
  const unmapped = new Set(unmappedOf(fixture));
  const header = fixture.rows.findIndex((row) => row.length > 1);
  const keep = fixture.rows[header].map((h, i) => (unmapped.has(h) ? -1 : i)).filter((i) => i >= 0);
  return {
    ...fixture,
    rows: fixture.rows.map((row, r) => (r < header ? row : keep.map((i) => row[i]))),
  };
}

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
  return { service, http, pool };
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

describe('perfiles de origen en la cascada · aceptación u2-12', () => {
  it('Siigo productos y Alegra terceros (columnas con campo): nivel R, 0 llamadas de IA, «Detectado…» y ClassifiedTable mapeada y normalizada', async () => {
    const h = harness();
    const siigo = input('s1', mappedOnly(SIIGO_NUBE_PRODUCTS));
    const alegra = input('s2', mappedOnly(ALEGRA_THIRD_PARTIES));
    const result = await h.service.classify({ ...RUN, tables: [siigo, alegra] });

    // 0 AI calls even with the pool open: nothing was left for K.
    expect(h.http).not.toHaveBeenCalled();
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(result.k).toEqual({ calls: 0, tokens: 0, estimated: false });

    const s1 = table(result, 's1');
    expect(s1).toMatchObject({ status: 'classified', source_system: 'siigo' });
    expect(s1.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(s1.movement).toMatchObject({ kind: 'upsert', decided_by: 'rule' });
    expect(detected(s1)).toBe('Detectado: exportación de Siigo · Productos');
    expect(s1.column_map.map((c) => [c.column, c.field, c.decided_by])).toEqual([
      ['Tipo de producto', 'product_type', 'rule'],
      ['Categoría de inventarios o servicios', 'category_names', 'rule'],
      ['Código del producto', 'sku', 'rule'],
      ['Nombre del producto o servicio', 'name', 'rule'],
      ['Inventariable', 'track_inventory', 'rule'],
      ['Código de barras', 'barcode', 'rule'],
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
    expect(s2.column_map.every((c) => c.decided_by === 'rule' && c.field)).toBe(true);
    expect(s2.decisions).toEqual([]);
    // NIT normalized: number without DV, DV derived and matching the file.
    const nit = s2.column_map.find((c) => c.field === 'document_number')!.column_index!;
    expect(alegra.table!.rows.map((r) => r.cells[nit].document)).toEqual([
      expect.objectContaining({ kind: 'nit', number: '901555222', dv: '9' }),
      expect.objectContaining({ kind: 'nit', number: '830044781', dv: '4' }),
      expect.objectContaining({ kind: 'nit', number: '860512330', dv: '3' }),
    ]);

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
    const base = mappedOnly(SIIGO_NUBE_PRODUCTS);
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
    expect(withAi.column_map.filter((c) => c.decided_by === 'rule')).toHaveLength(11);
    expect(extraOf(withAi).decided_by).not.toBe('rule');

    // Cap 0: same table and columns, the unknown one is a «Elige tú» card.
    const paused = harness({ paused: true });
    const capped = table(await paused.service.classify({ ...RUN, tables: [input('s1', withExtra)] }), 's1');
    expect(paused.http).not.toHaveBeenCalled();
    expect(capped.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(capped.column_map.filter((c) => c.decided_by === 'rule')).toHaveLength(11);
    expect(extraOf(capped)).toMatchObject({ field: null, decided_by: 'user' });
    expect(capped.decisions).toEqual([
      expect.objectContaining({ kind: 'column', column: 'Ubicación en bodega', status: 'open', suggested: null }),
    ]);
  });

  it('exportación completa (BLOQUEO u2-02): R decide destino y columnas con campo; solo las conocidas sin campo van a K', async () => {
    const unmapped = unmappedOf(SIIGO_NUBE_PRODUCTS);
    expect(unmapped).toEqual(['Referencia de fábrica', 'Unidad de medida DIAN']);
    const open = harness();
    const t = table(await open.service.classify({ ...RUN, tables: [input('s1', SIIGO_NUBE_PRODUCTS)] }), 's1');
    // One K call per table, only for the known columns without a field.
    expect(open.http).toHaveBeenCalledTimes(1);
    expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule', confidence: 1 });
    expect(detected(t)).toBe('Detectado: exportación de Siigo · Productos');
    expect(t.column_map.filter((c) => c.decided_by === 'rule')).toHaveLength(11);
    expect(t.column_map.filter((c) => c.decided_by !== 'rule').map((c) => c.column)).toEqual(unmapped);
  });

  it('con tope 0 un perfil reconocido conserva destino y mapeo (D20); las conocidas sin campo quedan en «Elige tú» (BLOQUEO u2-02)', async () => {
    for (const fixture of [SIIGO_NUBE_PRODUCTS, ALEGRA_THIRD_PARTIES]) {
      const open = table(await harness().service.classify({ ...RUN, tables: [input('s1', fixture)] }), 's1');
      const paused = harness({ paused: true });
      const capped = table(await paused.service.classify({ ...RUN, tables: [input('s1', fixture)] }), 's1');
      expect(paused.http).not.toHaveBeenCalled();
      expect(capped.target).toEqual(open.target);
      const byRule = (t: CascadeTableResult) => t.column_map.filter((c) => c.decided_by === 'rule');
      expect(byRule(capped)).toEqual(byRule(open));
      expect(capped.decisions).toEqual(
        unmappedOf(fixture).map((column) => expect.objectContaining({ kind: 'column', column, status: 'open', suggested: null })),
      );
    }
    // The export with only the columns Vendix stores loses nothing at all.
    const trimmed = mappedOnly(SIIGO_NUBE_PRODUCTS);
    const open = await harness().service.classify({ ...RUN, tables: [input('s1', trimmed)] });
    const capped = await harness({ paused: true }).service.classify({ ...RUN, tables: [input('s1', trimmed)] });
    expect(table(capped, 's1').column_map).toEqual(table(open, 's1').column_map);
    expect(table(capped, 's1').decisions).toEqual([]);
  });
});

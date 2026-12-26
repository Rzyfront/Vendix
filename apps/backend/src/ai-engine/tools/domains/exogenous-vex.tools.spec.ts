import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { ExogenousConfigService } from '../../../domains/store/exogenous/config/exogenous-config.service';
import { ExogenousConfigScopeService } from '../../../domains/store/exogenous/config/exogenous-config-scope.service';
import { ExogenousEngineService } from '../../../domains/store/exogenous/engine/exogenous-engine.service';
import { ExogenousValidationService } from '../../../domains/store/exogenous/engine/exogenous-validation.service';
import {
  ExogenousPreviewService,
  NOT_GUARANTEED_NOTICE,
} from '../../../domains/store/exogenous/engine/exogenous-preview.service';
import { BLOCKED_FORMAT_NOTICE } from '../../../domains/store/exogenous/exogenous-generator.service';
import {
  CTX,
  ENTITY,
  NIT_A,
  ORG,
  buildLedger,
  createFakeExogenousDb,
  hashExogenousTables,
  type LedgerOptions,
} from '../../../testing/exogenous-ledger.fixture';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { OFFICIAL_FILE_PENDING, createExogenousVexTools } from './exogenous-vex.tools';

/**
 * FV5 · TV5 (R1 · RV1.1) — Vex en formatos y exógena. Specs con efectos sobre
 * los servicios REALES de FF1/FF2 (configuración, motor, validaciones y vista
 * previa) y el libro en memoria de FF2, a través del registro real:
 *  - las consultas y la exportación no escriben (hash de las tablas de
 *    exógena igual antes y después);
 *  - los bloqueantes son los del motor, no otra versión de las reglas;
 *  - sin permiso → 403 (AI_AGENT_004) y nada corre;
 *  - la asignación muestra antes/después y el tope, y al aplicar audita;
 *  - formatos bloqueados y 2026 no garantizado; sin ids (DT-68).
 */
const ALL_PERMISSIONS = [
  'store:exogenous:config:read',
  'store:exogenous:config:write',
  'store:exogenous:preview',
];
const userCtx = (permissions = ALL_PERMISSIONS) => ({
  user_id: CTX.user_id,
  store_id: 7,
  organization_id: ORG,
  permissions,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
});
const scope = <T>(work: () => Promise<T>, permissions?: string[]) =>
  RequestContextService.runIsolated(userCtx(permissions), work) as Promise<T>;

function build(
  over: { ledger?: LedgerOptions; fiscal_scope?: 'STORE' | 'ORGANIZATION'; preview?: any } = {},
) {
  const db = createFakeExogenousDb(buildLedger(over.ledger));
  const fiscalScope = {
    getFiscalScope: jest.fn().mockResolvedValue(over.fiscal_scope ?? 'STORE'),
    findFiscalAccountingEntityId: jest.fn().mockResolvedValue(ENTITY),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: ENTITY }),
  };
  const scopeService = new ExogenousConfigScopeService(fiscalScope as any);
  const configService = new ExogenousConfigService(db.client);
  const engine = new ExogenousEngineService(db.client, configService);
  const previewService =
    over.preview ?? new ExogenousPreviewService(engine, new ExogenousValidationService(db.client));
  // Las escrituras del servicio (con su historial) tienen su propio spec de
  // FF1; aquí se registra qué se pidió guardar.
  const updateConcept = jest
    .spyOn(configService, 'updateConcept')
    .mockImplementation(async () => ({ version: 4 }) as any);
  const updateMinorAmountBasis = jest
    .spyOn(configService, 'updateMinorAmountBasis')
    .mockImplementation(async () => ({ version: 5 }) as any);
  const s3 = {
    uploadFile: jest.fn().mockResolvedValue(undefined),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.example/firmada'),
  };

  const audit: any[] = [];
  const prisma = {
    audit_logs: { create: jest.fn(async ({ data }: any) => (audit.push(data), data)) },
    organizations: { findUnique: jest.fn(async () => ({ name: 'Tech Solutions', fiscal_scope: 'STORE' })) },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(new AuditService(prisma as any), prisma as any);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(
    createExogenousVexTools({
      scopeService,
      fiscalScope: fiscalScope as any,
      configService,
      previewService,
      s3,
    }),
  );
  return {
    db,
    registry,
    confirmations,
    audit,
    s3,
    fiscalScope,
    previewService,
    configService,
    updateConcept,
    updateMinorAmountBasis,
  };
}

const read = async (registry: AIToolRegistry, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await registry.executeTool(tool, args));

async function proposal(registry: AIToolRegistry, tool: string, args: Record<string, unknown>) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

const apply = async (registry: AIToolRegistry, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await registry.executeTool(tool, args, { confirmationToken: 'tok' }));

const READ_TOOLS: Array<[string, Record<string, unknown>]> = [
  ['list_exogenous_configs', { fiscal_year: 2026 }],
  ['validate_exogenous_readiness', { fiscal_year: 2026, format_code: '1001' }],
  ['preview_exogenous_format', { fiscal_year: 2026, format_code: '1001' }],
  ['export_exogenous_report', { fiscal_year: 2026, format_code: '1001' }],
];
const MAPPING_ARGS = {
  fiscal_year: 2026,
  format_code: '1001',
  concept_code: '5002',
  rules: [{ column_code: 'pago_deducible', account_pattern: '511025', match_type: 'EXACT', movement: 'DEBIT' }],
};

describe('FV5 · contrato y permisos', () => {
  it('cada herramienta exige el permiso de la pantalla que reusa (nunca eleva)', () => {
    const { registry } = build();
    expect(
      Object.fromEntries(
        [...READ_TOOLS.map(([n]) => n), 'configure_exogenous_mapping'].map((n) => [
          n,
          registry.get(n)?.requiredPermissions,
        ]),
      ),
    ).toEqual({
      list_exogenous_configs: ['store:exogenous:config:read'],
      validate_exogenous_readiness: ['store:exogenous:preview'],
      preview_exogenous_format: ['store:exogenous:preview'],
      export_exogenous_report: ['store:exogenous:preview'],
      configure_exogenous_mapping: ['store:exogenous:config:write'],
    });
    for (const [name] of READ_TOOLS) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
    }
    const write = registry.get('configure_exogenous_mapping');
    expect(write?.requiresConfirmation).toBe(true);
    expect(write?.fiscalResponsibility).toBe('strict');
  });

  it.each([...READ_TOOLS, ['configure_exogenous_mapping', MAPPING_ARGS] as [string, Record<string, unknown>]])(
    '%s sin permiso → 403 y no consulta ni escribe nada',
    (tool, args) =>
      scope(async () => {
        const { db, registry, s3, previewService, confirmations, updateConcept } = build();
        const spy = jest.spyOn(previewService, 'preview');
        const error: any = await registry.executeTool(tool, args).catch((e) => e);
        expect(error?.errorCode).toBe('AI_AGENT_004');
        expect(error?.getStatus?.()).toBe(403);
        expect(spy).not.toHaveBeenCalled();
        expect(s3.uploadFile).not.toHaveBeenCalled();
        expect(confirmations.issue).not.toHaveBeenCalled();
        expect(updateConcept).not.toHaveBeenCalled();
        expect(db.writes).toEqual([]);
      }, ['store:sales:read']),
  );
});

describe('list_exogenous_configs', () => {
  it('lista la configuración del año con versión, plantilla y tope, sin ids', () =>
    scope(async () => {
      const { db, registry } = build();
      const before = hashExogenousTables(db.tables);
      const answer = await read(registry, 'list_exogenous_configs', { fiscal_year: 2026 });

      expect(answer).toMatchObject({
        fiscal_year: 2026,
        notice: NOT_GUARANTEED_NOTICE,
        editable_from_store: true,
        formats: [
          {
            format_code: '1001',
            name: 'Pagos o abonos en cuenta y retenciones practicadas',
            status: 'Configurado',
            config_version: 3,
            template_version: 1,
            format_version: '10',
            minor_amount_basis: 'Sobre el total del tercero',
          },
        ],
      });
      expect(JSON.stringify(answer)).not.toMatch(/"id"|_id"|accounting_entity/);
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }));

  it('bajo fiscal_scope ORGANIZATION se ve en solo lectura', () =>
    scope(async () => {
      const { registry } = build({ fiscal_scope: 'ORGANIZATION' });
      const answer = await read(registry, 'list_exogenous_configs', { fiscal_year: 2026 });
      expect(answer.editable_from_store).toBe(false);
      expect(answer.read_only_reason).toMatch(/la configura la organización/);
    }));
});

describe('validate_exogenous_readiness · los bloqueantes del motor', () => {
  it('devuelve exactamente los bloqueantes y advertencias del motor de FF2 y no deja generar', () =>
    scope(async () => {
      const { db, registry, previewService } = build({ ledger: { unassigned_5115: 50_000 } });
      const engine = await previewService.preview(CTX, 2026, '1001');
      const before = hashExogenousTables(db.tables);
      const answer = await read(registry, 'validate_exogenous_readiness', {
        fiscal_year: 2026,
        format_code: '1001',
      });

      expect(engine.validations.blocking.length).toBeGreaterThan(0);
      expect(answer.blocking.map((b: any) => b.message)).toEqual(
        engine.validations.blocking.map((b) => b.message),
      );
      expect(answer.warnings.map((w: any) => w.message)).toEqual(
        engine.validations.warnings.map((w) => w.message),
      );
      expect(answer.blocking.map((b: any) => b.fix)).toEqual(
        engine.validations.blocking.map((b) => b.fix.label),
      );
      expect(answer.can_generate).toBe(false);
      expect(answer.generate_blocked_reason).toBe(engine.generate_blocked_reason);
      expect(answer.summary).toBe(
        `Hay ${engine.validations.blocking.length} bloqueante(s): no se puede generar hasta corregirlos.`,
      );
      expect(answer.notice).toBe(NOT_GUARANTEED_NOTICE);
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }));

  it.each(['1005', '1006', '1008', '1009'])('el formato %s sigue bloqueado', (format_code) =>
    scope(async () => {
      const { registry, previewService } = build();
      const spy = jest.spyOn(previewService, 'preview');
      const answer = await read(registry, 'validate_exogenous_readiness', { fiscal_year: 2026, format_code });
      expect(answer.error).toBe(`El formato ${format_code} sigue bloqueado: ${BLOCKED_FORMAT_NOTICE}`);
      expect(spy).not.toHaveBeenCalled();
    }));
});

describe('preview_exogenous_format · no escribe', () => {
  it('terceros × columnas con totales iguales al motor; el hash de las tablas no cambia', () =>
    scope(async () => {
      const { db, registry, previewService, confirmations } = build();
      const engine = await previewService.preview(CTX, 2026, '1001');
      const before = hashExogenousTables(db.tables);
      const answer = await read(registry, 'preview_exogenous_format', {
        fiscal_year: 2026,
        format_code: '1001',
      });

      expect(answer.rows.map((r: any) => [r.concept_code, r.third_party.nit, r.cells, r.total])).toEqual(
        engine.rows.map((r) => [r.concept_code, r.third_party.nit, r.cells, r.total]),
      );
      expect(answer.totals).toEqual({
        'Pago o abono en cuenta deducible': engine.totals.pago_deducible,
        'Retención en la fuente practicada en renta': engine.totals.ret_renta,
      });
      expect(answer.grand_total).toBe(engine.grand_total);
      expect(answer.can_generate).toBe(false);
      expect(answer.writes).toBe(false);
      expect(answer.notice).toBe(NOT_GUARANTEED_NOTICE);
      expect(JSON.stringify(answer)).not.toMatch(/"id"|_id"|accounting_entity/);
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
      expect(confirmations.issue).not.toHaveBeenCalled();
    }));

  it('detalle por celda hasta las líneas de asiento, sin escribir', () =>
    scope(async () => {
      const { db, registry } = build();
      const before = hashExogenousTables(db.tables);
      const cell = await read(registry, 'preview_exogenous_format', {
        fiscal_year: 2026,
        format_code: '1001',
        concept_code: '5002',
        nit: `${NIT_A.slice(0, 3)}.${NIT_A.slice(3, 6)}.${NIT_A.slice(6)}-7`,
        column_code: 'pago_deducible',
      });
      expect(cell).toMatchObject({
        concept: '5002 · Honorarios',
        column: 'Pago o abono en cuenta deducible',
        amount: 1_000_000,
        lines_total: 1,
        writes: false,
      });
      expect(cell.lines[0]).toMatchObject({
        origin: 'Contabilidad',
        date: '2026-03-01',
        account_code: '511025',
        debit: 1_000_000,
        amount: 1_000_000,
      });
      expect(cell.lines[0].entry_number).toMatch(/^CE-/);
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }));
});

describe('export_exogenous_report · sin tarjeta', () => {
  it('sube el Excel del motor, sin confirmación; con bloqueantes no hay archivo oficial y se dicen cuáles', () =>
    scope(async () => {
      const { db, registry, s3, previewService, confirmations, audit } = build();
      const engine = await previewService.preview(CTX, 2026, '1001');
      const before = hashExogenousTables(db.tables);
      const answer = await read(registry, 'export_exogenous_report', { fiscal_year: 2026, format_code: '1001' });

      expect(s3.uploadFile).toHaveBeenCalledTimes(1);
      const [buffer, key, mime] = s3.uploadFile.mock.calls[0];
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(key).toMatch(/^vex-exports\/stores\/7\/.+vista_previa_exogena_1001_2026/);
      expect(mime).toMatch(/spreadsheetml/);
      expect(answer).toMatchObject({
        s3_key: key,
        minor_amount_basis: 'Sobre el total del tercero',
        rows: engine.rows.length,
        grand_total: engine.grand_total,
        official_file: null,
        official_file_reason: engine.generate_blocked_reason,
        notice: NOT_GUARANTEED_NOTICE,
      });
      expect(answer.blocking.map((b: any) => b.message)).toEqual(
        engine.validations.blocking.map((b) => b.message),
      );
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(audit).toHaveLength(0);
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }));

  it.each(['total_tercero', 'por_columna'] as const)(
    'respeta el tope de cuantías menores configurado (%s): cifras iguales al motor con esa base',
    (basis) =>
      scope(async () => {
        const { registry, previewService } = build({ ledger: { minor_amount_basis: basis } });
        const engine = await previewService.preview(CTX, 2026, '1001');
        const answer = await read(registry, 'export_exogenous_report', { fiscal_year: 2026, format_code: '1001' });
        expect(answer.minor_amount_basis).toBe(
          basis === 'total_tercero' ? 'Sobre el total del tercero' : 'Por columna',
        );
        expect(answer.rows).toBe(engine.rows.length);
        expect(answer.grand_total).toBe(engine.grand_total);
      }),
  );

  it('revisión limpia en un año garantizado: aún sin archivo oficial, lo dice y entrega el Excel', () =>
    scope(async () => {
      const clean = {
        preview: jest.fn().mockResolvedValue({
          fiscal_year: 2027,
          format: { code: '1001', name: 'Pagos', format_version: '10', dian_resolution: 'Res', config_version: 1 },
          notice: null,
          columns: [],
          rows: [],
          totals: {},
          grand_total: 0,
          validations: { blocking: [], warnings: [] },
          review_clean: true,
          can_generate: true,
          generate_blocked_reason: null,
        }),
        cellDetail: jest.fn(),
        exportXlsx: jest.fn().mockResolvedValue({ buffer: Buffer.from('x'), filename: 'vista_previa_exogena_1001_2027.xlsx' }),
      };
      const { registry, s3, configService } = build({ preview: clean });
      jest.spyOn(configService, 'getConfig').mockResolvedValue({ minor_amount_basis: 'total_tercero' } as any);
      const answer = await read(registry, 'export_exogenous_report', { fiscal_year: 2027, format_code: '1001' });
      expect(answer.official_file).toBeNull();
      expect(answer.official_file_reason).toBe(OFFICIAL_FILE_PENDING);
      expect(answer.notice).toBeUndefined();
      expect(s3.uploadFile).toHaveBeenCalledTimes(1);
    }));

  it('un formato bloqueado no se exporta', () =>
    scope(async () => {
      const { registry, s3 } = build();
      const answer = await read(registry, 'export_exogenous_report', { fiscal_year: 2026, format_code: '1008' });
      expect(answer.error).toMatch(/1008 sigue bloqueado/);
      expect(s3.uploadFile).not.toHaveBeenCalled();
    }));
});

/** La configuración que se lee DESPUÉS de guardar; hasta entonces, la real. */
function savedAs(
  { configService, updateConcept }: ReturnType<typeof build>,
  saved: object | Error,
) {
  const real = configService.getConfig.bind(configService);
  jest.spyOn(configService, 'getConfig').mockImplementation(async (...args) => {
    if (!updateConcept.mock.calls.length) return real(...args);
    if (saved instanceof Error) throw saved;
    return saved as any;
  });
}
const savedRule = (account_pattern: string) => ({
  concept_code: '5002',
  column_code: 'pago_deducible',
  source: 'ACCOUNTING',
  account_pattern,
  match_type: 'PREFIX',
  exclude: false,
  movement: 'DEBIT',
});

describe('configure_exogenous_mapping · vista previa + confirmación', () => {
  it('la propuesta muestra antes/después con nombres y la opción del tope, sin escribir', () =>
    scope(async () => {
      const { db, registry, confirmations, updateConcept } = build();
      const before = hashExogenousTables(db.tables);
      const { error, preview } = await proposal(registry, 'configure_exogenous_mapping', MAPPING_ARGS);

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(preview.fiscalResponsibility).toBe('strict');
      expect(preview.target).toBe('Exógena 2026 · formato 1001 · Pagos o abonos en cuenta y retenciones practicadas');
      expect(preview.changes).toEqual([
        {
          field: 'concept_5002',
          label: 'Concepto 5002 · Honorarios',
          from: [
            '«Pago o abono en cuenta deducible» ← cuenta 5110 y subcuentas, débitos',
            '«Pago o abono en cuenta deducible» excluye la cuenta 511095 y subcuentas',
            '«Retención en la fuente practicada en renta» ← cuenta 236515 y subcuentas, créditos',
          ],
          to: [
            '«Pago o abono en cuenta deducible» ← cuenta 5110 y subcuentas, débitos',
            '«Pago o abono en cuenta deducible» excluye la cuenta 511095 y subcuentas',
            '«Retención en la fuente practicada en renta» ← cuenta 236515 y subcuentas, créditos',
            '«Pago o abono en cuenta deducible» ← cuenta 511025 (exacta), débitos',
          ],
        },
        {
          field: 'minor_amount_basis',
          label: 'Tope de cuantías menores',
          from: 'Sobre el total del tercero',
          to: 'Sobre el total del tercero',
        },
      ]);
      expect(preview.message).toContain(NOT_GUARANTEED_NOTICE);
      expect(JSON.stringify(preview)).not.toMatch(/"id"|_id"|accounting_entity/);
      expect(updateConcept).not.toHaveBeenCalled();
      expect(hashExogenousTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }));

  it('al confirmar guarda con el servicio de la pantalla (historial) y deja la auditoría antes/después', () =>
    scope(async () => {
      const store = build();
      const { registry, updateConcept, updateMinorAmountBasis, audit } = store;
      savedAs(store, {
        version: 9,
        minor_amount_basis: 'por_columna',
        rules: [savedRule('511030')],
      });
      const answer = await apply(registry, 'configure_exogenous_mapping', {
        ...MAPPING_ARGS,
        minor_amount_basis: 'por_columna',
      });

      expect(updateConcept).toHaveBeenCalledTimes(1);
      const [ctx, year, code, concept, dto] = updateConcept.mock.calls[0];
      expect(ctx).toEqual({ organization_id: ORG, accounting_entity_id: ENTITY, user_id: CTX.user_id });
      expect([year, code, concept]).toEqual([2026, '1001', '5002']);
      expect(dto.rules).toHaveLength(4);
      expect(dto.rules[3]).toMatchObject({ account_pattern: '511025', match_type: 'EXACT', movement: 'DEBIT' });
      expect(updateMinorAmountBasis).toHaveBeenCalledWith(ctx, 2026, '1001', { minor_amount_basis: 'por_columna' });
      expect(answer).toMatchObject({
        applied: true,
        config_version: 5,
        concept: '5002 · Honorarios',
        // Lo guardado, aunque no sea lo que se calculó antes de guardar.
        verificado: true,
        quedo: {
          version: 9,
          reglas: ['«Pago o abono en cuenta deducible» ← cuenta 511030 y subcuentas, débitos'],
          tope_cuantias_menores: 'Por columna',
        },
      });
      expect(JSON.stringify(answer)).not.toContain('511025');
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      const logged = JSON.stringify(audit[0]);
      expect(logged).toContain('Sobre el total del tercero');
      expect(logged).toContain('Por columna');
      expect(logged).toContain('cuenta 511025 (exacta)');
    }));

  it('si no puede releer la configuración, lo dice y no da las reglas por guardadas', () =>
    scope(async () => {
      const store = build();
      const { registry } = store;
      savedAs(store, new Error('timeout'));
      const answer = await apply(registry, 'configure_exogenous_mapping', MAPPING_ARGS);
      expect(answer).toMatchObject({ applied: true, verificado: false });
      expect(answer.error).toBeUndefined();
      expect(answer.nota).toMatch(/No lo repitas/);
      expect(JSON.stringify(answer)).not.toContain('511025');
    }));

  it('quitar una cuenta y cambiar solo el tope', () =>
    scope(async () => {
      const { registry, updateConcept, updateMinorAmountBasis } = build();
      await apply(registry, 'configure_exogenous_mapping', {
        fiscal_year: 2026,
        format_code: '1001',
        concept_code: '5002',
        mode: 'remove',
        rules: [{ column_code: 'pago_deducible', account_pattern: '511095', exclude: true, movement: 'DEBIT' }],
      });
      expect(updateConcept.mock.calls[0][4].rules.map((r: any) => r.account_pattern)).toEqual(['5110', '236515']);

      await apply(registry, 'configure_exogenous_mapping', {
        fiscal_year: 2026,
        format_code: '1001',
        minor_amount_basis: 'por_columna',
      });
      expect(updateConcept).toHaveBeenCalledTimes(1);
      expect(updateMinorAmountBasis).toHaveBeenCalledTimes(1);
    }));

  it('quitar no exige el movimiento de la regla', () =>
    scope(async () => {
      const { registry, updateConcept } = build();
      const answer = await apply(registry, 'configure_exogenous_mapping', {
        fiscal_year: 2026,
        format_code: '1001',
        concept_code: '5002',
        mode: 'remove',
        rules: [{ column_code: 'ret_renta', account_pattern: '236515' }],
      });
      expect(answer.applied).toBe(true);
      expect(updateConcept.mock.calls[0][4].rules.map((r: any) => r.account_pattern)).toEqual(['5110', '511095']);
    }));

  it('si el tope falla después de guardar las cuentas, lo dice y queda auditado como parcial', () =>
    scope(async () => {
      const { registry, updateMinorAmountBasis, audit } = build();
      updateMinorAmountBasis.mockRejectedValueOnce(new Error('sin conexión'));
      const answer = await apply(registry, 'configure_exogenous_mapping', {
        ...MAPPING_ARGS,
        minor_amount_basis: 'por_columna',
      });
      expect(answer).toMatchObject({
        applied: true,
        partial: true,
        config_version: 4,
        verificado: true,
        quedo: { tope_cuantias_menores: 'Sobre el total del tercero' },
      });
      expect(answer.error).toBe(
        'Las cuentas del concepto 5002 sí quedaron guardadas, pero el tope de cuantías menores no cambió: sin conexión',
      );
      expect(audit).toHaveLength(1);
    }));

  it('bajo fiscal_scope ORGANIZATION no se propone ni se guarda (RV0.9)', () =>
    scope(async () => {
      const { registry, confirmations, updateConcept } = build({ fiscal_scope: 'ORGANIZATION' });
      const { error } = await proposal(registry, 'configure_exogenous_mapping', MAPPING_ARGS);
      expect(error?.message ?? JSON.stringify(error?.getResponse?.())).toMatch(/la configura la organización/);
      expect(confirmations.issue).not.toHaveBeenCalled();
      const applied = await apply(registry, 'configure_exogenous_mapping', MAPPING_ARGS);
      expect(applied.error).toMatch(/la configura la organización/);
      expect(updateConcept).not.toHaveBeenCalled();
    }));

  it('valida con las reglas del servicio: columna inexistente, formato bloqueado y nada que cambiar', () =>
    scope(async () => {
      const { registry, confirmations } = build();
      const bad = await proposal(registry, 'configure_exogenous_mapping', {
        ...MAPPING_ARGS,
        rules: [{ column_code: 'no_existe', account_pattern: '511025', movement: 'DEBIT' }],
      });
      expect(JSON.stringify(bad.error?.getResponse?.())).toMatch(/la columna «no_existe» no existe en el formato 1001/);

      const blocked = await proposal(registry, 'configure_exogenous_mapping', {
        ...MAPPING_ARGS,
        format_code: '1009',
      });
      expect(JSON.stringify(blocked.error?.getResponse?.())).toMatch(/1009 sigue bloqueado/);

      const same = await proposal(registry, 'configure_exogenous_mapping', {
        fiscal_year: 2026,
        format_code: '1001',
        minor_amount_basis: 'total_tercero',
      });
      expect(JSON.stringify(same.error?.getResponse?.())).toMatch(/No hay nada que cambiar/);
      expect(confirmations.issue).not.toHaveBeenCalled();
    }));
});

describe('validate_exogenous_readiness · lista larga', () => {
  it('corta los bloqueantes y dice el total real', () =>
    scope(async () => {
      const blocking = Array.from({ length: 45 }, (_, i) => ({
        message: `Bloqueante ${i}`,
        fix: { kind: 'account', label: 'Asignar cuenta', ref: null },
      }));
      const { registry } = build({
        preview: {
          preview: jest.fn().mockResolvedValue({
            fiscal_year: 2025,
            format: { code: '1001', name: 'Pagos' },
            validations: { blocking, warnings: [] },
            review_clean: false,
            can_generate: false,
            generate_blocked_reason: 'Hay bloqueantes.',
          }),
        },
      });
      const answer = await read(registry, 'validate_exogenous_readiness', {
        fiscal_year: 2025,
        format_code: '1001',
      });

      expect(answer.blocking).toHaveLength(30);
      expect(answer.blocking_total).toBe(45);
      expect(answer.has_more).toBe(true);
      expect(answer.summary).toBe(
        'Hay 45 bloqueante(s): no se puede generar hasta corregirlos.',
      );
    }));
});

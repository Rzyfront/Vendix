import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type { S3Service } from '../../../common/services/s3.service';
import type { FiscalScopeService } from '@common/services/fiscal-scope.service';
import type {
  ExogenousConfigContext,
  ExogenousConfigService,
  ExogenousRuleSnapshot,
  FormatTemplate,
  TemplateColumn,
} from '../../../domains/store/exogenous/config/exogenous-config.service';
import type { ExogenousConfigScopeService } from '../../../domains/store/exogenous/config/exogenous-config-scope.service';
import {
  DEFAULT_MINOR_AMOUNT_BASIS,
  EXOGENOUS_MATCH_TYPES,
  EXOGENOUS_MINOR_AMOUNT_BASES,
  EXOGENOUS_MOVEMENTS,
  EXOGENOUS_DATA_SOURCES,
  ExogenousMinorAmountBasis,
  UpdateConceptRulesDto,
} from '../../../domains/store/exogenous/config/exogenous-config.dto';
import {
  ExogenousPreview,
  ExogenousPreviewService,
  LAST_NOT_GUARANTEED_YEAR,
  NOT_GUARANTEED_NOTICE,
} from '../../../domains/store/exogenous/engine/exogenous-preview.service';
import type { ExogenousIssue } from '../../../domains/store/exogenous/engine/exogenous-validation.service';
import {
  BLOCKED_FORMAT_NOTICE,
  isBlockedLegacyFormat,
} from '../../../domains/store/exogenous/exogenous-generator.service';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageArgs, pageInfo, pageParameters } from '../tool-page';
import { readBack } from './read-back';

/**
 * FV5 · TV5 (R1 · RV1.1) — Vex en formatos y exógena, sobre los servicios de
 * FF1 (configuración por año) y FF2 (motor, validaciones y vista previa).
 *
 *  - `list_exogenous_configs` (N0): configuraciones del año por formato.
 *  - `validate_exogenous_readiness` (N0): los bloqueantes y advertencias del
 *    motor de FF2 tal cual (`ExogenousPreviewService.preview`); no hay una
 *    segunda versión de las reglas. Con bloqueantes, no se genera.
 *  - `preview_exogenous_format` (N0): vista previa que no escribe; terceros ×
 *    columnas con totales y detalle por celda hasta las líneas.
 *  - `export_exogenous_report` (N0, exportación): sin tarjeta. Excel de la
 *    vista previa (respeta el tope de cuantías menores configurado) y el
 *    archivo oficial solo si el motor dice que se puede generar.
 *  - `configure_exogenous_mapping` (N1, `strict`): asigna cuentas a un
 *    concepto y columna del formato y, si se pide, cómo se mide el tope de
 *    cuantías menores. Vista previa + confirmación; el servicio deja el
 *    historial de la configuración y el registro de Vex la auditoría.
 *
 * Límites (Q37 · DT-71): la exógena 2026 no se promete para presentar y los
 * formatos 1005, 1006, 1008 y 1009 siguen bloqueados. Lo que ve el usuario va
 * con códigos legibles (formato, concepto, cuenta, NIT), nunca ids (DT-68).
 */

export interface ExogenousVexToolDeps {
  scopeService: Pick<ExogenousConfigScopeService, 'resolve' | 'requireContext'>;
  fiscalScope: Pick<FiscalScopeService, 'getFiscalScope'>;
  configService: Pick<
    ExogenousConfigService,
    | 'listConfigs'
    | 'listTemplates'
    | 'getConfig'
    | 'normalizeConceptRules'
    | 'updateConcept'
    | 'updateMinorAmountBasis'
  >;
  previewService: Pick<ExogenousPreviewService, 'preview' | 'cellDetail' | 'exportXlsx'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
}

const PERM_CONFIG_READ = 'store:exogenous:config:read';
const PERM_CONFIG_WRITE = 'store:exogenous:config:write';
const PERM_PREVIEW = 'store:exogenous:preview';
const DOMAIN = 'withholding';

/** Filas de la vista previa que viajan al chat; el Excel lleva todas. */
export const PREVIEW_ROW_CAP = 50;
/** Líneas del detalle de una celda que viajan al chat. */
export const CELL_LINE_CAP = 100;
const LINK_TTL_SECONDS = 900;
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Por qué no hay archivo oficial aunque la revisión esté limpia. */
export const OFFICIAL_FILE_PENDING =
  'El archivo oficial para presentar a la DIAN todavía no se genera desde la configuración nueva de la exógena. Descarga el Excel de revisión.';

export const MINOR_AMOUNT_BASIS_LABELS: Record<ExogenousMinorAmountBasis, string> = {
  total_tercero: 'Sobre el total del tercero',
  por_columna: 'Por columna',
};
const MOVEMENT_LABELS: Record<string, string> = {
  DEBIT: 'Débitos',
  CREDIT: 'Créditos',
  BALANCE_AT_CUTOFF: 'Saldo al corte',
  NET_DEBIT_CREDIT: 'Débitos menos créditos',
  NET_CREDIT_DEBIT: 'Créditos menos débitos',
};
const SOURCE_LABELS: Record<string, string> = {
  ACCOUNTING: 'Contabilidad',
  PAYROLL: 'Nómina',
};
const FIX_KIND_LABELS: Record<string, string> = {
  concept: 'Configuración del formato',
  account: 'Plan de cuentas',
  third_party: 'Datos del tercero',
  payroll: 'Nómina',
};

const DELIVERY_NOTE =
  'Muestra el archivo con vex_render_file pasando s3_key y filename, que es el file_name de aquí (nunca download_url: vence en 15 minutos). No describas cifras que no leíste.';

/** Way out of an exogenous refusal: what is configured and where to fix it. */
const EXOGENOUS_NEXT_STEP =
  'Mira con list_exogenous_configs qué formatos están configurados para el año. La entidad fiscal (NIT) y la configuración de cada formato se crean en la pantalla de exógena.';

/** Blocking issues and warnings that travel to the chat per call. */
const ISSUE_CAP = 30;

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      const failure = toolFailure(error, DOMAIN);
      return JSON.stringify({
        ...failure,
        next_step: failure.next_step ?? EXOGENOUS_NEXT_STEP,
      });
    }
  };

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: DOMAIN };
}

/** Año gravable válido (entero de cuatro cifras). */
function fiscalYear(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 2000 || n > 2100) {
    throw new Error('Indica el año gravable con cuatro cifras (p. ej. 2026).');
  }
  return n;
}

function formatCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim() : String(value ?? '');
  if (!/^\d{4}$/.test(code)) {
    throw new Error('Indica el formato de la exógena con su código de cuatro cifras (p. ej. 1001).');
  }
  return code;
}

/** Los formatos con errores conocidos siguen cerrados (RQ5.6, FF2). */
function assertFormatOpen(format_code: string) {
  if (isBlockedLegacyFormat(format_code)) {
    throw new Error(
      `El formato ${format_code} sigue bloqueado: ${BLOCKED_FORMAT_NOTICE}`,
    );
  }
}

const notGuaranteed = (fiscal_year: number) => fiscal_year <= LAST_NOT_GUARANTEED_YEAR;

function presentIssue(issue: ExogenousIssue) {
  return {
    message: issue.message,
    where_to_fix: FIX_KIND_LABELS[issue.fix.kind] ?? issue.fix.label,
    fix: issue.fix.label,
    reference: issue.fix.ref,
  };
}

function columnNames(columns: unknown): Map<string, string> {
  return new Map(
    (Array.isArray(columns) ? (columns as TemplateColumn[]) : []).map((c) => [c.code, c.name]),
  );
}

/** Regla en una línea legible, con nombres de columna y movimiento. */
function describeRule(rule: ExogenousRuleSnapshot, columns: Map<string, string>): string {
  const column = columns.get(rule.column_code) ?? rule.column_code;
  if (rule.source !== 'ACCOUNTING') {
    return `«${column}» ← ${SOURCE_LABELS[rule.source] ?? rule.source}: ${rule.source_field}`;
  }
  const account = `cuenta ${rule.account_pattern}${rule.match_type === 'PREFIX' ? ' y subcuentas' : ' (exacta)'}`;
  if (rule.exclude) return `«${column}» excluye la ${account}`;
  return `«${column}» ← ${account}, ${(MOVEMENT_LABELS[rule.movement ?? ''] ?? rule.movement ?? '').toLowerCase()}`;
}

const sameRule = (a: ExogenousRuleSnapshot, b: ExogenousRuleSnapshot) =>
  a.column_code === b.column_code &&
  a.source === b.source &&
  (a.account_pattern ?? null) === (b.account_pattern ?? null) &&
  a.exclude === b.exclude &&
  (a.source_field ?? null) === (b.source_field ?? null);

function snapshot(rule: any): ExogenousRuleSnapshot {
  return {
    column_code: rule.column_code,
    source: rule.source,
    account_pattern: rule.account_pattern ?? null,
    match_type: rule.match_type,
    exclude: rule.exclude === true,
    movement: rule.movement ?? null,
    source_field: rule.source_field ?? null,
  };
}

export function createExogenousVexTools(deps: ExogenousVexToolDeps): RegisteredTool[] {
  function tenant(context: ToolExecutionContext) {
    const organization_id = context.organization_id;
    const store_id = context.store_id;
    if (!organization_id || !store_id) {
      throw new Error('La exógena desde Vex se consulta dentro de una tienda.');
    }
    return { organization_id, store_id, user_id: context.user_id ?? null };
  }

  /** Contexto de lectura (no crea la entidad fiscal). */
  async function readContext(context: ToolExecutionContext): Promise<ExogenousConfigContext> {
    const t = tenant(context);
    return deps.scopeService.requireContext(
      await deps.scopeService.resolve({ caller: 'store', access: 'read', ...t }),
    );
  }

  async function computePreview(args: Record<string, any>, context: ToolExecutionContext) {
    const year = fiscalYear(args.fiscal_year);
    const code = formatCode(args.format_code);
    assertFormatOpen(code);
    const ctx = await readContext(context);
    const preview = await deps.previewService.preview(ctx, year, code);
    return { year, code, ctx, preview };
  }

  function readiness(
    preview: ExogenousPreview,
    args: Record<string, unknown> = {},
  ) {
    const { limit, offset } = pageArgs(args, ISSUE_CAP);
    const { blocking, warnings } = preview.validations;
    const total = Math.max(blocking.length, warnings.length);
    const shown = Math.max(0, Math.min(limit, total - offset));
    const page = pageInfo({ shown, total, offset });
    return {
      blocking: blocking.slice(offset, offset + limit).map(presentIssue),
      warnings: warnings.slice(offset, offset + limit).map(presentIssue),
      ...(page.has_more
        ? {
            blocking_total: blocking.length,
            warnings_total: warnings.length,
            ...page,
          }
        : {}),
      review_clean: preview.review_clean,
      can_generate: preview.can_generate,
      generate_blocked_reason: preview.generate_blocked_reason,
    };
  }

  function formatHeader(preview: ExogenousPreview) {
    return {
      fiscal_year: preview.fiscal_year,
      format: `${preview.format.code} · ${preview.format.name}`,
      format_version: preview.format.format_version,
      dian_resolution: preview.format.dian_resolution,
      config_version: preview.format.config_version,
      ...(preview.notice ? { notice: preview.notice } : {}),
    };
  }

  async function minorAmountBasis(ctx: ExogenousConfigContext, year: number, code: string) {
    const config: any = await deps.configService.getConfig(ctx, year, code);
    const basis: ExogenousMinorAmountBasis =
      config?.minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS;
    return { config, basis };
  }

  /**
   * Plan del cambio de asignación, sin escribir: la misma validación que el
   * servicio (`normalizeConceptRules`) y el antes/después del concepto y del
   * tope de cuantías menores.
   */
  async function planMapping(args: Record<string, any>, context: ToolExecutionContext) {
    const year = fiscalYear(args.fiscal_year);
    const code = formatCode(args.format_code);
    assertFormatOpen(code);
    const t = tenant(context);
    // RV0.9 · FF1: bajo `fiscal_scope` ORGANIZATION la tienda solo consulta.
    if ((await deps.fiscalScope.getFiscalScope(t.organization_id)) !== 'STORE') {
      throw new Error(
        'La exógena la configura la organización; desde la tienda solo puedes consultarla.',
      );
    }
    const ctx = await readContext(context);
    const config: any = await deps.configService.getConfig(ctx, year, code);
    const template = config.template as FormatTemplate;
    const columns = columnNames(template.columns);
    const target_basis: ExogenousMinorAmountBasis | undefined = args.minor_amount_basis;
    const current_basis: ExogenousMinorAmountBasis =
      config.minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS;
    if (target_basis && !EXOGENOUS_MINOR_AMOUNT_BASES.includes(target_basis)) {
      throw new Error('El tope de cuantías menores se mide sobre el total del tercero o por columna.');
    }

    const concept_code = typeof args.concept_code === 'string' ? args.concept_code.trim() : '';
    const rules_in = Array.isArray(args.rules) ? args.rules : [];
    if (!concept_code && !target_basis) {
      throw new Error('Indica el concepto y las cuentas que quieres asignar, o cómo se mide el tope de cuantías menores.');
    }

    let concept_plan: {
      concept_code: string;
      concept_name: string;
      before: ExogenousRuleSnapshot[];
      after: ExogenousRuleSnapshot[];
    } | null = null;
    if (concept_code) {
      const mode = args.mode ?? 'add';
      if (!['add', 'remove', 'replace'].includes(mode)) {
        throw new Error('El modo es add (agregar), remove (quitar) o replace (reemplazar).');
      }
      if (mode !== 'replace' && rules_in.length === 0) {
        throw new Error('Indica al menos una cuenta (regla) del concepto.');
      }
      const dto = plainToInstance(UpdateConceptRulesDto, { rules: rules_in });
      const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
      if (errors.length) {
        const detail = errors
          .flatMap((e) => [
            ...Object.values(e.constraints ?? {}),
            ...(e.children ?? []).flatMap((c) =>
              (c.children ?? []).flatMap((cc) => Object.values(cc.constraints ?? {})),
            ),
          ])
          .join('; ');
        throw new Error(`Las reglas no son válidas: ${detail || 'revisa los campos enviados'}.`);
      }
      const concept = template.concepts.find((c) => c.concept_code === concept_code);
      if (!concept) {
        throw new Error(`El concepto ${concept_code} no pertenece al formato ${code}.`);
      }
      // Quitar solo identifica la regla (columna, cuenta, exclusión): no
      // exige el movimiento. Agregar y reemplazar validan como el servicio.
      const requested: ExogenousRuleSnapshot[] =
        mode === 'remove'
          ? dto.rules.map((r) => ({
              column_code: r.column_code,
              source: r.source ?? concept.default_source,
              account_pattern: r.account_pattern ?? null,
              match_type: r.match_type ?? 'PREFIX',
              exclude: r.exclude ?? false,
              movement: r.movement ?? null,
              source_field: r.source_field ?? null,
            }))
          : deps.configService.normalizeConceptRules(config, concept_code, dto.rules);
      const before = (config.rules ?? [])
        .filter((r: any) => r.concept_code === concept_code)
        .map(snapshot);
      let after: ExogenousRuleSnapshot[];
      if (mode === 'replace') {
        after = requested;
      } else if (mode === 'add') {
        // Una cuenta ya asignada toma el movimiento y la forma pedidos.
        after = [
          ...before.map((b) => requested.find((r) => sameRule(b, r)) ?? b),
          ...requested.filter((r) => !before.some((b) => sameRule(b, r))),
        ];
      } else {
        const missing = requested.filter((r) => !before.some((b) => sameRule(b, r)));
        if (missing.length) {
          throw new Error(
            `El concepto ${concept_code} no tiene estas reglas: ${missing.map((r) => describeRule(r, columns)).join('; ')}.`,
          );
        }
        after = before.filter((b) => !requested.some((r) => sameRule(b, r)));
      }
      concept_plan = { concept_code, concept_name: concept.name, before, after };
    }

    const rules_changed =
      !!concept_plan &&
      JSON.stringify(concept_plan.before.map(snapshot)) !==
        JSON.stringify(concept_plan.after.map(snapshot));
    const basis_changed = !!target_basis && target_basis !== current_basis;
    if (!rules_changed && !basis_changed) {
      throw new Error('No hay nada que cambiar: la configuración ya está así.');
    }
    return {
      year,
      code,
      template,
      columns,
      concept_plan: rules_changed ? concept_plan : null,
      current_basis,
      target_basis: basis_changed ? target_basis! : null,
    };
  }

  return [
    // ─── list_exogenous_configs (N0) ─────────────────────────────────
    {
      name: 'list_exogenous_configs',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Muestra cómo está configurada la exógena (medios magnéticos) de un año, formato por formato. Úsala para «qué formatos de exógena tengo configurados» o «ya está listo el 1001 para 2025». No la uses para ver los reportes ya generados (list_exogenous_reports) ni para revisar errores de un formato (validate_exogenous_readiness). Requiere fiscal_year. Devuelve por formato su estado (Configurado, Sin configurar, Bloqueado), versión, resolución DIAN, cómo se mide el tope de cuantías menores y si se puede editar desde la tienda. No pide confirmación. Ejemplo: {"fiscal_year":2025}',
      parameters: {
        type: 'object',
        properties: {
          fiscal_year: { type: 'number', description: 'Año gravable (p. ej. 2026).' },
          format_code: { type: 'string', description: 'Solo este formato (p. ej. "1001"); por defecto todos.' },
        },
        required: ['fiscal_year'],
      },
      requiredPermissions: [PERM_CONFIG_READ],
      handler: guard(async (args, context) => {
        const year = fiscalYear(args.fiscal_year);
        const only = args.format_code ? formatCode(args.format_code) : null;
        const t = tenant(context);
        const scope = await deps.fiscalScope.getFiscalScope(t.organization_id);
        const ctx = await deps.scopeService.resolve({ caller: 'store', access: 'read', ...t });
        const [configs, templates] = await Promise.all([
          ctx ? deps.configService.listConfigs(ctx, year) : Promise.resolve([]),
          deps.configService.listTemplates(year),
        ]);
        const configured = new Set((configs as any[]).map((c) => c.format_code));
        const formats = [
          ...(configs as any[]).map((c) => ({
            format_code: c.format_code as string,
            name: c.template?.name ?? null,
            status: isBlockedLegacyFormat(c.format_code) ? 'Bloqueado' : 'Configurado',
            config_version: c.version,
            template_version: c.template?.version ?? null,
            format_version: c.template?.format_version ?? null,
            dian_resolution: c.template?.dian_resolution ?? null,
            minor_amount_basis:
              MINOR_AMOUNT_BASIS_LABELS[(c.minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS) as ExogenousMinorAmountBasis],
            ...(isBlockedLegacyFormat(c.format_code) ? { blocked_reason: BLOCKED_FORMAT_NOTICE } : {}),
          })),
          ...templates
            .filter((tpl) => !configured.has(tpl.format_code))
            .map((tpl) => ({
              format_code: tpl.format_code,
              name: tpl.name,
              status: isBlockedLegacyFormat(tpl.format_code) ? 'Bloqueado' : 'Sin configurar',
              config_version: null,
              template_version: tpl.version,
              format_version: tpl.format_version,
              dian_resolution: tpl.dian_resolution,
              minor_amount_basis: null,
              ...(isBlockedLegacyFormat(tpl.format_code) ? { blocked_reason: BLOCKED_FORMAT_NOTICE } : {}),
            })),
        ]
          .filter((f) => !only || f.format_code === only)
          .sort((a, b) => a.format_code.localeCompare(b.format_code));
        return {
          fiscal_year: year,
          ...(notGuaranteed(year) ? { notice: NOT_GUARANTEED_NOTICE } : {}),
          editable_from_store: scope === 'STORE',
          ...(scope !== 'STORE'
            ? { read_only_reason: 'La exógena la configura la organización; desde la tienda solo puedes consultarla.' }
            : {}),
          ...(ctx ? {} : { entity_notice: 'Tu empresa aún no tiene su entidad fiscal (NIT) configurada.' }),
          formats,
          next_step:
            'Para revisar un formato usa validate_exogenous_readiness o preview_exogenous_format. Un formato «Sin configurar» se crea desde la plantilla en la pantalla de exógena.',
        };
      }),
    },

    // ─── validate_exogenous_readiness (N0) ───────────────────────────
    {
      name: 'validate_exogenous_readiness',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Revisa si un formato de la exógena del año está listo para generarse. Úsala para «qué me falta para presentar la exógena» o «¿el formato 1001 está listo?». No la uses para ver las cifras (preview_exogenous_format) ni para descargar (export_exogenous_report). Requiere la entidad fiscal (NIT) y el formato ya configurado para ese año. Devuelve bloqueantes y advertencias (cuentas sin asignar, conceptos sin reglas, datos de terceros o nómina faltantes, descuadres) y dónde corregir cada uno. Con bloqueantes no se genera. Solo consulta.',
      parameters: {
        type: 'object',
        properties: {
          fiscal_year: { type: 'number', description: 'Año gravable (p. ej. 2026).' },
          format_code: { type: 'string', description: 'Formato (p. ej. "1001").' },
          ...pageParameters(ISSUE_CAP),
        },
        required: ['fiscal_year', 'format_code'],
      },
      requiredPermissions: [PERM_PREVIEW],
      handler: guard(async (args, context) => {
        const { preview } = await computePreview(args, context);
        const result = readiness(preview, args);
        const blocking_total = preview.validations.blocking.length;
        return {
          ...formatHeader(preview),
          ...result,
          summary:
            blocking_total > 0
              ? `Hay ${blocking_total} bloqueante(s): no se puede generar hasta corregirlos.`
              : preview.generate_blocked_reason ?? 'Sin bloqueantes.',
          next_step:
            blocking_total > 0
              ? 'Presenta cada bloqueante con dónde corregirlo, tal cual. No ofrezcas generar el archivo oficial.'
              : 'Ofrece preview_exogenous_format para revisar las cifras o export_exogenous_report para descargar.',
        };
      }),
    },

    // ─── preview_exogenous_format (N0) ───────────────────────────────
    {
      name: 'preview_exogenous_format',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Muestra las cifras de un formato de la exógena del año sin guardar nada. Úsala para «cuánto le reporto a cada tercero» o «de dónde sale este valor». No la uses para buscar errores (validate_exogenous_readiness) ni para descargar el archivo (export_exogenous_report). Requiere la entidad fiscal (NIT) y el formato configurado para ese año. Devuelve terceros por concepto con sus columnas y totales; con concept_code, nit y column_code juntos, las líneas de asiento que forman esa celda. No pide confirmación.',
      parameters: {
        type: 'object',
        properties: {
          fiscal_year: { type: 'number', description: 'Año gravable (p. ej. 2026).' },
          format_code: { type: 'string', description: 'Formato (p. ej. "1001").' },
          concept_code: { type: 'string', description: 'Detalle de una celda: código del concepto (p. ej. "5002").' },
          nit: { type: 'string', description: 'Detalle de una celda: NIT del tercero, sin DV.' },
          column_code: {
            type: 'string',
            description: 'Detalle de una celda: código de la columna, tal como lo devuelve la vista previa.',
          },
        },
        required: ['fiscal_year', 'format_code'],
      },
      requiredPermissions: [PERM_PREVIEW],
      handler: guard(async (args, context) => {
        const year = fiscalYear(args.fiscal_year);
        const code = formatCode(args.format_code);
        assertFormatOpen(code);
        const ctx = await readContext(context);
        const wants_cell = args.concept_code || args.nit || args.column_code;
        if (wants_cell) {
          if (!args.concept_code || !args.nit || !args.column_code) {
            return {
              error: 'Para ver una celda indica el concepto, el NIT del tercero y la columna.',
              next_step: 'Sácalos de preview_exogenous_format sin esos tres datos.',
            };
          }
          const cell = await deps.previewService.cellDetail(ctx, year, code, {
            concept_code: String(args.concept_code),
            // Sin puntos ni DV: «900.123.456-7» → «900123456».
            nit: String(args.nit).split('-')[0].replace(/[^0-9a-zA-Z]/g, ''),
            column_code: String(args.column_code),
          });
          return {
            fiscal_year: year,
            format: code,
            ...(notGuaranteed(year) ? { notice: NOT_GUARANTEED_NOTICE } : {}),
            concept: `${cell.concept_code} · ${cell.concept_name}`,
            column: cell.column_name,
            third_party: cell.third_party,
            amount: cell.amount,
            lines: cell.lines.slice(0, CELL_LINE_CAP),
            lines_total: cell.lines.length,
            ...(cell.lines.length > CELL_LINE_CAP
              ? { note: `Mostré ${CELL_LINE_CAP} de ${cell.lines.length} líneas; el valor es el de todas. Ofrece export_exogenous_report para el detalle completo.` }
              : {}),
            writes: false,
          };
        }
        const preview = await deps.previewService.preview(ctx, year, code);
        const column_name = new Map(preview.columns.map((c) => [c.code, c.name]));
        return {
          ...formatHeader(preview),
          columns: preview.columns,
          rows: preview.rows.slice(0, PREVIEW_ROW_CAP).map((r) => ({
            concept: `${r.concept_code} · ${r.concept_name}`,
            concept_code: r.concept_code,
            third_party: r.third_party,
            cells: r.cells,
            total: r.total,
          })),
          rows_total: preview.rows.length,
          totals: Object.fromEntries(
            Object.entries(preview.totals).map(([k, v]) => [column_name.get(k) ?? k, v]),
          ),
          grand_total: preview.grand_total,
          blocking_count: preview.validations.blocking.length,
          warning_count: preview.validations.warnings.length,
          can_generate: preview.can_generate,
          generate_blocked_reason: preview.generate_blocked_reason,
          writes: false,
          ...(preview.rows.length > PREVIEW_ROW_CAP
            ? { note: `Mostré ${PREVIEW_ROW_CAP} de ${preview.rows.length} filas; los totales son los de todas.` }
            : {}),
          next_step:
            'Presenta las cifras tal cual, sin recalcularlas. Para el origen de un valor usa esta herramienta con concept_code, nit y column_code.',
        };
      }),
    },

    // ─── export_exogenous_report (N0, exportación) ───────────────────
    {
      name: 'export_exogenous_report',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Descarga el Excel de revisión de un formato de la exógena, con resumen por tercero, detalle por celda y validaciones. Úsala solo para «descárgame la exógena» o «pásame el 1001 en Excel». No la uses para guardar un reporte en el sistema (generate_exogenous_report) ni para ver cifras en el chat (preview_exogenous_format). Requiere la entidad fiscal (NIT) y el formato configurado para ese año. El archivo oficial para presentar todavía no se genera desde Vex, y nunca con bloqueantes ni para un año no garantizado. Devuelve el archivo, totales y bloqueantes; no pide confirmación. Ejemplo: {"fiscal_year":2025,"format_code":"1001"}',
      parameters: {
        type: 'object',
        properties: {
          fiscal_year: { type: 'number', description: 'Año gravable (p. ej. 2026).' },
          format_code: { type: 'string', description: 'Formato (p. ej. "1001").' },
        },
        required: ['fiscal_year', 'format_code'],
      },
      requiredPermissions: [PERM_PREVIEW],
      handler: guard(async (args, context) => {
        // No se exporta sin validar: la vista previa trae los bloqueantes.
        const { year, code, ctx, preview } = await computePreview(args, context);
        const { basis } = await minorAmountBasis(ctx, year, code);
        const { buffer, filename } = await deps.previewService.exportXlsx(ctx, year, code);
        const key = `vex-exports/stores/${context.store_id ?? 0}/${randomUUID()}-${filename}`;
        await deps.s3.uploadFile(buffer, key, XLSX_MIME);
        const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
          downloadName: filename,
        });
        const result = readiness(preview);
        return {
          ...formatHeader(preview),
          file_name: filename,
          s3_key: key,
          download_url,
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          minor_amount_basis: MINOR_AMOUNT_BASIS_LABELS[basis],
          rows: preview.rows.length,
          grand_total: preview.grand_total,
          blocking: result.blocking,
          ...(preview.validations.blocking.length > ISSUE_CAP
            ? {
                blocking_total: preview.validations.blocking.length,
                blocking_note: `Se muestran ${ISSUE_CAP} de ${preview.validations.blocking.length} bloqueantes; el resto está en el Excel y en validate_exogenous_readiness.`,
              }
            : {}),
          official_file: null,
          official_file_reason: preview.can_generate
            ? OFFICIAL_FILE_PENDING
            : preview.generate_blocked_reason,
          note: DELIVERY_NOTE,
        };
      }),
    },

    // ─── configure_exogenous_mapping (N1, strict) ────────────────────
    {
      name: 'configure_exogenous_mapping',
      version: '1',
      domain: DOMAIN,
      description:
        'Cambia qué cuentas contables alimentan un concepto de un formato de la exógena, o cómo se mide el tope de cuantías menores. Úsala para «agrega la cuenta 511025 al concepto 5002». No la uses para revisar el formato (validate_exogenous_readiness) ni para crear cuentas (create_puc_account). Requiere el formato ya configurado para el año, la entidad fiscal (NIT) y que la exógena la lleve la tienda, no la organización. Agrega (add), quita (remove) o reemplaza (replace) reglas con su columna y movimiento (débitos, créditos, saldo al corte o neto), cuenta exacta o con subcuentas; el tope va sobre el total del tercero (predeterminado) o por columna. Devuelve las reglas antes y después, y queda en el historial.',
      parameters: {
        type: 'object',
        properties: {
          fiscal_year: { type: 'number', description: 'Año gravable (p. ej. 2026).' },
          format_code: { type: 'string', description: 'Formato (p. ej. "1001").' },
          concept_code: { type: 'string', description: 'Código del concepto del formato (p. ej. "5002").' },
          mode: {
            type: 'string',
            enum: ['add', 'remove', 'replace'],
            description: 'add (por defecto) agrega las reglas; remove las quita; replace deja solo estas.',
          },
          rules: {
            type: 'array',
            description: 'Reglas del concepto.',
            items: {
              type: 'object',
              properties: {
                column_code: { type: 'string', description: 'Código de la columna del formato.' },
                account_pattern: { type: 'string', description: 'Código PUC, solo dígitos (p. ej. "511025").' },
                match_type: { type: 'string', enum: [...EXOGENOUS_MATCH_TYPES], description: 'EXACT = solo esa cuenta; PREFIX = con subcuentas (por defecto).' },
                movement: { type: 'string', enum: [...EXOGENOUS_MOVEMENTS], description: 'Qué se toma: DEBIT débitos, CREDIT créditos, BALANCE_AT_CUTOFF saldo al corte, NET_DEBIT_CREDIT débitos menos créditos, NET_CREDIT_DEBIT créditos menos débitos.' },
                exclude: { type: 'boolean', description: 'true para excluir la cuenta del concepto.' },
                source: { type: 'string', enum: [...EXOGENOUS_DATA_SOURCES], description: 'Contabilidad (por defecto) o Nómina si el concepto lo admite.' },
                source_field: { type: 'string', description: 'Dato de nómina (solo con fuente Nómina).' },
              },
              required: ['column_code'],
            },
          },
          minor_amount_basis: {
            type: 'string',
            enum: [...EXOGENOUS_MINOR_AMOUNT_BASES],
            description: 'Cómo se mide el tope de cuantías menores: total_tercero (predeterminado) o por_columna.',
          },
        },
        required: ['fiscal_year', 'format_code'],
      },
      requiredPermissions: [PERM_CONFIG_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      preview: async (args, context): Promise<ToolPreview> => {
        let target = 'Configuración de la exógena';
        try {
          const plan = await planMapping(args ?? {}, context);
          target = `Exógena ${plan.year} · formato ${plan.code} · ${plan.template.name}`;
          const changes: ToolPreview['changes'] = [];
          if (plan.concept_plan) {
            const cp = plan.concept_plan;
            changes.push({
              field: `concept_${cp.concept_code}`,
              label: `Concepto ${cp.concept_code} · ${cp.concept_name}`,
              from: cp.before.length ? cp.before.map((r) => describeRule(r, plan.columns)) : 'Sin reglas',
              to: cp.after.length ? cp.after.map((r) => describeRule(r, plan.columns)) : 'Sin reglas',
            });
          }
          // La opción del tope siempre visible (EXO-T0), cambie o no.
          changes.push({
            field: 'minor_amount_basis',
            label: 'Tope de cuantías menores',
            from: MINOR_AMOUNT_BASIS_LABELS[plan.current_basis],
            to: MINOR_AMOUNT_BASIS_LABELS[plan.target_basis ?? plan.current_basis],
          });
          return {
            status: notGuaranteed(plan.year) ? 'warning' : 'ok',
            target,
            label: `Cambiar la configuración del formato ${plan.code} de ${plan.year}`,
            changes,
            message: [
              'Cambia lo que el formato toma de la contabilidad desde ahora; queda en el historial de la configuración.',
              notGuaranteed(plan.year) ? NOT_GUARANTEED_NOTICE : null,
            ]
              .filter(Boolean)
              .join(' '),
            domain: DOMAIN,
          };
        } catch (error) {
          return previewError(target, toolErrorMessage(error));
        }
      },
      handler: guard(async (args, context) => {
        // Re-verifica: la configuración pudo cambiar desde la vista previa.
        const plan = await planMapping(args ?? {}, context);
        const t = tenant(context);
        /** Las reglas y el tope como quedaron guardados, no los calculados. */
        const readSaved = () =>
          readBack(
            () => deps.configService.getConfig(ctx, plan.year, plan.code) as Promise<any>,
            (saved) => ({
              version: saved.version ?? null,
              ...(plan.concept_plan && {
                reglas: (saved.rules ?? [])
                  .filter((r: any) => r.concept_code === plan.concept_plan!.concept_code)
                  .map((r: any) => describeRule(snapshot(r), plan.columns)),
              }),
              tope_cuantias_menores:
                MINOR_AMOUNT_BASIS_LABELS[
                  (saved.minor_amount_basis ??
                    DEFAULT_MINOR_AMOUNT_BASIS) as ExogenousMinorAmountBasis
                ],
            }),
            'list_exogenous_configs',
          );
        const ctx = (await deps.scopeService.resolve({ caller: 'store', access: 'write', ...t }))!;
        let version: number | null = null;
        if (plan.concept_plan) {
          const updated: any = await deps.configService.updateConcept(
            ctx,
            plan.year,
            plan.code,
            plan.concept_plan.concept_code,
            { rules: plan.concept_plan.after } as UpdateConceptRulesDto,
          );
          version = updated?.version ?? version;
        }
        if (plan.target_basis) {
          try {
            const updated: any = await deps.configService.updateMinorAmountBasis(ctx, plan.year, plan.code, {
              minor_amount_basis: plan.target_basis,
            });
            version = updated?.version ?? version;
          } catch (error) {
            if (!plan.concept_plan) throw error;
            // Las cuentas ya quedaron guardadas: se dice y se audita como parcial.
            return {
              applied: true,
              partial: true,
              error: `Las cuentas del concepto ${plan.concept_plan.concept_code} sí quedaron guardadas, pero el tope de cuantías menores no cambió: ${toolErrorMessage(error)}`,
              config_version: version,
              ...(await readSaved()),
            };
          }
        }
        return {
          applied: true,
          action: 'Configuración de la exógena actualizada',
          format: `${plan.code} · ${plan.template.name}`,
          fiscal_year: plan.year,
          config_version: version,
          ...(plan.concept_plan
            ? {
                concept: `${plan.concept_plan.concept_code} · ${plan.concept_plan.concept_name}`,
              }
            : {}),
          ...(await readSaved()),
          next_step: 'Ofrece validate_exogenous_readiness para ver cómo queda el formato.',
        };
      }),
    },
  ];
}

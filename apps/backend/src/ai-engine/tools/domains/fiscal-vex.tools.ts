import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { VendixHttpException } from '../../../common/errors';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type {
  FiscalContextResolverService,
  FiscalOperationsContext,
} from '../../../domains/fiscal-operations/services/fiscal-context-resolver.service';
import type {
  FiscalObligationService,
  TaxpayerProfile,
} from '../../../domains/fiscal-operations/services/fiscal-obligation.service';
import type { FiscalEvidenceService } from '../../../domains/fiscal-operations/services/fiscal-evidence.service';
import type { FiscalScopeService } from '@common/services/fiscal-scope.service';
import type {
  FiscalEmissionPendingService,
  PendingFamily,
  PendingItem,
} from '@common/services/fiscal-emission-pending.service';
import type { WithholdingTaxService } from '../../../domains/store/withholding-tax/withholding-tax.service';
import { CreateWithholdingConceptDto } from '../../../domains/store/withholding-tax/dto/create-withholding-concept.dto';
import { UpdateWithholdingConceptDto } from '../../../domains/store/withholding-tax/dto/update-withholding-concept.dto';
import { fiscalObligationLabel } from '../../../domains/fiscal-operations/services/fiscal-calendar-labels.util';
import { EmissionPlanGate, emissionLockPreview } from './emission-lock';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import { readBack } from './read-back';

/**
 * FV1 · TV1 (R1, R5, R10 · RV1.1, RV0.7) — Vex en obligaciones, impuestos y
 * el asistente fiscal.
 *
 *  - `get_fiscal_wizard_pending_items` (N0): «¿qué me falta para facturar?»
 *    responde con LA lista del asistente: `FiscalEmissionPendingService`, la
 *    misma fuente del asistente, la banda del módulo y el 403 de emisión
 *    (DT-5). No calcula pendientes por su cuenta.
 *  - `diagnose_tax_obligations_by_regime` (N0): qué obligaciones aplican según
 *    el régimen, con la misma clasificación y los mismos tipos que «Generar
 *    obligaciones» (`taxpayerProfile` + `detectDefaultTypes`). No escribe.
 *  - `configure_withholding_and_ica` (N1, `strict`): crea o edita un concepto
 *    de retención (retefuente, reteIVA o reteICA) con el servicio de la
 *    pantalla. Reversible (se vuelve a editar), pero su dominio `withholding`
 *    está en la red de dominios irreversibles: siempre va con su propia
 *    tarjeta, nunca en un lote. Sin plan con emisión, el aviso de plan.
 *  - `record_fiscal_payment_or_evidence` (N2, `strict`, irreversible): adjunta
 *    la evidencia de una obligación real y, si es pago, la pasa a pagada con
 *    las transiciones del servicio. Respeta el período y la obligación reales.
 *
 * Lo que se muestra al usuario va con nombres, nunca con ids (DT-68).
 */

export interface FiscalVexToolDeps {
  contextResolver: Pick<FiscalContextResolverService, 'resolveForStore'>;
  fiscalScopeService: Pick<FiscalScopeService, 'findFiscalAccountingEntityId'>;
  emissionPending: Pick<FiscalEmissionPendingService, 'all'>;
  obligationsService: Pick<
    FiscalObligationService,
    'findOne' | 'updateStatus' | 'taxpayerProfile' | 'detectDefaultTypes'
  >;
  evidenceService: Pick<FiscalEvidenceService, 'attachToObligation'>;
  withholdingTaxService: Pick<
    WithholdingTaxService,
    'findAllConcepts' | 'updateConcept' | 'createConcept'
  >;
  planEmissionGate?: EmissionPlanGate;
}

const PERM_DASHBOARD = 'store:fiscal:dashboard:read';
const PERM_OBLIGATIONS_READ = 'store:fiscal:obligations:read';
const PERM_OBLIGATIONS_WRITE = 'store:fiscal:obligations:write';
const PERM_EVIDENCE_WRITE = 'store:fiscal:evidence:write';
const PERM_WITHHOLDING_WRITE = 'withholding:write';

const FAMILY_LABELS: Record<PendingFamily, string> = {
  invoicing: 'Facturación electrónica',
  support_document: 'Documento soporte',
  pos: 'POS electrónico',
  payroll: 'Nómina electrónica',
  accounting: 'Contabilidad',
};
const FAMILY_ORDER: PendingFamily[] = [
  'invoicing',
  'support_document',
  'pos',
  'accounting',
  'payroll',
];

/** Nombre legible de cada tipo de obligación (sin códigos al usuario). */
const OBLIGATION_TYPE_LABELS: Record<string, string> = {
  vat_return: 'Declaración de IVA',
  inc_return: 'Declaración de impuesto al consumo',
  withholding_return: 'Declaración de retención en la fuente',
  reteiva_return: 'Declaración de retención de IVA',
  reteica_return: 'Declaración de retención de ICA',
  ica_return: 'Declaración de ICA',
  exogenous_report: 'Información exógena',
  income_tax_precierre: 'Precierre de renta',
  income_tax_return: 'Declaración de renta',
  simple_advance_payment: 'Anticipo bimestral del Régimen Simple',
  simple_annual_return: 'Declaración anual del Régimen Simple',
  electronic_invoice_review: 'Revisión de facturación electrónica',
  support_document_review: 'Revisión de documento soporte',
  payroll_electronic_review: 'Revisión de nómina electrónica',
  monthly_close: 'Cierre contable del mes',
  bank_reconciliation: 'Conciliación bancaria',
  inventory_valuation: 'Valoración de inventario',
};

const REGIME_LABELS: Record<string, string> = {
  ORDINARY: 'Régimen ordinario',
  SIMPLE: 'Régimen Simple de Tributación',
  SPECIAL: 'Régimen tributario especial',
};

const VAT_PERIODICITY_LABELS: Record<string, string> = {
  bimonthly: 'bimestral',
  four_monthly: 'cuatrimestral',
};

const STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  in_progress: 'En curso',
  blocked: 'Bloqueada',
  ready: 'Lista',
  approved: 'Aprobada',
  submitted: 'Presentada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  paid: 'Pagada',
  overdue: 'Vencida',
  cancelled: 'Cancelada',
  not_applicable: 'No aplica',
};

/** Evidencias que una persona registra a mano desde Vex (sin archivos técnicos). */
const EVIDENCE_TYPES = [
  'payment_receipt',
  'bank_receipt',
  'declaration_pdf',
  'declaration_excel',
  'dian_response',
  'pdf',
] as const;
type EvidenceType = (typeof EVIDENCE_TYPES)[number];
const EVIDENCE_LABELS: Record<EvidenceType, string> = {
  payment_receipt: 'Recibo de pago',
  bank_receipt: 'Comprobante bancario',
  declaration_pdf: 'Formulario de la declaración (PDF)',
  declaration_excel: 'Borrador de la declaración (Excel)',
  dian_response: 'Respuesta de la DIAN',
  pdf: 'Documento PDF',
};

/** Estados desde los que el servicio acepta pasar a `paid`. */
const PAYABLE_STATUSES = ['submitted', 'accepted'];
const TERMINAL_STATUSES = ['paid', 'cancelled', 'not_applicable'];

const WITHHOLDING_TYPE_LABELS: Record<string, string> = {
  retefuente: 'Retención en la fuente',
  reteiva: 'Retención de IVA',
  reteica: 'Retención de ICA',
};
const APPLIES_TO_LABELS: Record<string, string> = {
  purchase: 'Compras',
  service: 'Servicios',
  rent: 'Arrendamientos',
  fees: 'Honorarios',
  other: 'Otros',
};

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
      return JSON.stringify(toolFailure(error, 'fiscal'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain: string,
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

const percent = (fraction: unknown) => {
  const n = Number(fraction);
  if (!Number.isFinite(n)) return '(vacío)';
  return `${Math.round(n * 100 * 10000) / 10000} %`;
};

const isoDay = (value: unknown): string | null => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

/** Pendiente tal cual lo muestra el asistente, sin ids ni claves internas (DT-68). */
const PAYMENT_DATE_NOTE =
  'En Obligaciones fiscales queda pagada con la fecha de hoy; la fecha del comprobante queda en la evidencia.';

function presentPending(item: PendingItem) {
  return {
    label: item.label,
    ...(item.detail ? { detail: item.detail } : {}),
    blocks_emission: item.blocks_emission,
    where_to_fix: item.action_route,
    ...(item.store_name ? { store: item.store_name } : {}),
  };
}

export function createFiscalVexTools(deps: FiscalVexToolDeps): RegisteredTool[] {
  /**
   * Doble resolución fail-closed (misma regla que `fiscal.tools.ts`): el
   * contexto de la tienda y la entidad fiscal del NIT deben coincidir.
   */
  async function resolveGuardedContext(
    context: ToolExecutionContext,
  ): Promise<
    | { fiscalCtx: FiscalOperationsContext }
    | { error: string; next_step: string }
  > {
    if (!context?.organization_id || !context?.store_id) {
      return {
        error:
          'Sin tienda en contexto: lo fiscal se consulta y se registra siempre dentro de una tienda.',
        next_step: 'Abre la tienda y pide esto desde su chat.',
      };
    }
    const fiscalCtx = await deps.contextResolver.resolveForStore();
    const accounting_entity_id =
      await deps.fiscalScopeService.findFiscalAccountingEntityId({
        organization_id: context.organization_id,
        store_id: context.store_id,
      });
    if (!accounting_entity_id) {
      return {
        error:
          'La tienda no tiene entidad contable fiscal: completa primero su configuración fiscal (NIT y responsabilidades).',
        next_step:
          'Mira qué falta con get_fiscal_status y complétalo con update_fiscal_data o en la pantalla «Asistente fiscal».',
      };
    }
    if (accounting_entity_id !== fiscalCtx.accounting_entity_id) {
      return {
        error:
          'La entidad fiscal no coincide con la tienda; por seguridad no se continúa.',
        next_step:
          'Pide a un administrador revisar la configuración fiscal en la pantalla «Asistente fiscal».',
      };
    }
    return { fiscalCtx };
  }

  // ─── record_fiscal_payment_or_evidence: validación compartida ─────────
  type RecordPlan =
    | { ok: false; message: string }
    | {
        ok: true;
        fiscalCtx: FiscalOperationsContext;
        obligation: any;
        label: string;
        kind: 'payment' | 'evidence';
        evidence_type: EvidenceType;
        reference?: string;
        amount?: number;
        paid_at?: string;
        notes?: string;
      };

  async function planRecord(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<RecordPlan> {
    const kind = args.kind;
    if (kind !== 'payment' && kind !== 'evidence') {
      return {
        ok: false,
        message: 'Indica si registras un pago (kind: payment) o solo una evidencia (kind: evidence).',
      };
    }
    const obligation_id = toPositiveInt(args.obligation_id);
    if (!obligation_id) {
      return {
        ok: false,
        message:
          'Falta la obligación: búscala primero con list_fiscal_obligations y usa la que el usuario nombró.',
      };
    }
    const evidence_type = (args.evidence_type ??
      (kind === 'payment' ? 'payment_receipt' : undefined)) as EvidenceType;
    if (!EVIDENCE_TYPES.includes(evidence_type)) {
      return {
        ok: false,
        message: `Tipo de evidencia no válido. Usa uno de: ${EVIDENCE_TYPES.map((t) => EVIDENCE_LABELS[t]).join(', ')}.`,
      };
    }

    const resolved = await resolveGuardedContext(context);
    if ('error' in resolved) {
      return { ok: false, message: `${resolved.error} ${resolved.next_step}` };
    }

    let obligation: any = null;
    try {
      obligation = await deps.obligationsService.findOne(
        [resolved.fiscalCtx],
        obligation_id,
      );
    } catch {
      obligation = null;
    }
    if (!obligation) {
      return {
        ok: false,
        message:
          'No encontré esa obligación en el NIT de esta tienda. Búscala con list_fiscal_obligations antes de registrar.',
      };
    }
    const label = fiscalObligationLabel({
      type: obligation.type,
      periodicity: obligation.periodicity,
      period_start: new Date(obligation.period_start),
      period_end: new Date(obligation.period_end),
    });

    // El período y la obligación reales mandan: si el usuario habló de otro
    // período u otro impuesto, no se registra sobre la obligación equivocada.
    // Se compara contra el rango real (inicio-fin): un IVA bimestral se guarda
    // con el mes de CIERRE (sep-oct → 10), así que «septiembre» también es él.
    const expectedYear =
      args.expected_period_year == null ? null : Number(args.expected_period_year);
    const expectedMonth =
      args.expected_period_month == null ? null : Number(args.expected_period_month);
    const expectedType = cleanString(args.expected_type);
    const start = new Date(obligation.period_start);
    const end = new Date(obligation.period_end);
    const startYm = start.getUTCFullYear() * 12 + start.getUTCMonth();
    const endYm = end.getUTCFullYear() * 12 + end.getUTCMonth();
    let mismatch = expectedType !== undefined && expectedType !== obligation.type;
    if (expectedMonth != null) {
      const year = expectedYear ?? obligation.period_year;
      const ym = year * 12 + (expectedMonth - 1);
      if (!(expectedMonth >= 1 && expectedMonth <= 12) || ym < startYm || ym > endYm) {
        mismatch = true;
      }
    } else if (
      expectedYear != null &&
      (expectedYear < start.getUTCFullYear() || expectedYear > end.getUTCFullYear())
    ) {
      mismatch = true;
    }
    if (mismatch) {
      return {
        ok: false,
        message: `La obligación encontrada es «${label}», que no corresponde al período o impuesto que pediste. Confirma con el usuario cuál es (míralas con list_fiscal_obligations) antes de registrar.`,
      };
    }
    if (TERMINAL_STATUSES.includes(obligation.status)) {
      return {
        ok: false,
        message: `«${label}» ya está ${STATUS_LABELS[obligation.status]?.toLowerCase() ?? 'cerrada'}: no admite más registros. Si te referías a otra, búscala con list_fiscal_obligations.`,
      };
    }

    const reference = cleanString(args.reference);
    const notes = cleanString(args.notes);
    if (kind === 'evidence') {
      return { ok: true, fiscalCtx: resolved.fiscalCtx, obligation, label, kind, evidence_type, reference, notes };
    }

    if (!PAYABLE_STATUSES.includes(obligation.status)) {
      return {
        ok: false,
        message: `«${label}» está ${STATUS_LABELS[obligation.status]?.toLowerCase() ?? obligation.status}: solo se registra el pago de una obligación presentada o aceptada. Márcala presentada primero en «Operación fiscal».`,
      };
    }
    const amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, message: 'Indica el valor pagado (mayor que cero), tal como aparece en el comprobante.' };
    }
    const paid_at = isoDay(args.paid_at);
    if (!paid_at || !/^\d{4}-\d{2}-\d{2}$/.test(String(args.paid_at))) {
      return { ok: false, message: 'Indica la fecha del pago del comprobante en formato AAAA-MM-DD.' };
    }
    const today = new Date().toISOString().slice(0, 10);
    if (paid_at > today) {
      return { ok: false, message: 'La fecha del pago no puede ser futura. Pide la fecha que aparece en el comprobante.' };
    }
    const periodStart = isoDay(obligation.period_start);
    if (periodStart && paid_at < periodStart) {
      return {
        ok: false,
        message: `La fecha del pago (${paid_at}) es anterior al período de «${label}». Revisa la fecha o busca la obligación correcta con list_fiscal_obligations.`,
      };
    }
    return {
      ok: true,
      fiscalCtx: resolved.fiscalCtx,
      obligation,
      label,
      kind,
      evidence_type,
      reference,
      amount: Math.round(amount * 100) / 100,
      paid_at,
      notes,
    };
  }

  // ─── configure_withholding_and_ica: validación compartida ─────────────
  type ConceptPlan =
    | { ok: false; message: string; errorCode?: string }
    | {
        ok: true;
        mode: 'update';
        concept: any;
        dto: UpdateWithholdingConceptDto;
        changes: ToolPreview['changes'];
        /** El cambio saca al concepto de la tabla oficial (QUI-1208). */
        unfollows_official: boolean;
      }
    | {
        ok: true;
        mode: 'create';
        dto: CreateWithholdingConceptDto;
        changes: ToolPreview['changes'];
      };

  const CONCEPT_FIELD_LABELS: Record<string, string> = {
    name: 'Nombre',
    rate: 'Tarifa',
    min_uvt_threshold: 'Base mínima (UVT)',
    applies_to: 'Aplica a',
    supplier_type_filter: 'Tipo de proveedor',
    withholding_type: 'Tipo de retención',
    account_code: 'Cuenta contable',
    is_active: 'Activo',
  };

  /** Lo que fija la tabla oficial: cambiarlo a mano deja de seguirla. */
  const OFFICIAL_FIELDS = [
    'rate',
    'min_uvt_threshold',
    'applies_to',
    'supplier_type_filter',
    'withholding_type',
  ];

  /** Valor que se aplica hoy: el oficial si el concepto lo sigue (QUI-1208). */
  function currentConceptValue(concept: any, field: string): unknown {
    return field === 'rate' || field === 'min_uvt_threshold'
      ? (concept.official?.[field] ?? concept[field])
      : concept[field];
  }

  /** Lo que quedó guardado de la obligación, leído de nuevo. */
  const readSavedObligation = (
    fiscalCtx: FiscalOperationsContext,
    obligation_id: number,
    evidence_id: number | undefined,
  ) =>
    readBack(
      async () => {
        const saved: any = await deps.obligationsService.findOne(
          [fiscalCtx],
          obligation_id,
        );
        // Sin el soporte recién adjuntado no se da por comprobado.
        return evidence_id !== undefined && saved?.evidence_id === evidence_id
          ? saved
          : null;
      },
      (saved: any) => ({
        estado: STATUS_LABELS[saved.status] ?? saved.status,
        soporte:
          EVIDENCE_LABELS[saved.evidence?.evidence_type as EvidenceType] ??
          'Adjunto',
        valor_del_soporte: saved.evidence?.metadata?.amount ?? null,
        fecha_del_soporte: saved.evidence?.metadata?.paid_at ?? null,
      }),
      'list_fiscal_obligations',
    );

  function formatConceptValue(field: string, value: unknown): unknown {
    if (value === null || value === undefined || value === '') return '(vacío)';
    if (field === 'rate') return percent(value);
    if (field === 'is_active') return value ? 'Sí' : 'No';
    if (field === 'withholding_type') return WITHHOLDING_TYPE_LABELS[String(value)] ?? value;
    if (field === 'applies_to') return APPLIES_TO_LABELS[String(value)] ?? value;
    if (field === 'min_uvt_threshold') return Number(value);
    return value;
  }

  function conceptPatch(args: Record<string, any>): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (args.rate_percent !== undefined) {
      patch.rate = Math.round((Number(args.rate_percent) / 100) * 1e8) / 1e8;
    }
    for (const key of [
      'name',
      'min_uvt_threshold',
      'applies_to',
      'supplier_type_filter',
      'withholding_type',
      'account_code',
      'is_active',
    ]) {
      if (args[key] !== undefined) patch[key] = args[key];
    }
    return patch;
  }

  async function planConcept(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ConceptPlan> {
    if (!context?.organization_id || !context?.store_id) {
      return { ok: false, message: 'Sin tienda en contexto: las retenciones se configuran dentro de una tienda. Abre la tienda y pide esto desde su chat.' };
    }
    const code = cleanString(args.concept_code);
    if (!code) {
      return { ok: false, message: 'Indica el código del concepto de retención (lo ves en Contabilidad › Impuestos › Retenciones).' };
    }
    const patch = conceptPatch(args);
    if (Object.keys(patch).length === 0) {
      return { ok: false, message: 'Sin cambios: indica la tarifa, la base mínima, la cuenta o si queda activo.' };
    }

    const concepts = ((await deps.withholdingTaxService.findAllConcepts()) ?? []) as any[];
    const concept = concepts.find(
      (c) => String(c.code).trim().toLowerCase() === code.toLowerCase(),
    );

    if (concept) {
      const validated = toValidatedDto(UpdateWithholdingConceptDto, patch);
      if (!validated.ok) return { ok: false, message: validated.message };
      const differs = (field: string, to: unknown) => {
        const from = currentConceptValue(concept, field);
        return field === 'rate' || field === 'min_uvt_threshold'
          ? Number(from) !== Number(to)
          : from !== to;
      };
      const change = (field: string, to: unknown) => ({
        field,
        label: CONCEPT_FIELD_LABELS[field] ?? field,
        from: formatConceptValue(field, currentConceptValue(concept, field)),
        to: formatConceptValue(field, to),
      });
      const changed = Object.keys(patch).filter((field) => differs(field, patch[field]));
      if (changed.length === 0) {
        return { ok: false, message: `El concepto «${concept.name}» ya tiene esos valores: no hay nada que cambiar.` };
      }
      const unfollows_official =
        !!concept.official_code && changed.some((field) => OFFICIAL_FIELDS.includes(field));
      // Al soltar la tabla, la tarifa o la base que no se pidió cambiar vuelve
      // a la propia: también se muestra.
      const reverted = unfollows_official
        ? ['rate', 'min_uvt_threshold'].filter(
            (field) => patch[field] === undefined && differs(field, concept[field]),
          )
        : [];
      // `PartialType` hereda los valores por defecto del DTO de creación
      // (retefuente, base 0, «any»): solo viaja lo que cambia, o una edición de
      // reteICA la volvería retefuente. Al soltar la tabla viaja todo lo pedido:
      // lo que coincide con el oficial puede no coincidir con lo propio.
      const dto = Object.fromEntries(
        (unfollows_official ? Object.keys(patch) : changed).map((k) => [
          k,
          (validated.dto as Record<string, unknown>)[k],
        ]),
      ) as UpdateWithholdingConceptDto;
      return {
        ok: true,
        mode: 'update',
        concept,
        dto,
        changes: [
          ...changed.map((field) => change(field, patch[field])),
          ...reverted.map((field) => change(field, concept[field])),
        ],
        unfollows_official,
      };
    }

    const missingForCreate = ['name', 'rate', 'applies_to', 'withholding_type'].filter(
      (k) => patch[k] === undefined,
    );
    const validated =
      missingForCreate.length === 0
        ? toValidatedDto(CreateWithholdingConceptDto, { code, ...patch })
        : ({
            ok: false,
            message: `Faltan: ${missingForCreate.map((k) => CONCEPT_FIELD_LABELS[k]).join(', ')}.`,
          } as const);
    if (!validated.ok) {
      const available = concepts
        .map((c) => `${c.code} (${c.name})`)
        .slice(0, 20)
        .join(', ');
      return {
        ok: false,
        message: `No existe un concepto con el código ${code}. Para crearlo indica nombre, tarifa, a qué aplica y el tipo de retención. ${available ? `Conceptos actuales: ${available}.` : ''} ${validated.message}`.trim(),
      };
    }
    // Valores efectivos del DTO (incluye los que pone por defecto: base 0,
    // cualquier proveedor), para que la vista previa muestre lo que se guarda.
    const effective = validated.dto as unknown as Record<string, unknown>;
    const changes = ['code', ...Object.keys(CONCEPT_FIELD_LABELS)]
      .filter((field) => effective[field] !== undefined)
      .map((field) => ({
        field,
        label: field === 'code' ? 'Código' : CONCEPT_FIELD_LABELS[field],
        from: null,
        to: formatConceptValue(field, effective[field]),
      }));
    return { ok: true, mode: 'create', dto: validated.dto, changes };
  }

  /** Re-chequeo del candado de plan en el handler (la vista previa es proyección). */
  async function assertPlanInHandler(
    context: ToolExecutionContext,
  ): Promise<string | null> {
    if (!deps.planEmissionGate) return null;
    try {
      await deps.planEmissionGate.assertIncludes(
        'invoicing',
        {
          organization_id: context.organization_id ?? null,
          store_id: context.store_id ?? null,
        },
        { document: 'invoice' },
      );
      return null;
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      const message = (error.getResponse() as { message?: unknown })?.message;
      return typeof message === 'string' && message ? message : error.message;
    }
  }

  return [
    // ─── get_fiscal_wizard_pending_items (N0) ────────────────────────────
    {
      name: 'get_fiscal_wizard_pending_items',
      version: '1',
      domain: 'fiscal',
      readOnly: true,
      mergedInto: {
        tool: 'get_fiscal_overview',
        preset: { view: 'pending' },
        when: (args) => args.view === 'pending',
      },
      description:
        'Lista lo que el asistente fiscal marca como pendiente, con los mismos textos que ve el usuario en pantalla. Úsala para «¿qué me falta para facturar?» o «¿por qué no puedo emitir?». No la uses para el estado de cada área fiscal (get_fiscal_status) ni para obligaciones por vencer (list_fiscal_obligations). No tiene requisitos. Devuelve si ya puedes facturar, un resumen, el aviso de plan si no incluye emisión y, por área, cada pendiente con su nombre, detalle, si bloquea y la pantalla donde se resuelve.',
      parameters: { type: 'object', properties: { ...pageParameters(30) } },
      requiredPermissions: [PERM_DASHBOARD],
      handler: guard(async (args, context) => {
        if (!context?.organization_id || !context?.store_id) {
          return {
            error:
              'Sin tienda en contexto: los pendientes del asistente se consultan dentro de una tienda.',
          };
        }
        // RV0.7: el plan es el primer candado de la emisión
        // (`InvoiceEmissionGateService`); el asistente no lo evalúa.
        const planLock = await emissionLockPreview(deps.planEmissionGate, {
          family: 'invoicing',
          document: 'invoice',
          context,
          target: 'Facturar',
        });
        const all = await deps.emissionPending.all({
          organization_id: context.organization_id,
          store_id: context.store_id,
        });
        const { rows, page } = pageRows(
          FAMILY_ORDER.flatMap((family) =>
            (all[family] ?? []).map((item) => ({ family, item })),
          ),
          args,
          30,
        );
        const families = FAMILY_ORDER.filter((f) =>
          rows.some((r) => r.family === f),
        ).map((f) => ({
          area: FAMILY_LABELS[f],
          items: rows
            .filter((r) => r.family === f)
            .map((r) => presentPending(r.item)),
        }));
        const blocking = (all.invoicing ?? []).filter((i) => i.blocks_emission);
        const wizardSummary =
          blocking.length === 0
            ? 'Nada bloquea la facturación electrónica según el asistente.'
            : `Te faltan ${blocking.length} paso(s) para poder facturar: ${blocking.map((i) => i.label).join(', ')}.`;
        if (planLock) {
          return {
            can_invoice: false,
            plan_notice: planLock.message,
            summary:
              blocking.length === 0
                ? planLock.message
                : `${planLock.message} Además, según el asistente: ${wizardSummary}`,
            areas: families,
            ...page,
          };
        }
        return {
          can_invoice: blocking.length === 0,
          summary: wizardSummary,
          areas: families,
          ...page,
        };
      }),
    },

    // ─── diagnose_tax_obligations_by_regime (N0) ─────────────────────────
    {
      name: 'diagnose_tax_obligations_by_regime',
      version: '1',
      domain: 'fiscal',
      readOnly: true,
      description:
        'Dice qué obligaciones tributarias le aplican a la tienda según su régimen, para un mes o un año, con la misma regla de «Generar obligaciones» y sin crear ni cambiar nada. Úsala para «¿qué impuestos me toca declarar?» o «¿qué debo presentar este año?». No la uses para ver obligaciones ya creadas y sus vencimientos (list_fiscal_obligations) ni para calcular una declaración (get_declaration_draft). Requiere que la tienda tenga su entidad contable fiscal configurada. Devuelve el régimen, IVA y periodicidad, impuesto al consumo, gran contribuyente, tipo de persona, las obligaciones que aplican y notas.',
      parameters: {
        type: 'object',
        properties: {
          period_year: { type: 'number', description: 'Año a revisar, entre 2000 y 2100 (por defecto el actual).' },
          period_month: { type: 'number', description: 'Mes de 1 a 12 (opcional). Sin mes, se revisa el año completo.' },
        },
      },
      requiredPermissions: [PERM_OBLIGATIONS_READ],
      handler: guard(async (args, context) => {
        const resolved = await resolveGuardedContext(context);
        if ('error' in resolved) return resolved;
        const year =
          args.period_year === undefined ? new Date().getUTCFullYear() : toPositiveInt(args.period_year);
        if (!year || year < 2000 || year > 2100) {
          return {
            error: 'Año no válido.',
            next_step: 'Usa diagnose_tax_obligations_by_regime con un año entre 2000 y 2100.',
          };
        }
        const month = args.period_month === undefined ? undefined : toPositiveInt(args.period_month);
        if (args.period_month !== undefined && (!month || month > 12)) {
          return {
            error: 'Mes no válido: usa un número de 1 a 12.',
            next_step:
              'Usa diagnose_tax_obligations_by_regime con period_month entre 1 y 12, o sin mes.',
          };
        }

        const profile: TaxpayerProfile = await deps.obligationsService.taxpayerProfile(
          resolved.fiscalCtx,
        );
        const types = await deps.obligationsService.detectDefaultTypes(resolved.fiscalCtx, {
          period_year: year,
          ...(month ? { period_month: month } : {}),
        });

        const notes: string[] = [];
        if (profile.income_regime === 'SIMPLE') {
          notes.push(
            'En el Régimen Simple el ICA va dentro del impuesto unificado y no se practican retenciones (salvo las laborales); el IVA se declara una vez al año.',
          );
        }
        if (!profile.vat_responsible) {
          notes.push('No eres responsable de IVA: no hay declaración de IVA.');
        }
        if (profile.vat_responsible && !profile.vat_periodicity) {
          notes.push('Falta indicar si tu IVA es bimestral o cuatrimestral en tus datos fiscales.');
        }
        if (!profile.person_type) {
          notes.push('Falta indicar si eres persona natural o jurídica: sin eso no se diagnostica la renta.');
        }

        return {
          period: month ? `${String(month).padStart(2, '0')}/${year}` : String(year),
          regime: REGIME_LABELS[profile.income_regime] ?? profile.income_regime,
          vat_responsible: profile.vat_responsible,
          vat_periodicity: profile.vat_periodicity
            ? VAT_PERIODICITY_LABELS[profile.vat_periodicity]
            : null,
          inc_responsible: profile.inc_responsible,
          large_taxpayer: profile.large_taxpayer,
          person_type:
            profile.person_type === 'NATURAL'
              ? 'Persona natural'
              : profile.person_type === 'JURIDICA'
                ? 'Persona jurídica'
                : null,
          obligations: types.map((t) => OBLIGATION_TYPE_LABELS[t] ?? 'Obligación fiscal'),
          notes,
          writes: false,
        };
      }),
    },

    // ─── configure_withholding_and_ica (N1, strict) ──────────────────────
    {
      name: 'configure_withholding_and_ica',
      version: '1',
      domain: 'withholding',
      description:
        'Crea o edita un concepto de retención (en la fuente, de IVA o reteICA). Úsala para «sube la retefuente de compras al 2,5 %» o «crea el reteICA de Bogotá». Cambia tarifa en porcentaje, base mínima en UVT, cuenta contable o si está activo; lo busca por su código y, si no existe, lo crea con nombre, tarifa, a qué aplica y tipo. No la uses para calcular cuánto retener (calculate_withholding) ni para proyectar las retenciones de una operación (preview_withholding). Requiere un plan con emisión electrónica. Devuelve el concepto guardado con código, nombre, tarifa, base, tipo y si está activo. Los cambios rigen desde ahora.',
      parameters: {
        type: 'object',
        properties: {
          concept_code: { type: 'string', description: 'Código del concepto (ej. RF-COMPRAS, RETEICA-BOG).' },
          rate_percent: { type: 'number', description: 'Tarifa en porcentaje: 2.5 = 2,5 %.' },
          min_uvt_threshold: { type: 'number', description: 'Base mínima en UVT desde la que se retiene.' },
          is_active: { type: 'boolean', description: 'Si el concepto queda activo.' },
          account_code: { type: 'string', description: 'Cuenta del PUC donde se contabiliza.' },
          name: { type: 'string', description: 'Nombre (obligatorio al crear).' },
          applies_to: {
            type: 'string',
            enum: ['purchase', 'service', 'rent', 'fees', 'other'],
            description: 'A qué aplica: compras, servicios, arrendamientos, honorarios u otros (obligatorio al crear).',
          },
          withholding_type: {
            type: 'string',
            enum: ['retefuente', 'reteiva', 'reteica'],
            description: 'Tipo de retención (obligatorio al crear).',
          },
          supplier_type_filter: {
            type: 'string',
            enum: ['gran_contribuyente', 'regimen_simple', 'persona_natural', 'any'],
            description: 'Tipo de proveedor al que se retiene (al crear, por defecto cualquiera).',
          },
        },
        required: ['concept_code'],
      },
      requiredPermissions: [PERM_WITHHOLDING_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      preview: async (args, context): Promise<ToolPreview> => {
        const target = 'Configurar retenciones';
        const locked = await emissionLockPreview(deps.planEmissionGate, {
          family: 'invoicing',
          document: 'invoice',
          context,
          target,
        });
        if (locked) return { ...locked, domain: 'withholding' };
        const plan = await planConcept(args ?? {}, context);
        if (!plan.ok) return previewError(target, plan.message, 'withholding');
        const name =
          plan.mode === 'update' ? plan.concept.name : String(plan.dto.name);
        return {
          status: 'ok',
          target:
            plan.mode === 'update'
              ? `Concepto de retención «${name}»`
              : `Nuevo concepto de retención «${name}»`,
          changes: plan.changes,
          message: [
            plan.mode === 'update' && plan.unfollows_official
              ? `«${name}» sigue la tabla oficial. Si confirmas, deja de seguirla: usará tus propios valores y no se actualizará sola cuando cambie la ley.`
              : '',
            'Afecta las retenciones que se calculen desde ahora; las ya practicadas no cambian.',
          ]
            .filter(Boolean)
            .join(' '),
          domain: 'withholding',
        };
      },
      handler: guard(async (args, context) => {
        const planBlocked = await assertPlanInHandler(context);
        if (planBlocked) {
          return {
            error: planBlocked,
            next_step: 'El plan se revisa y cambia en la pantalla de suscripción de la tienda.',
          };
        }
        const plan = await planConcept(args ?? {}, context);
        if (!plan.ok) return { error: plan.message };
        const saved: any =
          plan.mode === 'update'
            ? plan.unfollows_official
              ? await deps.withholdingTaxService.updateConcept(plan.concept.id, plan.dto, {
                  unfollow_official: true,
                })
              : await deps.withholdingTaxService.updateConcept(plan.concept.id, plan.dto)
            : await deps.withholdingTaxService.createConcept(plan.dto);
        // Si sigue la tabla, la respuesta dice el valor oficial, que es el que rige.
        const effective = {
          ...saved,
          official:
            plan.mode === 'update' && !plan.unfollows_official ? plan.concept.official : null,
        };
        return {
          applied: true,
          action: plan.mode === 'update' ? 'Concepto actualizado' : 'Concepto creado',
          concept: {
            code: saved?.code,
            name: saved?.name,
            rate: percent(currentConceptValue(effective, 'rate')),
            min_uvt_threshold: Number(currentConceptValue(effective, 'min_uvt_threshold') ?? 0),
            withholding_type:
              WITHHOLDING_TYPE_LABELS[String(saved?.withholding_type)] ?? null,
            is_active: saved?.is_active !== false,
          },
          // Cambiar «Aplica a» puede mover la cuenta del asiento sin pedirlo.
          ...(saved?.account_notice ? { aviso_cuenta: saved.account_notice } : {}),
          ...(await readBack(
            async () =>
              (await deps.withholdingTaxService.findAllConcepts()).find(
                (concept: any) => concept.id === saved?.id,
              ),
            (concept: any) => ({
              codigo: concept.code,
              nombre: concept.name,
              tarifa: percent(currentConceptValue(concept, 'rate')),
              base_minima_uvt: Number(
                currentConceptValue(concept, 'min_uvt_threshold') ?? 0,
              ),
              tipo:
                WITHHOLDING_TYPE_LABELS[String(concept.withholding_type)] ??
                null,
              aplica_a: formatConceptValue('applies_to', concept.applies_to),
              tipo_de_proveedor: formatConceptValue(
                'supplier_type_filter',
                concept.supplier_type_filter,
              ),
              cuenta_contable: formatConceptValue(
                'account_code',
                concept.account_code,
              ),
              activo: concept.is_active !== false,
            }),
            'Contabilidad › Impuestos › Retenciones',
          )),
        };
      }),
    },

    // ─── record_fiscal_payment_or_evidence (N2, strict, irreversible) ────
    {
      name: 'record_fiscal_payment_or_evidence',
      version: '1',
      domain: 'fiscal',
      description:
        'Registra el pago o una evidencia de una obligación fiscal real. Úsala para «ya pagué el IVA» o «adjunta el comprobante de la retención» (recibo, comprobante bancario, formulario, respuesta de la DIAN). Busca antes la obligación con list_fiscal_obligations y pasa el año, mes e impuesto que dijo el usuario para no registrar sobre otra. No la uses para consultar obligaciones (list_fiscal_obligations) ni para calcular la declaración (get_declaration_draft). Requiere entidad contable fiscal configurada y una obligación no pagada ni cancelada; el pago exige que esté presentada o aceptada y una fecha ni futura ni anterior al período. Devuelve lo registrado; el pago la deja pagada y no se puede deshacer.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['payment', 'evidence'], description: 'payment registra un pago; evidence solo adjunta una evidencia.' },
          obligation_id: { type: 'number', description: 'Obligación elegida de list_fiscal_obligations (uso interno, no se muestra).' },
          expected_period_year: { type: 'number', description: 'Año del período que nombró el usuario.' },
          expected_period_month: { type: 'number', description: 'Mes del período que nombró el usuario.' },
          expected_type: { type: 'string', description: 'Tipo de obligación que nombró el usuario (ej. vat_return).' },
          evidence_type: { type: 'string', enum: [...EVIDENCE_TYPES], description: 'Qué soporte es; en un pago, por defecto recibo de pago.' },
          reference: { type: 'string', description: 'Número de formulario, referencia bancaria o radicado.' },
          amount: { type: 'number', description: 'Valor pagado (solo pago).' },
          paid_at: { type: 'string', description: 'Fecha del pago según el comprobante, AAAA-MM-DD (solo pago). Queda en la evidencia; la obligación se marca pagada con la fecha del registro.' },
          notes: { type: 'string', description: 'Nota opcional.' },
        },
        required: ['kind', 'obligation_id'],
      },
      requiredPermissions: [PERM_OBLIGATIONS_WRITE, PERM_EVIDENCE_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planRecord(args ?? {}, context);
        if (!plan.ok) return previewError('Registrar obligación fiscal', plan.message, 'fiscal');
        // La fecha que dice el usuario es la del comprobante: queda en la
        // evidencia. La obligación se marca pagada con la fecha del registro
        // (la misma regla de la pantalla), así que no se muestra como cambio.
        const evidenceText = `${EVIDENCE_LABELS[plan.evidence_type]}${plan.reference ? ` (${plan.reference})` : ''}${plan.kind === 'payment' && plan.paid_at ? `, pago del ${plan.paid_at} según el comprobante` : ''}`;
        const changes: ToolPreview['changes'] = [
          { field: 'evidencia', label: 'Evidencia', from: plan.obligation.evidence ? 'Ya tiene una' : 'Sin evidencia', to: evidenceText },
        ];
        if (plan.kind === 'payment') {
          changes.push(
            { field: 'estado', label: 'Estado', from: STATUS_LABELS[plan.obligation.status], to: 'Pagada' },
            { field: 'valor_pagado', label: 'Valor pagado', from: null, to: plan.amount },
          );
        }
        return {
          status: 'warning',
          target: plan.label,
          label: plan.kind === 'payment' ? `Registrar el pago de ${plan.label}` : `Adjuntar evidencia a ${plan.label}`,
          changes,
          message:
            plan.kind === 'payment'
              ? `Una obligación pagada queda cerrada y no se puede reabrir. ${PAYMENT_DATE_NOTE}`
              : 'La evidencia queda registrada en el historial de la obligación.',
          domain: 'fiscal',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planRecord(args ?? {}, context);
        if (!plan.ok) return { error: plan.message };
        const evidence: any = await deps.evidenceService.attachToObligation(
          [plan.fiscalCtx],
          plan.obligation.id,
          {
            evidence_type: plan.evidence_type,
            metadata: {
              source: 'vex',
              ...(plan.reference ? { reference: plan.reference } : {}),
              ...(plan.amount !== undefined ? { amount: plan.amount } : {}),
              ...(plan.paid_at ? { paid_at: plan.paid_at } : {}),
              ...(plan.notes ? { notes: plan.notes } : {}),
            },
          } as any,
        );
        if (plan.kind === 'evidence') {
          return {
            applied: true,
            obligation: plan.label,
            evidence: EVIDENCE_LABELS[plan.evidence_type],
            ...(await readSavedObligation(plan.fiscalCtx, plan.obligation.id, evidence?.id)),
          };
        }
        try {
          const updated: any = await deps.obligationsService.updateStatus(
            [plan.fiscalCtx],
            plan.obligation.id,
            {
              status: 'paid',
              evidence_id: evidence?.id,
              ...(plan.notes ? { notes: plan.notes } : {}),
              payment_info: {
                amount: plan.amount,
                paid_at: plan.paid_at,
                ...(plan.reference ? { reference: plan.reference } : {}),
              },
            } as any,
          );
          return {
            applied: true,
            obligation: plan.label,
            status: STATUS_LABELS[updated?.status] ?? 'Pagada',
            amount: plan.amount,
            receipt_paid_at: plan.paid_at,
            note: PAYMENT_DATE_NOTE,
            ...(await readSavedObligation(plan.fiscalCtx, plan.obligation.id, evidence?.id)),
          };
        } catch (error) {
          // La evidencia ya quedó guardada: se informa y se audita.
          return {
            applied: true,
            partial: true,
            obligation: plan.label,
            error:
              'Se guardó la evidencia, pero la obligación no quedó pagada. Revisa su estado en Obligaciones fiscales antes de reintentar.',
            detail: toolErrorMessage(error),
            ...(await readSavedObligation(plan.fiscalCtx, plan.obligation.id, evidence?.id)),
          };
        }
      }),
    },
  ];
}

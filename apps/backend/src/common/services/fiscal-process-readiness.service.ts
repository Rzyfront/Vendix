import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../prisma/services/store-prisma.service';
import { importUndoneEmployeeIds } from '../utils/import-undone-employees.util';
import { resolveUvt } from './uvt-resolver';
import { FiscalScopeService } from './fiscal-scope.service';

/**
 * F1 · T1.0 (R5 · DT-38) — procesos fiscales que escriben sin emitir.
 *
 * Ver, listar, exportar, configurar y guardar borradores no aparecen aquí: no
 * piden nada (F1-R1).
 *
 * F2 · T2.0 (F2-R6): `emission` es el candado de emisión (plan → área →
 * habilitación) preguntado sin lanzar. No vive aquí: delega en
 * `InvoiceEmissionGateService.evaluate`, que se registra al iniciar el módulo
 * de facturación. Un solo candado, no dos.
 */
export type FiscalProcess =
  | 'manual_journal_entry'
  | 'payroll_settlement'
  | 'withholding_apply'
  | 'tax_declaration_draft'
  | 'emission';

/** F2-R5: un dato que falta para emitir (claves de `PendingItem`, S7). */
export interface EmissionPendingItem {
  key: string;
  label: string;
  action_route: string;
}

/** F2-R7: respuesta del candado de emisión sin lanzar. */
export interface EmissionEvaluation {
  ready: boolean;
  /** `error_code` del primer candado que falló (DT-4), o `null`. */
  code: string | null;
  /** Mensaje del primer candado que falló, o `null`. */
  reason: string | null;
  pending: EmissionPendingItem[];
  /** Ruta del catálogo de planes cuando lo que falla es el plan. */
  upgrade_url?: string | null;
  /** DT-44: marcar la venta solo con el área activa y un pendiente o fallo real. */
  alert: boolean;
}

export type EmissionEvaluator = (ctx: {
  organization_id: number;
  store_id: number | null;
}) => Promise<EmissionEvaluation>;

/** Un requisito que falta, con la pantalla donde se completa (ruta del frontend, sin ids). */
export interface FiscalProcessMissing {
  code: string;
  message: string;
  action_route: string;
}

export interface FiscalProcessReadiness {
  ready: boolean;
  /** Acción en palabras del comerciante, para el mensaje del 422. */
  action_label: string;
  missing: FiscalProcessMissing[];
}

export interface FiscalProcessContext {
  organization_id: number;
  store_id: number | null;
  /** Fecha del documento que se va a registrar (asiento, retención), si viene. */
  date?: Date | null;
}

const MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

export const FISCAL_PROCESS_LABELS: Record<FiscalProcess, string> = {
  manual_journal_entry: 'registrar un asiento manual',
  payroll_settlement: 'liquidar la nómina',
  withholding_apply: 'aplicar una retención',
  tax_declaration_draft: 'preparar el borrador de la declaración',
  emission: 'emitir documentos electrónicos',
};

/**
 * Tabla de DT-38 (§5 del ODD de F1): qué necesita cada proceso para operar.
 * Fuente única; la usa `ProcessReadinessGuard` (`@RequireProcessReady`).
 *
 * Lee la entidad fiscal de la tienda o de la organización en contexto con el
 * cliente sin scope y filtros explícitos (`organization_id` +
 * `accounting_entity_id`, más las filas legadas sin entidad), porque el guard
 * corre igual en controladores de tienda y de organización. Solo cuenta filas:
 * nunca devuelve datos al usuario.
 */
@Injectable()
export class FiscalProcessReadinessService {
  private emissionEvaluator: EmissionEvaluator | null = null;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  /** F2-R6: `InvoiceEmissionGateService` registra aquí su `evaluate`. */
  registerEmissionEvaluator(evaluator: EmissionEvaluator): void {
    this.emissionEvaluator = evaluator;
  }

  /**
   * F5-R8 (DT-39): the emission lock asked without throwing — area active and
   * no blocking pending item. `null` when the invoicing module is not loaded
   * (callers keep their previous behavior).
   */
  async isAreaAutomationReady(
    _area: 'invoicing',
    ctx: { organization_id: number; store_id: number | null },
  ): Promise<EmissionEvaluation | null> {
    if (!this.emissionEvaluator) return null;
    return this.emissionEvaluator(ctx);
  }

  async isProcessReady(
    process: FiscalProcess,
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessReadiness> {
    const missing = await this.collectMissing(process, ctx);
    return {
      ready: missing.length === 0,
      action_label: FISCAL_PROCESS_LABELS[process],
      missing,
    };
  }

  private async collectMissing(
    process: FiscalProcess,
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    switch (process) {
      case 'manual_journal_entry':
        return this.manualJournalEntry(ctx);
      case 'payroll_settlement':
        return this.payrollSettlement(ctx);
      case 'withholding_apply':
        return this.withholdingApply(ctx);
      case 'tax_declaration_draft':
        return this.taxDeclarationDraft(ctx);
      case 'emission':
        return this.emission(ctx);
      default:
        return [];
    }
  }

  /**
   * F2-R6: el mismo candado de F2-R1 (plan → área → habilitación) sin lanzar.
   * Sin evaluador registrado (contexto sin el módulo de facturación) no hay
   * forma de afirmar que se puede emitir: es un error de cableado.
   */
  private async emission(
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    if (!this.emissionEvaluator) {
      throw new Error(
        'FiscalProcessReadinessService: emission evaluator not registered (InvoicingModule not loaded)',
      );
    }
    const result = await this.emissionEvaluator({
      organization_id: ctx.organization_id,
      store_id: ctx.store_id,
    });
    if (result.ready) return [];
    if (result.pending.length > 0) {
      return result.pending.map((item) => ({
        code: item.key,
        message: item.label,
        action_route: item.action_route,
      }));
    }
    return [
      {
        code: result.code ?? 'EMISSION_BLOCKED',
        message:
          result.reason ??
          'Esta tienda no puede emitir documentos electrónicos todavía.',
        action_route: result.upgrade_url ?? '/admin/fiscal/wizard',
      },
    ];
  }

  private client() {
    return this.prisma.withoutScope() as any;
  }

  private async entityId(ctx: FiscalProcessContext): Promise<number | null> {
    return this.fiscalScope.findFiscalAccountingEntityId({
      organization_id: ctx.organization_id,
      store_id: ctx.store_id,
    });
  }

  /** Filas de la entidad o legadas sin entidad (columna opcional). */
  private entityWhere(organization_id: number, entity_id: number | null) {
    return entity_id
      ? {
          organization_id,
          OR: [
            { accounting_entity_id: entity_id },
            { accounting_entity_id: null },
          ],
        }
      : { organization_id, accounting_entity_id: null };
  }

  private async manualJournalEntry(
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    const client = this.client();
    const entity_id = await this.entityId(ctx);
    const scope = this.entityWhere(ctx.organization_id, entity_id);
    const missing: FiscalProcessMissing[] = [];

    const accounts = await client.chart_of_accounts.count({
      where: { ...scope, is_active: true, accepts_entries: true },
    });
    if (accounts === 0) {
      missing.push({
        code: 'CHART_OF_ACCOUNTS',
        message: 'Carga el plan de cuentas.',
        action_route: '/admin/accounting/chart-of-accounts',
      });
    }

    const date = ctx.date && !isNaN(ctx.date.getTime()) ? ctx.date : null;
    const periods = await client.fiscal_periods.count({
      where: {
        ...scope,
        status: 'open',
        ...(date && { start_date: { lte: date }, end_date: { gte: date } }),
      },
    });
    if (periods === 0) {
      missing.push({
        code: 'FISCAL_PERIOD',
        message: date
          ? `Abre el periodo de ${MONTHS[date.getUTCMonth()]} de ${date.getUTCFullYear()}.`
          : 'Abre un periodo contable.',
        action_route: '/admin/accounting/fiscal-periods',
      });
    }
    return missing;
  }

  private async payrollSettlement(
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    const undone = ctx.store_id ? [] : await importUndoneEmployeeIds(this.client(), ctx.organization_id);
    const employees = await this.client().employees.count({
      where: {
        ...(undone.length ? { id: { notIn: undone } } : {}),
        organization_id: ctx.organization_id,
        status: 'active',
        base_salary: { gt: 0 },
        ...(ctx.store_id && {
          employee_stores: {
            some: { store_id: ctx.store_id, status: 'active' },
          },
        }),
      },
    });
    if (employees > 0) return [];
    return [
      {
        code: 'PAYROLL_EMPLOYEE',
        message: 'Registra al menos un empleado activo con contrato y salario.',
        action_route: '/admin/payroll/employees',
      },
    ];
  }

  private async withholdingApply(
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    const client = this.client();
    const entity_id = await this.entityId(ctx);
    const scope = this.entityWhere(ctx.organization_id, entity_id);
    const year = (ctx.date ?? new Date()).getUTCFullYear();
    const missing: FiscalProcessMissing[] = [];

    const concepts = await client.withholding_concepts.count({
      where: { ...scope, is_active: true },
    });
    if (concepts === 0) {
      missing.push({
        code: 'WITHHOLDING_CONCEPT',
        message: 'Configura al menos un concepto de retención.',
        action_route: '/admin/accounting/taxes/withholding',
      });
    }

    // Sin UVT del año se usa la anterior: solo falta si no hay ninguna.
    const uvt = await resolveUvt(client, {
      organization_id: ctx.organization_id,
      year,
      accounting_entity_id: entity_id,
    });
    if (!uvt) {
      missing.push({
        code: 'UVT_VALUE',
        message: `Registra el valor de la UVT de ${year}.`,
        action_route: '/admin/accounting/taxes/withholding',
      });
    }
    return missing;
  }

  private async taxDeclarationDraft(
    ctx: FiscalProcessContext,
  ): Promise<FiscalProcessMissing[]> {
    const entity_id = await this.entityId(ctx);
    const obligations = entity_id
      ? await this.client().fiscal_obligations.count({
          where: {
            organization_id: ctx.organization_id,
            accounting_entity_id: entity_id,
          },
        })
      : 0;
    if (obligations > 0) return [];
    return [
      {
        code: 'FISCAL_OBLIGATION',
        message: 'Genera las obligaciones fiscales del periodo.',
        action_route: '/admin/fiscal',
      },
    ];
  }
}

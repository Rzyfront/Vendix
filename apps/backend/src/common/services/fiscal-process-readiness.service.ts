import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../prisma/services/store-prisma.service';
import { FiscalScopeService } from './fiscal-scope.service';

/**
 * F1 · T1.0 (R5 · DT-38) — procesos fiscales que escriben sin emitir.
 *
 * Ver, listar, exportar, configurar y guardar borradores no aparecen aquí: no
 * piden nada (F1-R1). La emisión tampoco: conserva `ModuleFlowGuard` y sus
 * candados hasta F2 (F1-R3).
 */
export type FiscalProcess =
  | 'manual_journal_entry'
  | 'payroll_settlement'
  | 'withholding_apply'
  | 'tax_declaration_draft';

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
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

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
      default:
        return [];
    }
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
    const employees = await this.client().employees.count({
      where: {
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

    const uvt = await client.uvt_values.count({ where: { ...scope, year } });
    if (uvt === 0) {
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

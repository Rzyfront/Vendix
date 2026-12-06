import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { buildReportBuffer } from '../../../../common/reports/report-builder';
import { buildReportFilename } from '../../../../common/reports/report-response.util';
import type { ReportColumn } from '../../../../common/reports/report-column.types';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
  zonedWallClockToUtc,
} from '../../../../common/utils/store-timezone.util';
import { AI_WRITE_BATCH_STEP_UNDONE } from './write-batch-compensation.service';
import {
  AI_FISCAL_WRITE_APPLIED,
  FISCAL_MODULE_LABELS,
  fiscalModuleLabel,
  fiscalToolLabel,
} from './vex-fiscal-audit.labels';

export const VEX_FISCAL_LOG_MAX_LIMIT = 100;
/** Export cap; a larger range is truncated and the «Filtros» sheet says so. */
export const VEX_FISCAL_LOG_EXPORT_CAP = 10000;

export interface VexFiscalLogFilters {
  module?: string;
  user_id?: number;
  date_from?: string;
  date_to?: string;
  page?: number;
  limit?: number;
}

/** One readable row: names only, never internal ids (DT-68). */
export interface VexFiscalLogItem {
  occurred_at: Date | null;
  user_name: string;
  module: string | null;
  module_label: string;
  action_label: string;
  subject: string;
  responsibility_label: string;
  kind_label: string;
  before: string;
  after: string;
  fiscal_entity: string;
  fiscal_scope_label: string;
}

const SCOPE_LABELS: Record<string, string> = {
  STORE: 'La tienda',
  ORGANIZATION: 'La organización',
};

function isDateOnly(value: string | undefined): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** «Nombre: Clientes; Estado: Contabilizado» from a field map + its labels. */
function describe(
  values: Record<string, unknown> | null | undefined,
  labels: Record<string, string>,
): string {
  if (!values || typeof values !== 'object') return '—';
  const parts = Object.entries(values)
    .filter(([field]) => field !== 'result' && field !== 'outcome')
    .map(([field, value]) => `${labels[field] ?? field}: ${formatValue(value)}`);
  return parts.length ? parts.join('; ') : '—';
}

/**
 * FV0 · TV0.7 (R4 · RV0.6, DT-55; P1 = A) — «Registro de Vex»: what Vex
 * changed in the fiscal and accounting data of THIS store, readable and
 * downloadable in Excel with filters by module, user and date. Reads the
 * `audit_logs` rows `VexFiscalAuditService` and the batch undo write; it is a
 * screen outside the chat, so whoever holds the accounting reports permission
 * (owner, or the accountant the owner grants it) sees it without using Vex.
 */
@Injectable()
export class VexFiscalLogService {
  constructor(private readonly prisma: StorePrismaService) {}

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    return storeId;
  }

  /**
   * `audit_logs` is NOT tenant-scoped in StorePrismaService (base client), so
   * the store filter is explicit and always present.
   */
  private where(storeId: number, filters: VexFiscalLogFilters, tz: string) {
    const created_at: Record<string, Date> = {};
    if (isDateOnly(filters.date_from))
      created_at.gte = zonedDayStart(filters.date_from, tz);
    if (isDateOnly(filters.date_to)) {
      const end = zonedDayStart(filters.date_to, tz);
      created_at.lt = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    }
    return {
      store_id: storeId,
      OR: [
        { action: AI_FISCAL_WRITE_APPLIED },
        {
          action: AI_WRITE_BATCH_STEP_UNDONE,
          metadata: { path: ['fiscal_responsibility'], equals: 'standard' },
        },
        {
          action: AI_WRITE_BATCH_STEP_UNDONE,
          metadata: { path: ['fiscal_responsibility'], equals: 'strict' },
        },
      ],
      ...(filters.module
        ? { metadata: { path: ['module'], equals: filters.module } }
        : {}),
      ...(filters.user_id ? { user_id: filters.user_id } : {}),
      ...(Object.keys(created_at).length ? { created_at } : {}),
    };
  }

  async list(filters: VexFiscalLogFilters) {
    const storeId = this.storeId();
    const tz = await resolveStoreTimezone(this.prisma, storeId).catch(
      () => DEFAULT_STORE_TIMEZONE,
    );
    const page = Math.max(1, Math.floor(filters.page ?? 1));
    const limit = Math.min(
      VEX_FISCAL_LOG_MAX_LIMIT,
      Math.max(1, Math.floor(filters.limit ?? 25)),
    );
    const where = this.where(storeId, filters, tz) as any;
    const [rows, total, users] = await Promise.all([
      this.prisma.audit_logs.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { users: { select: { first_name: true, last_name: true } } },
      }),
      this.prisma.audit_logs.count({ where }),
      this.userOptions(storeId),
    ]);
    return {
      items: rows.map((row: any) => this.toItem(row)),
      total,
      page,
      limit,
      options: {
        modules: Object.entries(FISCAL_MODULE_LABELS).map(([value, label]) => ({
          value,
          label,
        })),
        users,
      },
    };
  }

  /** People who acted through Vex in this store: value for the filter, name to show. */
  private async userOptions(storeId: number) {
    const rows = await this.prisma.audit_logs.findMany({
      where: {
        store_id: storeId,
        action: { in: [AI_FISCAL_WRITE_APPLIED, AI_WRITE_BATCH_STEP_UNDONE] },
        user_id: { not: null },
      },
      distinct: ['user_id'],
      select: {
        user_id: true,
        users: { select: { first_name: true, last_name: true } },
      },
      take: 200,
    });
    return rows
      .filter((r: any) => r.user_id)
      .map((r: any) => ({ value: r.user_id as number, label: personName(r.users) }));
  }

  async export(
    filters: VexFiscalLogFilters,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const storeId = this.storeId();
    const tz = await resolveStoreTimezone(this.prisma, storeId).catch(
      () => DEFAULT_STORE_TIMEZONE,
    );
    const where = this.where(storeId, filters, tz) as any;
    const rows = await this.prisma.audit_logs.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: VEX_FISCAL_LOG_EXPORT_CAP + 1,
      include: { users: { select: { first_name: true, last_name: true } } },
    });
    const truncated = rows.length > VEX_FISCAL_LOG_EXPORT_CAP;
    const items = rows
      .slice(0, VEX_FISCAL_LOG_EXPORT_CAP)
      .map((row: any) => this.toItem(row));
    const userLabel = filters.user_id
      ? (await this.userOptions(storeId)).find((u) => u.value === filters.user_id)
          ?.label ?? 'Usuario seleccionado'
      : 'Todos';

    const columns: ReportColumn[] = [
      { key: 'occurred_at', header: 'Fecha y hora', type: 'datetime', width: 20 },
      { key: 'user_name', header: 'Usuario', type: 'text', width: 26 },
      { key: 'module_label', header: 'Módulo', type: 'text', width: 26 },
      { key: 'action_label', header: 'Acción', type: 'text', width: 36 },
      { key: 'kind_label', header: 'Tipo', type: 'text', width: 12 },
      { key: 'subject', header: 'Sobre qué', type: 'text', width: 40 },
      { key: 'before', header: 'Antes', type: 'text', width: 48 },
      { key: 'after', header: 'Después', type: 'text', width: 48 },
      { key: 'responsibility_label', header: 'Responsabilidad', type: 'text', width: 16 },
      { key: 'fiscal_entity', header: 'Entidad fiscal', type: 'text', width: 28 },
      { key: 'fiscal_scope_label', header: 'Lleva lo fiscal', type: 'text', width: 18 },
    ];
    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Filtros',
          tz,
          columns: [
            { key: 'filter', header: 'Filtro', type: 'text', width: 28 },
            { key: 'value', header: 'Valor', type: 'text', width: 80 },
          ],
          rows: [
            { filter: 'Reporte', value: 'Registro de Vex: cambios fiscales y contables' },
            {
              filter: 'Módulo',
              value: filters.module ? fiscalModuleLabel(filters.module) : 'Todos',
            },
            { filter: 'Usuario', value: userLabel },
            { filter: 'Desde', value: isDateOnly(filters.date_from) ? filters.date_from : 'Sin límite' },
            { filter: 'Hasta', value: isDateOnly(filters.date_to) ? filters.date_to : 'Sin límite' },
            { filter: 'Zona horaria', value: tz },
            { filter: 'Filas', value: String(items.length) },
            ...(truncated
              ? [
                  {
                    filter: 'Aviso',
                    value: `Se muestran las ${VEX_FISCAL_LOG_EXPORT_CAP} acciones más recientes; acota las fechas para ver el resto.`,
                  },
                ]
              : []),
          ],
        },
        {
          name: 'Registro',
          tz,
          columns,
          rows: items as unknown as Record<string, unknown>[],
        },
      ],
    });
    return {
      buffer,
      filename: buildReportFilename('registro-vex', { tz }),
    };
  }

  private toItem(row: any): VexFiscalLogItem {
    const meta = (row.metadata ?? {}) as Record<string, any>;
    const labels = (meta.field_labels ?? {}) as Record<string, string>;
    const undo = row.action === AI_WRITE_BATCH_STEP_UNDONE;
    return {
      occurred_at: row.created_at ?? null,
      user_name: personName(row.users),
      module: meta.module ?? null,
      module_label: meta.module_label ?? fiscalModuleLabel(meta.module),
      action_label: undo
        ? `Deshacer: ${meta.action_label ?? fiscalToolLabel(meta.tool)}`
        : (meta.action_label ?? fiscalToolLabel(meta.tool)),
      subject: meta.subject ?? '—',
      responsibility_label:
        meta.fiscal_responsibility === 'strict' ? 'Fiscal' : 'Contable',
      kind_label: undo ? 'Deshacer' : 'Aplicar',
      before: describe(row.old_values, labels),
      after: describe(row.new_values, labels),
      fiscal_entity: meta.fiscal_entity ?? '—',
      fiscal_scope_label: SCOPE_LABELS[meta.fiscal_scope] ?? '—',
    };
  }
}

function personName(user: { first_name?: string; last_name?: string } | null | undefined): string {
  const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
  return name || 'Usuario';
}

/** UTC instant of 00:00 of `day` in `tz` (store business day). */
function zonedDayStart(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return zonedWallClockToUtc(y, m, d, 0, 0, 0, 0, tz);
}

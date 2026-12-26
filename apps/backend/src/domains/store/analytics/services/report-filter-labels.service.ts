import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { AppliedReportFilter } from '@common/reports/report-export';
import { toCellDateTime } from '@common/reports/report-builder';
import { REVERSAL_REASON_LABELS } from '../utils/reversal-reason.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/** Query params that a report can declare as applied filters. */
export type ReportFilterKey =
  | 'cash_register_id'
  | 'cash_session_id'
  | 'seller_user_id'
  | 'collected_by_user_id'
  | 'person_user_id'
  | 'reason_category'
  | 'exclude'
  | 'delivery_state'
  | 'unexplained'
  | 'customer_id'
  | 'category_id'
  | 'brand_id'
  | 'supplier_id'
  | 'without_supplier'
  | 'location_id'
  | 'plant_id'
  | 'product_id'
  | 'payment_method_id'
  | 'payment_method'
  | 'channel'
  | 'status'
  | 'state'
  | 'subtype'
  | 'movement_type'
  | 'invoice_type'
  | 'dian_status'
  | 'route_type'
  | 'is_active'
  | 'search'
  | 'days_threshold'
  | 'granularity'
  | 'group_by'
  | 'as_of'
  | 'include_zero'
  | 'fiscal_period_id'
  | 'account_id'
  | 'account_code'
  | 'third_party'
  | 'cost_center'
  | 'dimension'
  | 'ids';

const LABELS: Record<ReportFilterKey, string> = {
  cash_register_id: 'Caja',
  cash_session_id: 'Sesión de caja',
  seller_user_id: 'Vendedor',
  collected_by_user_id: 'Cobrado por',
  person_user_id: 'Quién lo hizo',
  reason_category: 'Motivo',
  exclude: 'Sin contar',
  delivery_state: 'Estado de entrega',
  unexplained: 'Entregados sin explicación',
  customer_id: 'Cliente',
  category_id: 'Categoría',
  brand_id: 'Marca',
  supplier_id: 'Proveedor',
  without_supplier: 'Sin proveedor',
  location_id: 'Bodega',
  plant_id: 'Planta',
  product_id: 'Producto',
  payment_method_id: 'Método de pago',
  payment_method: 'Método de pago',
  channel: 'Canal',
  status: 'Estado',
  state: 'Estado',
  subtype: 'Subtipo',
  movement_type: 'Tipo de movimiento',
  invoice_type: 'Tipo de documento',
  dian_status: 'Estado DIAN',
  route_type: 'Tipo de ruta',
  is_active: 'Activo',
  search: 'Búsqueda',
  days_threshold: 'Días',
  granularity: 'Agrupación',
  group_by: 'Agrupado por',
  as_of: 'Fecha de corte',
  include_zero: 'Incluye proveedores sin compras',
  fiscal_period_id: 'Período fiscal',
  account_id: 'Cuenta contable',
  account_code: 'Código de cuenta',
  third_party: 'Tercero',
  cost_center: 'Centro de costo',
  dimension: 'Dimensión',
  ids: 'Seleccionados',
};

/** Enum values as the person reads them; unknown values are shown as received. */
const VALUE_LABELS: Partial<Record<ReportFilterKey, Record<string, string>>> = {
  // QUI-1349: people of the history without a user behind.
  person_user_id: { '0': 'Sin registro', '-1': 'Automático' },
  reason_category: REVERSAL_REASON_LABELS,
  exclude: {
    test: 'Pruebas',
    bulk: 'Masivas o de soporte',
    automatic: 'Automáticas del sistema',
  },
  delivery_state: {
    not_prepared: 'No se preparó',
    prepared: 'Se preparó',
    delivered: 'Se entregó',
  },
  channel: {
    pos: 'POS',
    ecommerce: 'Tienda online',
    agent: 'Agente IA',
    whatsapp: 'WhatsApp',
    marketplace: 'Marketplace',
  },
  granularity: {
    hour: 'Hora',
    day: 'Día',
    week: 'Semana',
    month: 'Mes',
    year: 'Año',
  },
  route_type: { all: 'Todas' },
  state: {
    pending: 'Pendiente',
    succeeded: 'Exitoso',
    failed: 'Fallido',
    authorized: 'Autorizado',
    captured: 'Capturado',
    refunded: 'Reembolsado',
    partially_refunded: 'Reembolso parcial',
    cancelled: 'Cancelado',
  },
  movement_type: {
    stock_in: 'Entrada',
    stock_out: 'Salida',
    sale: 'Venta',
    return: 'Devolución',
    transfer: 'Transferencia',
    adjustment: 'Ajuste',
    damage: 'Daño',
    expiration: 'Expiración',
  },
  invoice_type: {
    support_document: 'Documento soporte',
    support_adjustment_note: 'Nota de ajuste',
  },
  dimension: { supplier: 'Proveedor', brand: 'Marca' },
  status: {
    draft: 'Borrador',
    validated: 'Validado',
    sent: 'Enviado',
    accepted: 'Aceptado',
    rejected: 'Rechazado',
    cancelled: 'Cancelado',
    voided: 'Anulado',
  },
};

interface NamedRow {
  id: number;
  name: string;
}

interface PersonRow {
  id: number;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
}

/**
 * Turns the query params of a report into the «Filtros aplicados» rows, with
 * names instead of ids. An id that does not resolve is shown as `#id`; a
 * failing lookup never breaks a download.
 */
@Injectable()
export class ReportFilterLabelsService {
  constructor(private readonly prisma: StorePrismaService) {}

  async describe(
    query: object,
    keys: readonly ReportFilterKey[],
    tz: string,
  ): Promise<AppliedReportFilter[]> {
    const source = query as Record<string, unknown>;
    const filters: AppliedReportFilter[] = [];
    for (const key of keys) {
      const values = this.toList(source[key]);
      if (!values.length) continue;
      // `ids` only means something next to its dimension.
      const lookup =
        key === 'ids'
          ? source['dimension'] === 'brand'
            ? 'brand_id'
            : 'supplier_id'
          : key;
      const names = await this.resolve(lookup, values, tz);
      filters.push({ label: LABELS[key], value: names.join(', ') });
    }
    return filters;
  }

  private toList(value: unknown): string[] {
    if (value === undefined || value === null || value === '') return [];
    if (value === false) return [];
    const list = Array.isArray(value) ? value : [value];
    return list.map((v) => String(v)).filter((v) => v !== '');
  }

  private async resolve(
    key: ReportFilterKey,
    values: string[],
    tz: string,
  ): Promise<string[]> {
    if (
      key === 'without_supplier' ||
      key === 'include_zero' ||
      key === 'is_active' ||
      key === 'unexplained'
    ) {
      return values.map((v) => (v === 'false' ? 'No' : 'Sí'));
    }
    const ids = values.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!key.endsWith('_id') || !ids.length) {
      return values.map((v) => VALUE_LABELS[key]?.[v] ?? v);
    }
    let names = new Map<number, string>();
    try {
      names = await this.lookup(key, ids, tz);
    } catch {
      // The filters sheet is informative: the ids are still readable.
    }
    return values.map(
      (v) => names.get(Number(v)) ?? VALUE_LABELS[key]?.[v] ?? `#${v}`,
    );
  }

  private async lookup(
    key: ReportFilterKey,
    ids: number[],
    tz: string,
  ): Promise<Map<number, string>> {
    const where = { id: { in: ids } };
    const named = (rows: NamedRow[]) =>
      new Map(rows.map((r) => [r.id, r.name] as const));
    const select = { id: true, name: true } as const;

    switch (key) {
      case 'cash_register_id':
        return named(await this.prisma.cash_registers.findMany({ where, select }));
      case 'category_id':
        return named(await this.prisma.categories.findMany({ where, select }));
      case 'brand_id':
        return named(await this.prisma.brands.findMany({ where, select }));
      case 'supplier_id':
        return named(await this.prisma.suppliers.findMany({ where, select }));
      case 'location_id':
        return named(await this.prisma.inventory_locations.findMany({ where, select }));
      case 'plant_id':
        return named(await this.prisma.manufacturing_plants.findMany({ where, select }));
      case 'product_id':
        return named(await this.prisma.products.findMany({ where, select }));
      case 'fiscal_period_id':
        return named(await this.prisma.fiscal_periods.findMany({ where, select }));
      case 'account_id': {
        const rows = await this.prisma.chart_of_accounts.findMany({
          where,
          select: { id: true, code: true, name: true },
        });
        return new Map(rows.map((r) => [r.id, `${r.code} ${r.name}`] as const));
      }
      case 'payment_method_id': {
        const rows = await this.prisma.store_payment_methods.findMany({
          where,
          select: {
            id: true,
            display_name: true,
            system_payment_method: { select: { display_name: true } },
          },
        });
        return new Map(
          rows.map(
            (r) =>
              [r.id, r.display_name || r.system_payment_method.display_name] as const,
          ),
        );
      }
      case 'cash_session_id':
        return this.cashSessions(ids, tz);
      case 'seller_user_id':
      case 'collected_by_user_id':
      case 'person_user_id':
      case 'customer_id':
        return this.people(ids);
      default:
        return new Map();
    }
  }

  private async cashSessions(
    ids: number[],
    tz: string,
  ): Promise<Map<number, string>> {
    const sessions = await this.prisma.cash_register_sessions.findMany({
      where: { id: { in: ids } },
      select: { id: true, cash_register_id: true, opened_at: true },
    });
    const registers = await this.prisma.cash_registers.findMany({
      where: { id: { in: sessions.map((s) => s.cash_register_id) } },
      select: { id: true, name: true },
    });
    const registerNames = new Map(registers.map((r) => [r.id, r.name] as const));
    return new Map(
      sessions.map((s) => {
        const local = toCellDateTime(s.opened_at, tz).toISOString();
        const [y, m, d] = local.slice(0, 10).split('-');
        const register =
          registerNames.get(s.cash_register_id) ?? `Caja #${s.cash_register_id}`;
        return [
          s.id,
          `${register}, abierta ${d}/${m}/${y} ${local.slice(11, 16)} (#${s.id})`,
        ] as const;
      }),
    );
  }

  /** `users` is not store-scoped: it is bounded to the current organization. */
  private async people(ids: number[]): Promise<Map<number, string>> {
    const organization_id = RequestContextService.getContext()?.organization_id;
    if (!organization_id) return new Map();
    const rows: PersonRow[] = await this.prisma.users.findMany({
      where: { id: { in: ids }, organization_id },
      select: { id: true, first_name: true, last_name: true, username: true },
    });
    return new Map(
      rows.map(
        (u) =>
          [
            u.id,
            `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() ||
              u.username ||
              `#${u.id}`,
          ] as const,
      ),
    );
  }
}

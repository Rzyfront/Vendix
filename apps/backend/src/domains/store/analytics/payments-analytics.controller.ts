import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../common/responses/response.service';
import {
  PaymentsAnalyticsService,
  type PaymentsReportRow,
} from './services/payments-analytics.service';
import { PaymentsAnalyticsQueryDto } from './dto/payments-analytics-query.dto';
import { emitReportExport } from '@common/reports/report-export';
import {
  ReportFilterLabelsService,
  type ReportFilterKey,
} from './services/report-filter-labels.service';
import { REFUND_NOTES, noteFilter, truncationNotice } from './utils/report-export.helpers';
import type { ReportColumn } from '@common/reports/report-column.types';
import { RequestContextService } from '@common/context/request-context.service';
import {
  resolveStoreTimezone,
  DEFAULT_STORE_TIMEZONE,
} from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

/** Cap of the payment exports, mirrored from the service. */
const PAYMENTS_EXPORT_CAP = 10_000;

const PAYMENT_FILTERS: ReportFilterKey[] = [
  'state',
  'payment_method_id',
  'seller_user_id',
  'collected_by_user_id',
  'search',
];

/** Etiquetas en español de `payments_state_enum` para el XLSX. */
const PAYMENT_STATE_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  succeeded: 'Exitoso',
  failed: 'Fallido',
  authorized: 'Autorizado',
  captured: 'Capturado',
  refunded: 'Reembolsado',
  partially_refunded: 'Reembolso parcial',
  cancelled: 'Cancelado',
};

/** Fila del «Detalle de ventas y cobros», igual en pantalla y en el archivo. */
function toSalesPaymentRow(row: PaymentsReportRow) {
  return {
    id: row.id,
    order_id: row.order.id,
    order_number: row.order.order_number,
    effective_date: row.effective_date,
    seller_name: row.seller?.name ?? '',
    collector_name: row.collected_by?.name ?? '',
    register_name: row.cash_register?.register_name ?? '',
    method_name: row.payment_method?.display_name ?? '',
    amount: row.amount,
  };
}

/**
 * Reporte y analítica de pagos. Las rutas estáticas (`summary`, `trends`,
 * `export`, `by-collector`, `detail`) se declaran ANTES del listado. Solo lectura: sin subscription gate.
 */
@Controller('store/analytics/payments')
@UseGuards(PermissionsGuard)
export class PaymentsAnalyticsController {
  constructor(
    private readonly payments_analytics_service: PaymentsAnalyticsService,
    private readonly response_service: ResponseService,
    private readonly prisma: StorePrismaService,
    private readonly report_filter_labels_service: ReportFilterLabelsService,
  ) {}

  private async context(
    title: string,
    tz: string,
    query: PaymentsAnalyticsQueryDto,
    rowCount: number,
    note?: string,
  ) {
    const filters = await this.report_filter_labels_service.describe(
      query,
      PAYMENT_FILTERS,
      tz,
    );
    if (rowCount >= PAYMENTS_EXPORT_CAP) {
      filters.push(truncationNotice(rowCount));
    }
    if (note) filters.push(noteFilter(note));
    return { title, tz, range: query, filters };
  }

  private async resolveReportTz(): Promise<string> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return DEFAULT_STORE_TIMEZONE;
    return resolveStoreTimezone(this.prisma, storeId);
  }

  @Get('summary')
  @Permissions('store:analytics:read')
  async getSummary(@Query() query: PaymentsAnalyticsQueryDto) {
    const result = await this.payments_analytics_service.getSummary(query);
    return this.response_service.success(result);
  }

  @Get('trends')
  @Permissions('store:analytics:read')
  async getTrends(@Query() query: PaymentsAnalyticsQueryDto) {
    const result = await this.payments_analytics_service.getTrends(query);
    return this.response_service.success(result);
  }

  @Get('export')
  @Permissions('store:analytics:read')
  async exportPayments(
    @Query() query: PaymentsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.payments_analytics_service.getPaymentsForExport(query);
    // Lo que muestran las vistas de resumen y por método, con los mismos filtros.
    const summary = await this.payments_analytics_service.getSummary(query);

    const columns: ReportColumn[] = [
      { key: 'effective_date', header: 'Fecha pago', type: 'date', tz },
      { key: 'order_number', header: '# Orden', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'customer_document', header: 'Documento', type: 'text' },
      { key: 'seller_name', header: 'Vendedor', type: 'text' },
      { key: 'collector_name', header: 'Cobrado por', type: 'text' },
      { key: 'method_name', header: 'Método', type: 'text' },
      { key: 'state_label', header: 'Estado', type: 'text' },
      { key: 'amount', header: 'Monto', type: 'currency' },
      { key: 'refunded_amount', header: 'Reembolsado', type: 'currency' },
      { key: 'net_amount', header: 'Neto', type: 'currency' },
      { key: 'gateway_reference', header: 'Referencia', type: 'text' },
      { key: 'transaction_id', header: 'Transacción', type: 'text' },
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'bank_account_name', header: 'Cuenta bancaria', type: 'text' },
      { key: 'receipt_label', header: 'Comprobante', type: 'text' },
    ];

    const flat = rows.map((r) => ({
      effective_date: new Date(r.effective_date),
      order_number: r.order.order_number,
      customer_name: r.customer?.name ?? '',
      customer_document: r.customer?.document ?? '',
      seller_name: r.seller?.name ?? '',
      collector_name: r.collected_by?.name ?? '',
      method_name: r.payment_method?.display_name ?? '',
      state_label: PAYMENT_STATE_LABELS[r.state] ?? r.state,
      amount: r.amount,
      refunded_amount: r.refunded_amount,
      net_amount: r.net_amount,
      gateway_reference: r.gateway_reference ?? '',
      transaction_id: r.transaction_id ?? '',
      register_name: r.cash_register?.register_name ?? '',
      bank_account_name: r.bank_account?.name ?? '',
      receipt_label: r.has_receipt ? 'Sí' : 'No',
    }));

    await emitReportExport(
      res,
      'pagos',
      [
        {
          name: 'Pagos',
          columns,
          rows: flat as unknown as Record<string, unknown>[],
          tz,
        },
        {
          name: 'Por método',
          columns: [
            { key: 'display_name', header: 'Método', type: 'text' },
            { key: 'count', header: 'Cobros', type: 'number' },
            { key: 'collected_amount', header: 'Recaudado', type: 'currency' },
          ],
          rows: summary.by_method.map((m) => ({ ...m })),
          totals: {
            display_name: 'Total',
            count: summary.collected_count,
            collected_amount: summary.total_collected,
          },
          tz,
          informative: true,
        },
        {
          name: 'Por estado',
          columns: [
            { key: 'state_label', header: 'Estado', type: 'text' },
            { key: 'count', header: 'Pagos', type: 'number' },
            { key: 'amount', header: 'Monto', type: 'currency' },
          ],
          rows: summary.by_state.map((st) => ({
            ...st,
            state_label: PAYMENT_STATE_LABELS[st.state] ?? st.state,
          })),
          tz,
          informative: true,
        },
      ],
      await this.context('Pagos', tz, query, rows.length, REFUND_NOTES.payments),
    );
  }

  @Get('by-collector')
  @Permissions('store:analytics:read')
  async getPaymentsByCollector(@Query() query: PaymentsAnalyticsQueryDto) {
    return this.response_service.success(
      await this.payments_analytics_service.getPaymentsByCollector(query),
    );
  }

  @Get('by-collector/export')
  @Permissions('store:analytics:read')
  async exportPaymentsByCollector(
    @Query() query: PaymentsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.payments_analytics_service.getPaymentsByCollector(query);
    const count: ReportColumn = {
      key: 'payments_count',
      header: 'Pagos',
      type: 'number',
    };
    const total: ReportColumn = {
      key: 'total_collected',
      header: 'Total cobrado',
      type: 'currency',
    };
    const who: ReportColumn = {
      key: 'collector_name',
      header: 'Cobrado por',
      type: 'text',
    };
    const byMethod = rows.flatMap((row) =>
      row.by_method.map((method) => ({
        collector_name: row.collector_name,
        method_name: method.display_name,
        payments_count: method.count,
        total_collected: method.collected_amount,
      })),
    );
    await emitReportExport(
      res,
      'cobros_por_usuario',
      [
        {
          name: 'Cobros por usuario',
          columns: [who, count, total],
          rows: rows as unknown as Record<string, unknown>[],
          tz,
        },
        {
          name: 'Por método de pago',
          columns: [
            who,
            { key: 'method_name', header: 'Método de pago', type: 'text' },
            count,
            total,
          ],
          rows: byMethod,
          tz,
        },
      ],
      await this.context('Cobros por usuario', tz, query, 0),
    );
  }

  @Get('detail')
  @Permissions('store:analytics:read')
  async getCollectedPayments(@Query() query: PaymentsAnalyticsQueryDto) {
    const { data, total, page, limit } =
      await this.payments_analytics_service.getCollectedPayments(query);
    return this.response_service.paginated(
      data.map(toSalesPaymentRow),
      total,
      page,
      limit,
    );
  }

  @Get('detail/export')
  @Permissions('store:analytics:read')
  async exportCollectedPayments(
    @Query() query: PaymentsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.payments_analytics_service.getCollectedPaymentsForExport(
        query,
      );
    await emitReportExport(
      res,
      'ventas_y_cobros',
      [
        {
          name: 'Ventas y cobros',
          columns: [
            { key: 'order_number', header: '# Orden', type: 'text' },
            { key: 'effective_date', header: 'Fecha', type: 'date', tz },
            { key: 'seller_name', header: 'Vendedor', type: 'text' },
            { key: 'collector_name', header: 'Cobrado por', type: 'text' },
            { key: 'register_name', header: 'Caja', type: 'text' },
            { key: 'method_name', header: 'Método de pago', type: 'text' },
            { key: 'amount', header: 'Monto', type: 'currency' },
          ],
          rows: rows.map((row) => ({
            ...toSalesPaymentRow(row),
            effective_date: new Date(row.effective_date),
          })),
          tz,
        },
      ],
      await this.context('Detalle de ventas y cobros', tz, query, rows.length),
    );
  }

  @Get()
  @Permissions('store:analytics:read')
  async getPayments(@Query() query: PaymentsAnalyticsQueryDto) {
    const { data, total, page, limit } =
      await this.payments_analytics_service.getPayments(query);
    return this.response_service.paginated(data, total, page, limit);
  }
}

import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { emitReportExport } from '@common/reports/report-export';
import type { ReportColumn, ReportSheet } from '@common/reports/report-column.types';
import { ResponseService } from '../../../common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import {
  SaleReversalsListQueryDto,
  SaleReversalsQueryDto,
} from './dto/sale-reversals-query.dto';
import { ReportFilterLabelsService } from './services/report-filter-labels.service';
import {
  REVERSALS_ROW_CAP,
  SaleReversalsAnalyticsService,
  type ReversalDetail,
} from './services/sale-reversals/sale-reversals-analytics.service';
import {
  EXPLAINED_OUTCOME_LABELS,
  KITCHEN_STAGE_LABELS,
  STAGE_STATE_LABELS,
} from './services/sale-reversals/sale-reversals.types';
import { outcomeLabel } from './services/sale-reversals/reversal-outcome.util';
import { sumTotals, truncationNotice } from './utils/report-export.helpers';

const SALE_COLUMNS: ReportColumn[] = [
  { key: 'order_number', header: 'Orden', type: 'text' },
  { key: 'sold_at', header: 'Fecha de la venta', type: 'datetime' },
  { key: 'customer_name', header: 'Cliente', type: 'text' },
  { key: 'table_name', header: 'Mesa', type: 'text' },
  { key: 'seller_name', header: 'Mesero o cajero', type: 'text' },
  { key: 'collector_name', header: 'Cobró', type: 'text' },
];

const REASON_COLUMNS: ReportColumn[] = [
  { key: 'reason_label', header: 'Motivo', type: 'text' },
  { key: 'reason', header: 'Lo que se escribió', type: 'text' },
];

/** QUI-1378 — what was delivered and what was done with it. */
const OUTCOME_COLUMNS: ReportColumn[] = [
  { key: 'tax', header: 'Impuesto', type: 'currency' },
  { key: 'state_label', header: 'Estado', type: 'text' },
  { key: 'food_label', header: 'Qué se hizo', type: 'text' },
];

const EXPLANATION_COLUMNS: ReportColumn[] = [
  { key: 'explanation_label', header: 'Aclaración', type: 'text' },
  { key: 'explanation_note', header: 'Detalle de la aclaración', type: 'text' },
  { key: 'explanation_by', header: 'Aclaró', type: 'text' },
  { key: 'explanation_at', header: 'Fecha de la aclaración', type: 'datetime' },
];

const distinct = (labels: Array<string | null>): string | null =>
  [...new Set(labels.filter((l) => l !== null))].join(', ') || null;

const withLabels = (row: ReversalDetail) => ({
  ...row,
  payment_methods: row.payment_methods.join(', '),
  stage_label: row.stage ? KITCHEN_STAGE_LABELS[row.stage] : null,
  food_label: outcomeLabel(row),
  state_label:
    row.kind === 'refund'
      ? distinct(row.items.map((i) => (i.stage ? STAGE_STATE_LABELS[i.stage] : null)))
      : row.stage && STAGE_STATE_LABELS[row.stage],
  explanation_label: row.explanation && EXPLAINED_OUTCOME_LABELS[row.explanation.outcome],
  explanation_note: row.explanation?.note ?? null,
  explanation_by: row.explanation?.by ?? null,
  explanation_at: row.explanation?.at ?? null,
  hours_since_payment:
    row.minutes_since_payment === null
      ? null
      : Math.round((row.minutes_since_payment / 60) * 100) / 100,
});

/**
 * QUI-1349 — «Devoluciones y cancelaciones»: one report that starts from the
 * sales. Read only, same permission as the other financial reports; Vex reads
 * these endpoints with the person's own token.
 */
@Controller('store/analytics/financial/reversals')
@UseGuards(PermissionsGuard)
export class SaleReversalsController {
  constructor(
    private readonly sale_reversals_service: SaleReversalsAnalyticsService,
    private readonly response_service: ResponseService,
    private readonly report_filter_labels_service: ReportFilterLabelsService,
  ) {}

  @Get('summary')
  @Permissions('store:analytics:read')
  async getSummary(@Query() query: SaleReversalsQueryDto) {
    return this.response_service.success(
      await this.sale_reversals_service.getSummary(query),
    );
  }

  @Get('list')
  @Permissions('store:analytics:read')
  async getList(@Query() query: SaleReversalsListQueryDto) {
    const result = await this.sale_reversals_service.getList(query);
    return this.response_service.paginated<object>(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('export')
  @Permissions('store:analytics:read')
  async export(
    @Query() query: SaleReversalsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const report = await this.sale_reversals_service.getExport(query);
    const { tz } = report;
    const filters = [
      { label: 'Tienda', value: report.store_name },
      ...(await this.report_filter_labels_service.describe(
        query,
        [
          'cash_session_id',
          'person_user_id',
          'reason_category',
          'delivery_state',
          'unexplained',
          'exclude',
        ],
        tz,
      )),
    ];
    if (report.truncated) filters.push(truncationNotice(REVERSALS_ROW_CAP));

    const sheet = (
      name: string,
      columns: ReportColumn[],
      rows: object[],
      totals: string[],
    ): ReportSheet => ({
      name,
      columns: report.is_restaurant ? columns : columns.filter((c) => c.key !== 'table_name'),
      rows: rows as Record<string, unknown>[],
      tz,
      totals: sumTotals(columns[0].key, rows, totals),
    });

    const sales = report.sales.map(({ movements, ...sale }) => ({
      ...sale,
      payment_methods: sale.payment_methods.join(', '),
      reasons: [...new Set(movements.map((m) => m.reason_label))].join(', '),
      people: [...new Set(movements.map((m) => m.person_name))].join(', '),
    }));

    const sheets = [
      sheet(
        'Por venta',
        [
          ...SALE_COLUMNS,
          { key: 'payment_methods', header: 'Medio de pago', type: 'text' },
          { key: 'order_total', header: 'Total de la orden', type: 'currency' },
          { key: 'cancelled_amount', header: 'Cancelado', type: 'currency' },
          { key: 'refunded_amount', header: 'Devuelto', type: 'currency' },
          { key: 'reasons', header: 'Motivos', type: 'text' },
          { key: 'people', header: 'Quién lo hizo', type: 'text' },
          { key: 'last_at', header: 'Último movimiento', type: 'datetime' },
        ],
        sales,
        ['cancelled_amount', 'refunded_amount'],
      ),
      sheet(
        'Cancelaciones',
        [
          ...SALE_COLUMNS,
          { key: 'product_name', header: 'Producto', type: 'text' },
          { key: 'quantity', header: 'Cantidad', type: 'number' },
          { key: 'amount', header: 'Valor', type: 'currency' },
          ...REASON_COLUMNS,
          { key: 'person_name', header: 'Canceló', type: 'text' },
          { key: 'at', header: 'Fecha de cancelación', type: 'datetime' },
          ...OUTCOME_COLUMNS,
          ...EXPLANATION_COLUMNS,
        ],
        report.cancellations.map(withLabels),
        ['amount', 'tax'],
      ),
      ...(report.is_restaurant
        ? [
            sheet(
              'Cocina',
              [
                { key: 'stage_label', header: 'Cuándo se canceló', type: 'text' },
                ...SALE_COLUMNS,
                { key: 'product_name', header: 'Producto', type: 'text' },
                { key: 'quantity', header: 'Cantidad', type: 'number' },
                { key: 'amount', header: 'Valor', type: 'currency' },
                { key: 'delivered_at', header: 'Hora de entrega', type: 'datetime' },
                { key: 'delivered_by', header: 'Entregó', type: 'text' },
                { key: 'at', header: 'Hora de cancelación', type: 'datetime' },
                { key: 'person_name', header: 'Canceló', type: 'text' },
                ...REASON_COLUMNS,
                { key: 'food_label', header: 'Qué pasó con la comida', type: 'text' },
                { key: 'cost', header: 'Costo', type: 'currency' },
              ],
              report.kitchen.map(withLabels),
              ['amount', 'cost'],
            ),
          ]
        : []),
      sheet(
        'Devoluciones',
        [
          ...SALE_COLUMNS,
          { key: 'product_name', header: 'Productos', type: 'text' },
          { key: 'amount', header: 'Devuelto', type: 'currency' },
          { key: 'refund_method', header: 'Medio de devolución', type: 'text' },
          ...REASON_COLUMNS,
          { key: 'person_name', header: 'Devolvió', type: 'text' },
          { key: 'at', header: 'Fecha de devolución', type: 'datetime' },
          { key: 'hours_since_payment', header: 'Horas desde el cobro', type: 'number' },
          ...OUTCOME_COLUMNS,
        ],
        report.refunds.map(withLabels),
        ['amount', 'tax'],
      ),
      {
        ...sheet(
          'Para revisar',
          [
            { key: 'title', header: 'Caso', type: 'text' },
            { key: 'explanation', header: 'Por qué aparece', type: 'text' },
            { key: 'person', header: 'Persona', type: 'text' },
            { key: 'at', header: 'Fecha', type: 'datetime' },
            { key: 'amount', header: 'Valor', type: 'currency' },
            { key: 'orders', header: 'Órdenes', type: 'text' },
          ],
          report.signals.map((s) => ({
            ...s,
            orders: s.orders.map((o) => o.order_number).join(', '),
          })),
          [],
        ),
        // A sale can show up in several cases: adding them up means nothing.
        totals: undefined,
        informative: true,
      },
    ];

    // A cash session ignores the period: the file does not name one.
    const session = query.cash_session_id;
    const base = 'devoluciones_y_cancelaciones';
    await emitReportExport(res, session ? `${base}_sesion_${session}` : base, sheets, {
      title: 'Devoluciones y cancelaciones',
      tz,
      range: session ? undefined : query,
      filters,
    });
  }
}

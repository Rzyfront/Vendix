import type { ReportColumn, ReportSheet } from '@common/reports/report-column.types';
import type { ReportExportContext } from '@common/reports/report-export';
import { CAMPAIGN_REPLY_DAYS } from '../../customers/crm/campaigns/campaign-recipients.sql';
import {
  ACTIVE_CARD_DAYS,
  CAME_BACK_DAYS,
  type LoyaltyResults,
  UNUSUAL_PURCHASES,
} from './loyalty-results.service';

/** La tarjeta acompaña esas ventas; no prueba que las haya causado. */
export const NOT_A_CAUSE =
  'Son ventas a clientes que tienen la tarjeta. No quiere decir que la tarjeta las haya causado.';

const text = (key: string, header: string, width?: number): ReportColumn => ({ key, header, type: 'text', ...(width ? { width } : {}) });
const count = (key: string, header: string): ReportColumn => ({ key, header, type: 'number' });
const money = (key: string, header: string): ReportColumn => ({ key, header, type: 'currency' });
const day = (value: string) => value.split('-').reverse().join('/');

const NO_BASE = 'Sin base para comparar';

/** Las mismas cifras de la pantalla, hoja por hoja. */
export function loyaltyResultsSheets(results: LoyaltyResults): ReportSheet[] {
  const { summary, timezone: tz } = results;
  const { came_back, stamps, growth } = summary;
  // Sin valor, la celda queda vacía y se dice por qué: un 0 se leería como un dato.
  const figures: Array<[label: string, value: number | null, note: string, missing?: string]> = [
    ['Tarjetas activas', summary.active_cards, `Con compras, premios o inscripción en los últimos ${ACTIVE_CARD_DAYS} días`],
    ['Premios entregados', summary.rewards, ''],
    ['Premios, cambio frente al periodo anterior (%)', growth.rewards, '', NO_BASE],
    ['Costo de los premios', summary.rewards_cost, 'El producto, a su costo real; el saldo y los descuentos, a su valor'],
    ['Premios sin costo registrado', summary.rewards_without_cost, 'No están sumados en el costo'],
    ['Valor descontado', summary.rewards_discount, 'Lo que se dejó de cobrar en las ventas; no se suma al costo'],
    [
      `Volvió en ${CAME_BACK_DAYS} días (%)`,
      came_back.percent,
      `${came_back.returned} de ${came_back.cards} tarjetas que compraron entre el ${day(came_back.from)} y el ${day(came_back.to)}`,
    ],
    ['Ventas a clientes con tarjeta', summary.sales, 'Pagadas y entregadas'],
    ['Vendido a clientes con tarjeta', summary.sales_amount, `Sin impuestos ni devoluciones. ${NOT_A_CAUSE}`],
    ['Vendido, cambio frente al periodo anterior (%)', growth.sales_amount, '', NO_BASE],
    ['Sellos entregados', stamps.total, `${stamps.purchase} por compras, ${stamps.welcome} de regalo, −${stamps.returned} por devoluciones`],
    ['Sellos agregados a mano', stamps.manual_added, ''],
    ['Sellos quitados a mano', stamps.manual_removed, ''],
    ['Premios de otra sede entregados aquí', summary.from_other_stores.rewards, 'Ya incluidos en los premios entregados'],
    ['Costo de esos premios', summary.from_other_stores.cost, ''],
    ['Premios de aquí entregados en otra sede', summary.given_elsewhere, 'No están en los premios entregados'],
  ];
  const active = results.series.points.some((point) => point.sales || point.stamps || point.rewards);
  return [
    {
      name: 'Resumen',
      informative: true,
      columns: [text('label', 'Indicador', 48), count('value', 'Valor'), text('note', 'Qué es', 90)],
      rows: figures.map(([label, value, note, missing = 'Sin datos']) => ({
        label,
        value,
        note: value == null ? [missing, note].filter(Boolean).join('. ') : note,
      })),
    },
    {
      name: results.series.granularity === 'month' ? 'Por mes' : 'Por día',
      columns: [
        text('period', results.series.granularity === 'month' ? 'Mes' : 'Día'),
        count('sales', 'Ventas con tarjeta'),
        money('sales_amount', 'Vendido'),
        count('stamps', 'Sellos'),
        count('rewards', 'Premios'),
      ],
      rows: active ? results.series.points.map((point) => ({ ...point, period: day(point.period) })) : [],
      totals: { period: 'Total', sales: summary.sales, sales_amount: summary.sales_amount, stamps: stamps.total, rewards: summary.rewards },
    },
    {
      name: 'Por cajero',
      columns: [
        text('name', 'Quién cobró o entregó', 32),
        count('sales', 'Ventas con tarjeta'),
        money('sales_amount', 'Vendido'),
        count('rewards', 'Premios'),
        money('rewards_cost', 'Costo de los premios'),
        money('discount', 'Valor descontado'),
        count('manual_stamps', 'Sellos corregidos a mano'),
      ],
      rows: results.cashiers.map((row) => ({ ...row })),
      totals: {
        name: 'Total',
        sales: summary.sales,
        sales_amount: summary.sales_amount,
        rewards: summary.rewards,
        rewards_cost: summary.rewards_cost,
        discount: summary.rewards_discount,
        manual_stamps: stamps.manual_added + stamps.manual_removed,
      },
    },
    {
      name: 'Premios',
      tz,
      columns: [
        { key: 'used_at', header: 'Fecha', type: 'datetime' },
        text('customer_name', 'Cliente', 32),
        text('reward', 'Premio', 40),
        text('order_number', 'Orden'),
        text('cashier', 'Entregó', 28),
        text('origin', 'Ganado en'),
        money('cost', 'Costo'),
        money('discount', 'Valor descontado'),
      ],
      rows: results.rewards.map((row) => ({ ...row, origin: row.from_other_store ? 'Otra sede' : 'Esta tienda' })),
      totals: { customer_name: 'Total', cost: summary.rewards_cost, discount: summary.rewards_discount },
    },
    {
      name: 'Actividad inusual',
      columns: [
        text('day', 'Día'),
        text('customer_name', 'Cliente', 32),
        text('phone', 'Celular'),
        count('purchases', 'Compras ese día'),
        count('stamps', 'Sellos'),
        money('amount', 'Valor de las compras'),
        text('collectors', 'Quién cobró', 40),
      ],
      rows: results.unusual.map((row) => ({ ...row, day: day(row.day) })),
    },
    {
      name: 'Campañas',
      tz,
      columns: [
        { key: 'sent_at', header: 'Enviada', type: 'datetime' },
        text('name', 'Campaña', 40),
        count('sent', 'Recibieron'),
        count('came_back', `Compraron en los ${CAMPAIGN_REPLY_DAYS} días siguientes`),
      ],
      rows: results.campaigns.map((row) => ({ ...row })),
    },
  ];
}

export const loyaltyResultsContext = (results: LoyaltyResults): ReportExportContext => ({
  title: 'Resultados de la tarjeta de fidelidad',
  tz: results.timezone,
  range: { date_from: results.range.from, date_to: results.range.to },
  dayOnly: true,
  filters: [
    { label: 'Actividad inusual', value: `${UNUSUAL_PURCHASES} compras o más con la misma tarjeta en un día` },
    { label: 'Ventas', value: 'El día es el de la orden; una devolución resta de esa venta' },
  ],
});

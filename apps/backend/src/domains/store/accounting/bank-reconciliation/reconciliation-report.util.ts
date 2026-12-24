import type { Prisma } from '@prisma/client';
import type { ReportWorkbookInput } from '../../../../common/reports/report-column.types';

/**
 * QUI-1330 — foto de una conciliación al cerrarla. Se guarda completa: el
 * informe no cambia aunque después cambien los registros o se reabra.
 */
export interface ClosingReport {
  account_name: string;
  bank_name: string;
  period_start: string;
  period_end: string;
  basis: 'ledger' | 'sales';
  opening_balance: number;
  statement_balance: number;
  /** Solo con contabilidad. */
  book_balance: number | null;
  /** Hay registros de la cuenta que la tienda no ve ni suma. */
  partial: boolean;
  difference: number;
  /** Cruzado con asientos de después del periodo: aún no está en los libros. */
  later_matched?: number;
  /** Parte de la diferencia que no sale de ningún pendiente. */
  unidentified: number;
  note: string | null;
  closed_by: string | null;
  /** Valores con signo: lo que entra al banco suma. */
  matched: Array<{
    date: string;
    description: string;
    amount: number;
    supports: string[];
    reason: string | null;
    probable: boolean;
  }>;
  pending_bank: Array<{ date: string; description: string; amount: number }>;
  pending_records: Array<{
    date: string;
    label: string;
    description: string;
    amount: number;
  }>;
  adjustments: Array<{
    date: string;
    concept: string;
    amount: number;
    movements: number;
    account: string;
    entry_number: string;
    approved_by: string;
    approved_at: string;
    /** Lo que se propuso; vacío si lo armó la persona. */
    suggested: string;
  }>;
}

export const readClosingReport = (value: Prisma.JsonValue): ClosingReport =>
  value as unknown as ClosingReport;

const sum = (rows: Array<{ amount: number }>): number =>
  rows.reduce((total, row) => total + Math.round(row.amount * 100), 0) / 100;

/** Hojas del informe: los totales son los mismos de la pantalla. */
export function closingWorkbook(
  report: ClosingReport,
  closing: {
    closed_at: Date;
    reopened_at: Date | null;
    reopen_reason: string | null;
  },
  timezone: string,
): ReportWorkbookInput {
  const ledger = report.basis === 'ledger';
  const figures: Array<[string, number]> = [
    ['Saldo inicial del extracto', report.opening_balance],
    ['Saldo final del extracto', report.statement_balance],
    ...(report.book_balance === null
      ? []
      : ([['Saldo en libros', report.book_balance]] as Array<
          [string, number]
        >)),
    ['Diferencia', report.difference],
    ['Pendientes del banco', sum(report.pending_bank)],
    ['Pendientes de Vendix', sum(report.pending_records)],
    ...(report.later_matched
      ? ([
          [
            'Cruzado con registros posteriores al periodo',
            report.later_matched,
          ],
        ] as Array<[string, number]>)
      : []),
    ['Diferencia sin identificar', report.unidentified],
  ];
  const texts: Array<[string, string]> = [
    ['Cuenta', `${report.account_name} · ${report.bank_name}`],
    [
      'Se comparó con',
      ledger
        ? report.partial
          ? 'Libros de la tienda (hay registros de otras tiendas que no se suman)'
          : 'Libros'
        : 'Ventas y gastos',
    ],
    ['Cerró', report.closed_by ?? ''],
    ['Nota', report.note ?? ''],
    ...(closing.reopened_at
      ? ([['Se reabrió por', closing.reopen_reason ?? '']] as Array<
          [string, string]
        >)
      : []),
  ];
  const dates: Array<[string, string | Date, 'date-only' | 'datetime']> = [
    ['Desde', report.period_start, 'date-only'],
    ['Hasta', report.period_end, 'date-only'],
    ['Fecha de cierre', closing.closed_at, 'datetime'],
    ...(closing.reopened_at
      ? ([['Fecha de reapertura', closing.reopened_at, 'datetime']] as Array<
          [string, Date, 'datetime']
        >)
      : []),
  ];
  return {
    sheets: [
      {
        name: 'Resumen',
        tz: timezone,
        columns: [
          { key: 'label', header: 'Concepto', type: 'text' },
          { key: 'text', header: 'Detalle', type: 'text' },
          { key: 'day', header: 'Fecha', type: 'date-only' },
          { key: 'moment', header: 'Fecha y hora', type: 'datetime' },
          { key: 'amount', header: 'Valor', type: 'currency' },
        ],
        rows: [
          ...texts.map(([label, text]) => ({ label, text })),
          ...dates.map(([label, value, type]) =>
            type === 'date-only'
              ? { label, day: value }
              : { label, moment: value },
          ),
          ...figures.map(([label, amount]) => ({ label, amount })),
        ],
      },
      {
        name: 'Cruzados',
        columns: [
          { key: 'date', header: 'Fecha', type: 'date-only' },
          { key: 'description', header: 'Movimiento del banco', type: 'text' },
          { key: 'amount', header: 'Valor', type: 'currency' },
          { key: 'supports', header: 'Registro de Vendix', type: 'text' },
          { key: 'reason', header: 'Motivo', type: 'text' },
          { key: 'probable', header: 'Certeza', type: 'text' },
        ],
        rows: report.matched.map((row) => ({
          ...row,
          supports: row.supports.join(', '),
          probable: row.probable ? 'Probable' : 'Confirmado',
        })),
        totals: { description: 'Total', amount: sum(report.matched) },
      },
      {
        name: 'Pendientes',
        columns: [
          { key: 'origin', header: 'De', type: 'text' },
          { key: 'date', header: 'Fecha', type: 'date-only' },
          { key: 'label', header: 'Registro', type: 'text' },
          { key: 'description', header: 'Descripción', type: 'text' },
          { key: 'bank', header: 'Valor en el banco', type: 'currency' },
          { key: 'vendix', header: 'Valor en Vendix', type: 'currency' },
        ],
        rows: [
          ...report.pending_bank.map((row) => ({
            ...row,
            origin: 'Banco',
            bank: row.amount,
          })),
          ...report.pending_records.map((row) => ({
            ...row,
            origin: 'Vendix',
            vendix: row.amount,
          })),
        ],
        totals: {
          description: 'Total',
          bank: sum(report.pending_bank),
          vendix: sum(report.pending_records),
        },
      },
      ...(ledger
        ? [
            {
              name: 'Ajustes',
              tz: timezone,
              columns: [
                { key: 'date', header: 'Fecha', type: 'date-only' as const },
                { key: 'concept', header: 'Concepto', type: 'text' as const },
                { key: 'amount', header: 'Valor', type: 'currency' as const },
                {
                  key: 'movements',
                  header: 'Movimientos',
                  type: 'number' as const,
                },
                { key: 'account', header: 'Cuenta', type: 'text' as const },
                {
                  key: 'entry_number',
                  header: 'Asiento',
                  type: 'text' as const,
                },
                {
                  key: 'suggested',
                  header: 'Propuesta de Vendix',
                  type: 'text' as const,
                },
                { key: 'approved_by', header: 'Aprobó', type: 'text' as const },
                {
                  key: 'approved_at',
                  header: 'Fecha de aprobación',
                  type: 'datetime' as const,
                },
              ],
              rows: report.adjustments,
              totals: { concept: 'Total', amount: sum(report.adjustments) },
            },
          ]
        : []),
    ],
  };
}

/**
 * Formatea una FRACCION (0.08) como porcentaje de pantalla ("8,0%").
 * La API de tasas devuelve fracciones (el XLSX `percent` las necesita asi);
 * el tipo 'percentage' de `formatCellValue` espera unidades 0-100, por eso las
 * columnas de fraccion usan este helper via `transform`.
 *
 * Vive fuera de report-viewer.component a proposito: report-registry lo usa y
 * VexiUiCommandService (cargado al arrancar todas las apps) importa
 * report-registry. Importarlo desde el componente metia el visor, el barrel de
 * shared/components y ECharts en el bundle inicial.
 */
/** Una venta por método dentro de una sesión de caja (QUI-543). */
interface PaymentMethodSummary {
  label?: string;
  method?: string;
  total?: number | string | null;
}

/**
 * QUI-543 — resumen compacto del desglose por método de una sesión de caja
 * («Efectivo $20.000 · Tarjeta $30.000»). Sin métodos → '—'.
 */
export function formatPaymentMethods(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '—';
  return (value as PaymentMethodSummary[])
    .map((m) => {
      const total = Number(m.total ?? 0);
      const amount = Number.isNaN(total)
        ? '0'
        : total.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
      return `${m.label ?? m.method ?? ''} $${amount}`;
    })
    .join(' · ');
}

/**
 * QUI-1284 — desglose por método de «Cobros por usuario»
 * («Efectivo $20.000 · Tarjeta $30.000»). Aquí el monto viene en `collected_amount`.
 */
export function formatCollectorMethods(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '—';
  return (value as Array<{ display_name?: string; collected_amount?: number | string | null }>)
    .map((m) => {
      const total = Number(m.collected_amount ?? 0);
      const amount = Number.isNaN(total)
        ? '0'
        : total.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
      return `${m.display_name ?? ''} $${amount}`;
    })
    .join(' · ');
}

export function formatPercentFromFraction(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const num = Number(value);
  if (isNaN(num)) return '—';
  return (
    (num * 100).toLocaleString('es-CO', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }) + '%'
  );
}

/** QUI-1086: aviso para existencias sin costo registrado (pantalla y XLSX). */
export const STOCK_WITHOUT_COST_LABEL = 'Sin costo registrado';

function formatMoney(num: number): string {
  return (
    '$' +
    num.toLocaleString('es-CO', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    })
  );
}

/**
 * QUI-1086: celda de dinero de un reporte de existencias (Info de Stock, Stock
 * Bajo). Igual que el Resumen de Inventario, un producto con unidades sin costo
 * registrado NO se valora al costo de catálogo: entra en 0 y la celda lo avisa.
 * Si solo una parte quedó sin costo, muestra el valor conocido y lo marca.
 */
export function formatStockMoneyCell(
  value: unknown,
  row?: { has_cost?: boolean | null } | null,
): string {
  const num = Number(value);
  const known = value === null || value === undefined || value === '' || isNaN(num)
    ? 0
    : num;
  if (row?.has_cost === false) {
    return known > 0
      ? `${formatMoney(known)} (costo parcial)`
      : STOCK_WITHOUT_COST_LABEL;
  }
  if (value === null || value === undefined || value === '' || isNaN(num)) {
    return '—';
  }
  return formatMoney(num);
}

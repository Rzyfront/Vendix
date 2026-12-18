/**
 * QUI-1286 · Regla "ingresos sobre el tope de UVT" del detector fiscal.
 *
 * Norma (Colombia):
 * - Art. 437 par. 3 del Estatuto Tributario: una persona natural deja de ser
 *   "no responsable de IVA" cuando sus ingresos brutos de la actividad, en el
 *   año anterior o en el año en curso, llegan a 3.500 UVT.
 * - Art. 1.6.1.4.3 num. 3 del DUR 1625 de 2016: solo esas personas naturales
 *   no responsables de IVA están exentas de facturar. Al pasar el tope, la
 *   factura electrónica se vuelve obligatoria.
 * - UVT por año: art. 868 ET; valor fijado cada año por resolución DIAN
 *   (2026: Resolución DIAN 000238 de 15-dic-2025, $52.374).
 *
 * Producto (Rafael, 17-dic-2026): el aviso se basa en el promedio de ingresos
 * proyectado al año. Además se respeta la norma: si el año anterior completo
 * o lo ya vendido este año superan el tope, también aplica.
 *
 * Conservador: sin UVT conocida para el año, o con menos de
 * {@link MIN_PROJECTION_DAYS} días observados, no se proyecta (el aviso de
 * "obligatorio" no se muestra a quien no se sabe que supera el tope).
 */

/** Tope del art. 437 par. 3 ET para personas naturales no responsables de IVA. */
export const IVA_NON_RESPONSIBLE_UVT_CAP = 3500;

/**
 * Valores oficiales de la UVT (COP) por año, usados cuando la organización no
 * registró el suyo en `uvt_values`.
 * - 2024: Resolución DIAN 000187 de 2023.
 * - 2025: Resolución DIAN 000193 de 2024.
 * - 2026: Resolución DIAN 000238 de 2025.
 * Al publicarse la resolución de un año nuevo, agréguelo aquí.
 */
export const OFFICIAL_UVT_COP: Readonly<Record<number, number>> = {
  2024: 47065,
  2025: 49799,
  2026: 52374,
};

/** Días mínimos de ventas observadas antes de proyectar el año. */
export const MIN_PROJECTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Colombia no tiene horario de verano: UTC-5 todo el año. */
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;

/** 1 de enero 00:00 en Bogotá, como instante UTC. */
export function bogotaYearStart(year: number): Date {
  return new Date(Date.UTC(year, 0, 1) + BOGOTA_OFFSET_MS);
}

/** Año calendario en Bogotá del instante dado. */
export function bogotaYear(at: Date): number {
  return new Date(at.getTime() - BOGOTA_OFFSET_MS).getUTCFullYear();
}

/** UVT registrada por la organización; si no hay, la oficial; si no, null. */
export function resolveUvtValue(
  year: number,
  configured: number | null | undefined,
): number | null {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return OFFICIAL_UVT_COP[year] ?? null;
}

/** Tope en pesos del año, o null si no se conoce la UVT. */
export function revenueCapCop(uvt: number | null): number | null {
  return uvt && uvt > 0 ? uvt * IVA_NON_RESPONSIBLE_UVT_CAP : null;
}

/**
 * Ingreso anual proyectado: promedio diario de lo observado en el año
 * (desde el 1 de enero o desde que el negocio empezó, lo que sea posterior)
 * por los días del año. Null con menos de {@link MIN_PROJECTION_DAYS} días.
 */
export function projectAnnualRevenue(params: {
  revenueToDate: number;
  observedFrom: Date;
  now: Date;
}): number | null {
  const year = bogotaYear(params.now);
  const start = bogotaYearStart(year);
  const next = bogotaYearStart(year + 1);
  const from = Math.max(start.getTime(), params.observedFrom.getTime());
  const observedDays = (params.now.getTime() - from) / DAY_MS;
  if (!Number.isFinite(observedDays) || observedDays < MIN_PROJECTION_DAYS) {
    return null;
  }
  const yearDays = (next.getTime() - start.getTime()) / DAY_MS;
  return (Math.max(params.revenueToDate, 0) / observedDays) * yearDays;
}

export interface RevenueOverUvtInput {
  now: Date;
  /** Ingresos operativos (sin IVA) del año en curso hasta `now`. */
  currentYearRevenue: number;
  /** Ingresos operativos (sin IVA) del año anterior completo. */
  previousYearRevenue: number;
  /** Desde cuándo hay datos del negocio (creación de la tienda u organización). */
  observedFrom: Date;
  /** UVT del año en curso (registrada u oficial), o null. */
  currentUvt: number | null;
  /** UVT del año anterior (registrada u oficial), o null. */
  previousUvt: number | null;
}

export interface RevenueOverUvtResult {
  over: boolean;
  projected: number | null;
  currentCap: number | null;
  previousCap: number | null;
}

/** ¿Los ingresos superan el tope de 3.500 UVT? (ver cabecera). */
export function evaluateRevenueOverUvt(input: RevenueOverUvtInput): RevenueOverUvtResult {
  const currentCap = revenueCapCop(input.currentUvt);
  const previousCap = revenueCapCop(input.previousUvt);
  const projected = projectAnnualRevenue({
    revenueToDate: input.currentYearRevenue,
    observedFrom: input.observedFrom,
    now: input.now,
  });

  const previousOver = previousCap !== null && input.previousYearRevenue >= previousCap;
  const actualOver = currentCap !== null && input.currentYearRevenue >= currentCap;
  const projectedOver = currentCap !== null && projected !== null && projected >= currentCap;

  return {
    over: previousOver || actualOver || projectedOver,
    projected,
    currentCap,
    previousCap,
  };
}

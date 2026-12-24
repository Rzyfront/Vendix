/** QUI-1208 — tabla oficial fiscal de la plataforma (súper admin, tiendas y organizaciones). */
export type OfficialFiscalKind =
  | 'withholding'
  | 'salary_table'
  | 'tax_rate'
  | 'product_category';

export type TaxTreatment = 'gravado' | 'exento' | 'excluido';

export interface OfficialWithholdingData {
  /** Fracción: 0.025 = 2,5 %. */
  rate: number;
  min_uvt_threshold: number;
  withholding_type: 'retefuente' | 'reteiva';
  applies_to: 'purchase' | 'service' | 'rent' | 'fees' | 'other';
  supplier_type_filter:
    | 'any'
    | 'gran_contribuyente'
    | 'regimen_simple'
    | 'persona_natural';
}

export interface OfficialSalaryBracket {
  from_uvt: number;
  to_uvt: number | null;
  marginal_rate: number;
  add_uvt: number;
}

export interface OfficialSalaryTableData {
  brackets: OfficialSalaryBracket[];
}

export interface OfficialTaxRateData {
  tax_type: 'iva' | 'inc' | 'ibua' | 'icui';
  treatment: TaxTreatment;
  /** Fracción; `null` = excluido, o un cobro que no es un porcentaje del precio. */
  rate: number | null;
  detail: string | null;
}

export interface OfficialProductCategoryData {
  tax_rate_code: string;
  examples: string[];
  condition: string | null;
}

export interface OfficialReferenceDocument {
  id: number;
  title: string;
  source: string;
  year: number;
  valid_from: string | null;
  valid_until: string | null;
  file_name: string;
  size_bytes: number;
}

export interface OfficialDocumentDownload {
  file_name: string;
  url: string;
}

export const APPLIES_TO_OPTIONS: Array<{
  value: OfficialWithholdingData['applies_to'];
  label: string;
}> = [
  { value: 'purchase', label: 'Compras' },
  { value: 'service', label: 'Servicios' },
  { value: 'rent', label: 'Arrendamientos' },
  { value: 'fees', label: 'Honorarios' },
  { value: 'other', label: 'Otros' },
];

export const SUPPLIER_TYPE_OPTIONS: Array<{
  value: OfficialWithholdingData['supplier_type_filter'];
  label: string;
}> = [
  { value: 'any', label: 'Cualquier proveedor' },
  { value: 'gran_contribuyente', label: 'Gran contribuyente' },
  { value: 'regimen_simple', label: 'Régimen simple' },
  { value: 'persona_natural', label: 'Persona natural' },
];

const NUMBER_FORMAT = new Intl.NumberFormat('es-CO', {
  maximumFractionDigits: 4,
});

/** 0.035 → «3,5 %». */
export function formatFraction(value: number): string {
  return `${NUMBER_FORMAT.format(Number((value * 100).toFixed(4)))} %`;
}

export function formatUvt(value: number): string {
  return `${NUMBER_FORMAT.format(value)} UVT`;
}

/** 3.5 → 0.035, sin la cola binaria de dividir entre 100. */
export function percentToFraction(value: number): number {
  return Number((value / 100).toFixed(6));
}

/** Tarifa tal como se le dice a una persona: «IVA 5 %», «Excluido de IVA». */
export function describeTaxRate(data: OfficialTaxRateData): string {
  if (data.treatment === 'excluido') return 'Excluido de IVA';
  if (data.treatment === 'exento') return 'Exento (IVA 0 %)';
  const name = { iva: 'IVA', inc: 'Consumo', ibua: 'IBUA', icui: 'ICUI' }[
    data.tax_type
  ];
  return data.rate === null ? name : `${name} ${formatFraction(data.rate)}`;
}

/** Fecha civil ('YYYY-MM-DD…') → «1/1/2027», sin pasar por zona horaria. */
export function formatCivilDate(value: string | null | undefined): string {
  if (!value) return '—';
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return `${day}/${month}/${year}`;
}

export function describeValidity(
  document: Pick<OfficialReferenceDocument, 'valid_from' | 'valid_until'>,
): string {
  const { valid_from, valid_until } = document;
  if (valid_from && valid_until) {
    return `${formatCivilDate(valid_from)} a ${formatCivilDate(valid_until)}`;
  }
  if (valid_from) return `Desde ${formatCivilDate(valid_from)}`;
  if (valid_until) return `Hasta ${formatCivilDate(valid_until)}`;
  return 'Sin fecha límite';
}

/** Formato del archivo («PDF») y su peso. */
export function describeFile(
  document: Pick<OfficialReferenceDocument, 'file_name' | 'size_bytes'>,
): string {
  const extension = document.file_name.split('.').pop()?.toUpperCase() ?? '';
  const mb = document.size_bytes / (1024 * 1024);
  const size =
    mb >= 1
      ? `${NUMBER_FORMAT.format(Number(mb.toFixed(1)))} MB`
      : `${Math.max(1, Math.round(document.size_bytes / 1024))} KB`;
  return `${extension} · ${size}`;
}

/** Hoy en Colombia (UTC-5 todo el año), sin depender del reloj del equipo. */
export function colombiaToday(now: Date = new Date()): string {
  return new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

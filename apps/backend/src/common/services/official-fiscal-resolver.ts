/**
 * QUI-1208 — tabla oficial fiscal de la plataforma, versionada por fecha.
 *
 * Única regla: en una fecha civil rige la versión ACTIVA más reciente cuya
 * `effective_from` no sea posterior. Un documento viejo se resuelve con SU
 * fecha, así que una versión nueva nunca lo alcanza.
 *
 * Son funciones y no un servicio (como `uvt-resolver`) para leer con el cliente
 * del llamador (`tx`, con alcance o global) sin tomar otra conexión del pool.
 */
export const OFFICIAL_FISCAL_KINDS = [
  'withholding',
  'salary_table',
  'tax_rate',
  'product_category',
] as const;
export type OfficialFiscalKind = (typeof OFFICIAL_FISCAL_KINDS)[number];

export const TAX_TREATMENTS = ['gravado', 'exento', 'excluido'] as const;
export type TaxTreatment = (typeof TAX_TREATMENTS)[number];

/** Código único de la tabla de retención sobre salarios. */
export const SALARY_TABLE_CODE = 'ART_383';

export interface OfficialWithholdingData {
  /** Fracción: 0.025 = 2,5 %. */
  rate: number;
  min_uvt_threshold: number;
  withholding_type: 'retefuente' | 'reteiva';
  applies_to: 'purchase' | 'service' | 'rent' | 'fees' | 'other';
  supplier_type_filter:
    | 'gran_contribuyente'
    | 'regimen_simple'
    | 'persona_natural'
    | 'any';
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
  /** Fracción. `null` = excluido, o tarifa que no es un porcentaje del precio. */
  rate: number | null;
  /** Explicación para la persona (p. ej. «se cobra por cada 100 ml»). */
  detail: string | null;
}

export interface OfficialProductCategoryData {
  /** Código de la versión `tax_rate` que se propone. */
  tax_rate_code: string;
  examples: string[];
  /** Condición legal que la persona debe revisar antes de aceptar. */
  condition: string | null;
}

export interface OfficialFiscalDataByKind {
  withholding: OfficialWithholdingData;
  salary_table: OfficialSalaryTableData;
  tax_rate: OfficialTaxRateData;
  product_category: OfficialProductCategoryData;
}

export interface OfficialFiscalVersion<
  K extends OfficialFiscalKind = OfficialFiscalKind,
> {
  id: number;
  kind: K;
  code: string;
  name: string;
  data: OfficialFiscalDataByKind[K];
  /** Fecha civil 'YYYY-MM-DD'. */
  effective_from: string;
  source_ref: string | null;
  source_url: string | null;
}

export interface OfficialFiscalDbClient {
  official_fiscal_versions: { findMany: (args: any) => any };
}

const APPLIES_TO = ['purchase', 'service', 'rent', 'fees', 'other'];
const SUPPLIER_TYPES = [
  'gran_contribuyente',
  'regimen_simple',
  'persona_natural',
  'any',
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isFraction = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

type Parsed<T> = { data: T; error?: undefined } | { data?: undefined; error: string };

function parseSalaryTable(raw: Record<string, unknown>): Parsed<OfficialSalaryTableData> {
  const rows = raw.brackets;
  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: 'La tabla necesita al menos un rango.' };
  }
  const brackets: OfficialSalaryBracket[] = [];
  for (const [index, row] of rows.entries()) {
    const n = index + 1;
    if (!isObject(row) || !isAmount(row.from_uvt) || !isAmount(row.add_uvt)) {
      return { error: `Rango ${n}: revisa el límite inferior y las UVT que se suman.` };
    }
    if (!isFraction(row.marginal_rate)) {
      return { error: `Rango ${n}: la tarifa debe estar entre 0 % y 100 %.` };
    }
    const is_last = index === rows.length - 1;
    const to_uvt = row.to_uvt ?? null;
    if (is_last ? to_uvt !== null : !isAmount(to_uvt) || to_uvt <= row.from_uvt) {
      return {
        error: is_last
          ? 'El último rango no lleva límite superior.'
          : `Rango ${n}: el límite superior debe ser mayor que el inferior.`,
      };
    }
    const expected_from = index === 0 ? 0 : brackets[index - 1].to_uvt;
    if (row.from_uvt !== expected_from) {
      return { error: `Rango ${n}: debe empezar en ${expected_from} UVT, donde termina el anterior.` };
    }
    brackets.push({
      from_uvt: row.from_uvt,
      to_uvt: to_uvt as number | null,
      marginal_rate: row.marginal_rate,
      add_uvt: row.add_uvt,
    });
  }
  return { data: { brackets } };
}

function parseTaxRate(raw: Record<string, unknown>): Parsed<OfficialTaxRateData> {
  const { tax_type, treatment } = raw;
  const rate = raw.rate ?? null;
  if (!['iva', 'inc', 'ibua', 'icui'].includes(tax_type as string)) {
    return { error: 'Elige el impuesto: IVA, consumo o saludable.' };
  }
  if (!TAX_TREATMENTS.includes(treatment as TaxTreatment)) {
    return { error: 'Elige si es gravado, exento o excluido.' };
  }
  if (treatment !== 'gravado' && tax_type !== 'iva') {
    return { error: 'Exento y excluido solo aplican al IVA.' };
  }
  if (treatment === 'exento' && rate !== 0) {
    return { error: 'Exento es IVA con tarifa 0 %.' };
  }
  if (treatment === 'excluido' && rate !== null) {
    return { error: 'Excluido no lleva tarifa: no causa IVA.' };
  }
  if (treatment === 'gravado') {
    // Bolsas y saludables se cobran en pesos por unidad: sin porcentaje, pero
    // con la explicación. El IVA siempre lleva porcentaje.
    if (rate === null) {
      if (tax_type === 'iva' || !text(raw.detail)) {
        return { error: 'Pon la tarifa en % o explica cómo se cobra.' };
      }
    } else if (!isFraction(rate) || rate === 0) {
      return { error: 'La tarifa debe ser mayor que 0 % y máximo 100 %.' };
    }
  }
  return {
    data: {
      tax_type: tax_type as OfficialTaxRateData['tax_type'],
      treatment: treatment as TaxTreatment,
      rate: rate as number | null,
      detail: text(raw.detail),
    },
  };
}

/** Valida y normaliza el contenido de una versión. Puro. */
export function parseOfficialFiscalData<K extends OfficialFiscalKind>(
  kind: K,
  raw: unknown,
): Parsed<OfficialFiscalDataByKind[K]> {
  if (!isObject(raw)) return { error: 'Faltan los valores de la versión.' };
  let result: Parsed<OfficialFiscalDataByKind[OfficialFiscalKind]>;
  switch (kind as OfficialFiscalKind) {
    case 'withholding': {
      const supplier_type_filter = raw.supplier_type_filter ?? 'any';
      const withholding_type = raw.withholding_type ?? 'retefuente';
      if (!isFraction(raw.rate)) {
        result = { error: 'La tarifa debe estar entre 0 % y 100 %.' };
      } else if (!isAmount(raw.min_uvt_threshold)) {
        result = { error: 'La base mínima en UVT debe ser 0 o más.' };
      } else if (!APPLIES_TO.includes(raw.applies_to as string)) {
        result = { error: 'Elige a qué operación aplica el concepto.' };
      } else if (!SUPPLIER_TYPES.includes(supplier_type_filter as string)) {
        result = { error: 'Elige a qué tipo de proveedor aplica.' };
      } else if (!['retefuente', 'reteiva'].includes(withholding_type as string)) {
        // El ICA es municipal: lo maneja cada organización.
        result = { error: 'La tabla oficial solo lleva retefuente y reteIVA.' };
      } else {
        result = {
          data: {
            rate: raw.rate,
            min_uvt_threshold: raw.min_uvt_threshold,
            applies_to: raw.applies_to as OfficialWithholdingData['applies_to'],
            supplier_type_filter:
              supplier_type_filter as OfficialWithholdingData['supplier_type_filter'],
            withholding_type:
              withholding_type as OfficialWithholdingData['withholding_type'],
          },
        };
      }
      break;
    }
    case 'salary_table':
      result = parseSalaryTable(raw);
      break;
    case 'tax_rate':
      result = parseTaxRate(raw);
      break;
    default: {
      const tax_rate_code = text(raw.tax_rate_code);
      result = tax_rate_code
        ? {
            data: {
              tax_rate_code,
              examples: Array.isArray(raw.examples)
                ? raw.examples.map(text).filter((e): e is string => e !== null)
                : [],
              condition: text(raw.condition),
            },
          }
        : { error: 'Elige el impuesto que se propone para la categoría.' };
    }
  }
  return result as Parsed<OfficialFiscalDataByKind[K]>;
}

/** Colombia no tiene horario de verano: UTC-5 todo el año. */
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;

/** Fecha civil de Colombia ('YYYY-MM-DD'). */
export function colombiaToday(now: Date = new Date()): string {
  return new Date(now.getTime() - BOGOTA_OFFSET_MS).toISOString().slice(0, 10);
}

/** Fecha civil real: '2027-02-30' no pasa. */
export function isCivilDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/**
 * Fecha civil para un llamador que solo conoce el año del documento: hoy si es
 * el año en curso, el último día si ya pasó y el primero si no ha llegado.
 */
export function civilDateForYear(year: number, now: Date = new Date()): string {
  const today = colombiaToday(now);
  const current = Number(today.slice(0, 4));
  if (year === current) return today;
  return year < current ? `${year}-12-31` : `${year}-01-01`;
}

/** Versiones vigentes en `on_date`, una por código. */
export async function resolveOfficialFiscalTable<K extends OfficialFiscalKind>(
  client: OfficialFiscalDbClient,
  params: { kind: K; on_date: string; codes?: string[] },
): Promise<Map<string, OfficialFiscalVersion<K>>> {
  const rows: Array<{
    id: number;
    code: string;
    name: string;
    data: unknown;
    effective_from: Date;
    source_ref: string | null;
    source_url: string | null;
  }> = await client.official_fiscal_versions.findMany({
    where: {
      kind: params.kind,
      status: 'active',
      effective_from: { lte: new Date(`${params.on_date}T00:00:00.000Z`) },
      ...(params.codes ? { code: { in: params.codes } } : {}),
    },
    orderBy: [{ code: 'asc' }, { effective_from: 'desc' }],
  });

  const table = new Map<string, OfficialFiscalVersion<K>>();
  for (const row of rows) {
    if (table.has(row.code)) continue;
    const { data } = parseOfficialFiscalData(params.kind, row.data);
    if (!data) continue;
    table.set(row.code, {
      id: row.id,
      kind: params.kind,
      code: row.code,
      name: row.name,
      data,
      effective_from: row.effective_from.toISOString().slice(0, 10),
      source_ref: row.source_ref,
      source_url: row.source_url,
    });
  }
  return table;
}

/** Vínculo opcional de un concepto propio con el oficial. */
export interface LinkableConcept {
  rate: unknown;
  min_uvt_threshold: unknown;
  official_code?: string | null;
  official_since?: Date | null;
}

/**
 * Valores que rigen cada concepto de la organización en `on_date`.
 *
 * Manda lo propio, salvo que la organización haya aceptado el valor oficial y
 * el documento sea de esa fecha en adelante. La fila propia nunca se reescribe:
 * un documento anterior a `official_since` sigue con su tarifa. Sin conceptos
 * vinculados no hace ninguna consulta.
 */
export async function applyOfficialWithholding<T extends LinkableConcept>(
  client: OfficialFiscalDbClient,
  concepts: T[],
  on_date: string,
): Promise<
  Array<{ concept: T; rate: number; min_uvt_threshold: number; official: OfficialFiscalVersion<'withholding'> | null }>
> {
  const follows = (concept: T): boolean =>
    !!concept.official_code &&
    !!concept.official_since &&
    concept.official_since.toISOString().slice(0, 10) <= on_date;

  const codes = [
    ...new Set(concepts.filter(follows).map((c) => c.official_code as string)),
  ];
  const table = codes.length
    ? await resolveOfficialFiscalTable(client, {
        kind: 'withholding',
        on_date,
        codes,
      })
    : null;

  return concepts.map((concept) => {
    const official =
      table && follows(concept)
        ? (table.get(concept.official_code as string) ?? null)
        : null;
    return {
      concept,
      rate: official ? official.data.rate : Number(concept.rate),
      min_uvt_threshold: official
        ? official.data.min_uvt_threshold
        : Number(concept.min_uvt_threshold),
      official,
    };
  });
}

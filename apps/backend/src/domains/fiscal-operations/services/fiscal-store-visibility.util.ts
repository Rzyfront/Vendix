import {
  ORGANIZATION_OWNED_LABEL,
  StoreVisibilityContext,
  StoreVisibilityModel,
  storeVisibilityWhere,
} from '@common/helpers/store-visibility.helper';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';

/**
 * F1 · T1.3 (F1-R4, F1-R5, F1-R9, F1-R10) — puente entre el contexto fiscal de
 * Operación fiscal y `storeVisibilityWhere`. Una petición de tienda trae
 * `request_store_id` (lo pone `resolveForStore`); las de organización, jobs y
 * listeners no lo traen y quedan sin filtro ni proyección (salida idéntica).
 */

export function toVisibilityContext(
  contexts: FiscalOperationsContext[],
): StoreVisibilityContext {
  const first = contexts[0];
  return {
    fiscal_scope: first?.fiscal_scope ?? null,
    store_id: first?.request_store_id ?? null,
  };
}

/** Fragmento `where` de la tabla A para el modelo; `{}` si no filtra. */
export function visibilityFragment(
  model: StoreVisibilityModel,
  contexts: FiscalOperationsContext[],
): Record<string, unknown> {
  if (contexts.length === 0) return {};
  return storeVisibilityWhere(model, toVisibilityContext(contexts));
}

/**
 * Agrega el fragmento con AND sin pisar un `OR`/`AND` previo. Con fragmento
 * vacío devuelve el mismo `where` (F1-R10).
 */
export function mergeVisibility<T extends Record<string, any>>(
  where: T,
  fragment: Record<string, unknown>,
): T {
  if (Object.keys(fragment).length === 0) return where;
  const existing = (where as Record<string, any>).AND;
  const and = Array.isArray(existing)
    ? [...existing, fragment]
    : existing
      ? [existing, fragment]
      : [fragment];
  return { ...where, AND: and };
}

/**
 * `true` cuando una tienda lee el proceso del NIT: petición de tienda con
 * `fiscal_scope` ORGANIZATION. Ahí lo de la entidad sale sin montos (R9).
 */
export function isStoreViewOfEntity(
  contexts: FiscalOperationsContext[],
): boolean {
  const first = contexts[0];
  return (
    contexts.length > 0 &&
    first.request_store_id != null &&
    first.fiscal_scope === 'ORGANIZATION'
  );
}

const OBLIGATION_AMOUNT_FIELDS = ['estimated_amount', 'final_amount'] as const;

const DECLARATION_AMOUNT_FIELDS = [
  'gross_base_amount',
  'taxable_base_amount',
  'exempt_amount',
  'excluded_amount',
  'generated_tax_amount',
  'deductible_tax_amount',
  'withholding_amount',
  'credit_amount',
  'advance_amount',
  'paid_amount',
  'balance_due',
  'balance_favor',
  'penalties_amount',
  'interest_amount',
  'total_payable',
  // Los snapshots traen los totales calculados.
  'source_snapshot',
  'validation_summary',
] as const;

function omit<T extends Record<string, any>>(
  row: T,
  fields: readonly string[],
): T {
  const copy: Record<string, any> = { ...row };
  for (const field of fields) delete copy[field];
  return copy as T;
}

function labelOwned<T extends Record<string, any>>(row: T): T {
  return {
    ...row,
    owner_scope: 'organization',
    owner_label: ORGANIZATION_OWNED_LABEL,
  };
}

const isEntityRow = (row: any): boolean => row != null && row.store_id == null;

/** Obligación de la entidad vista por una tienda: sin montos y rotulada. */
export function projectObligationForStore<T extends Record<string, any>>(
  row: T,
  contexts: FiscalOperationsContext[],
): T {
  if (!isStoreViewOfEntity(contexts) || !isEntityRow(row)) return row;
  const projected: Record<string, any> = omit(row, OBLIGATION_AMOUNT_FIELDS);
  if (projected.evidence) {
    projected.evidence = projectEvidenceForStore(projected.evidence, contexts);
  }
  if (Array.isArray(projected.declaration_drafts)) {
    projected.declaration_drafts = projected.declaration_drafts.map((d: any) =>
      projectDeclarationForStore(d, contexts),
    );
  }
  return labelOwned(projected) as T;
}

/**
 * Declaración de la entidad vista por una tienda: sin montos, sin líneas y
 * rotulada; la obligación anidada se proyecta igual.
 */
export function projectDeclarationForStore<T extends Record<string, any>>(
  row: T,
  contexts: FiscalOperationsContext[],
): T {
  if (!isStoreViewOfEntity(contexts) || !isEntityRow(row)) return row;
  const projected: Record<string, any> = omit(row, [
    ...DECLARATION_AMOUNT_FIELDS,
    'lines',
  ]);
  if (projected.obligation) {
    projected.obligation = projectObligationForStore(
      projected.obligation,
      contexts,
    );
  }
  if (projected.evidence) {
    projected.evidence = projectEvidenceForStore(projected.evidence, contexts);
  }
  return labelOwned(projected) as T;
}

/**
 * Cierre de la entidad vista por una tienda: estado, periodo y fechas; sin
 * `summary` ni el detalle numérico de las verificaciones.
 */
export function projectCloseSessionForStore<T extends Record<string, any>>(
  row: T,
  contexts: FiscalOperationsContext[],
): T {
  if (!isStoreViewOfEntity(contexts) || !isEntityRow(row)) return row;
  const projected: Record<string, any> = omit(row, ['summary']);
  if (Array.isArray(projected.checks)) {
    projected.checks = projected.checks.map((check: any) =>
      omit(check, ['metadata', 'result_summary']),
    );
  }
  return labelOwned(projected) as T;
}

/**
 * Claves de `metadata` que una tienda puede leer en un evento del NIT: tipo,
 * periodo, periodicidad, jurisdicción y estado (R9). Es lista de permitidas,
 * no de prohibidas: una clave nueva con montos (`total_payable`, `totals`,
 * `revenue`, `debit`…) queda fuera sin que nadie tenga que acordarse.
 */
export const STORE_VISIBLE_ENTITY_EVENT_METADATA_KEYS = [
  'declaration_type',
  'obligation_type',
  'type',
  'period_year',
  'period_month',
  'period_quarter',
  'periodicity',
  'jurisdiction_key',
  'status',
  'dian_status',
] as const;

/** Claves de `metadata` de una evidencia del NIT que la tienda puede leer. */
export const STORE_VISIBLE_ENTITY_EVIDENCE_METADATA_KEYS = [
  'source_type',
  'source_id',
] as const;

function pickMetadata(
  metadata: unknown,
  allowed: readonly string[],
): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const source = metadata as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in source) picked[key] = source[key];
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

/**
 * Evento de Operación fiscal del NIT visto por una tienda (P1-1 · R9): sale
 * rotulado y con `metadata` reducida a la lista permitida, sin montos.
 */
export function projectEventForStore<T extends Record<string, any>>(
  row: T,
  contexts: FiscalOperationsContext[],
): T {
  if (!isStoreViewOfEntity(contexts) || !isEntityRow(row)) return row;
  return labelOwned({
    ...row,
    metadata: pickMetadata(
      row.metadata,
      STORE_VISIBLE_ENTITY_EVENT_METADATA_KEYS,
    ),
  }) as T;
}

/**
 * Evidencia del NIT vista por una tienda: `metadata` la escribe quien adjunta
 * (texto libre, puede traer valores), así que solo sale su origen.
 */
export function projectEvidenceForStore<T extends Record<string, any>>(
  row: T,
  contexts: FiscalOperationsContext[],
): T {
  if (!isStoreViewOfEntity(contexts) || !isEntityRow(row)) return row;
  return labelOwned({
    ...row,
    metadata: pickMetadata(
      row.metadata,
      STORE_VISIBLE_ENTITY_EVIDENCE_METADATA_KEYS,
    ),
  }) as T;
}

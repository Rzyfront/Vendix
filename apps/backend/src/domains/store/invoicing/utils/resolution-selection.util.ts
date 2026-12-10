import {
  internalSeriesPrefixFor,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';
import type { EstablishmentFilter } from './establishment-resolution.util';

/**
 * LA regla única de selección de resolución de numeración.
 *
 * Toda la plataforma que necesite saber "¿qué resolución se usa para este
 * documento?" debe pasar por aquí; no reescribir el `where`:
 *  - `InvoiceNumberGenerator.generateNextNumber` (asigna el consecutivo),
 *  - `InvoicingService.peekResolutionForDraft` / `peekInternalSeries` (vista previa),
 *  - `SubscriptionFiscalService.allocateFiscalNumber` (facturas de plataforma),
 *  - los endpoints `GET .../resolutions/in-use` (`resolutions-in-use.util.ts`).
 *
 * Regla: la resolución ACTIVA, VIGENTE y NO ARCHIVADA más recientemente creada
 * de la entidad contable y el tipo. Puro: sin Nest ni acceso a datos propio.
 *
 * F8: con `establishment` requerido (modo ORGANIZATION, tipos con resolución
 * DIAN) solo cuentan las resoluciones asignadas a esa tienda. Sin respaldo a
 * una sin asignar. Ver `establishment-resolution.util.ts`.
 */

export const ACTIVE_RESOLUTION_ORDER_BY = { created_at: 'desc' } as const;

/**
 * Orden de la búsqueda de la serie interna "dormida": primero la que el usuario
 * dejó activa (aunque esté fuera de vigencia) y, entre iguales, la más reciente.
 */
export const DORMANT_SERIES_ORDER_BY = [
  { is_active: 'desc' },
  { created_at: 'desc' },
] as const;

export interface ActiveResolutionWhereParams {
  accounting_entity_id: number;
  document_type: FiscalDocumentType | string;
  now: Date;
  resolution_id?: number | null;
  /** F8 · Filtro por establecimiento; omitido = sin filtro (modo STORE, notas). */
  establishment?: EstablishmentFilter;
}

/**
 * Condición de asignación. Con tienda requerida y ausente, una condición que
 * no cumple ninguna fila: no hay resolución utilizable, jamás la compartida.
 */
export function establishmentCondition(filter?: EstablishmentFilter) {
  if (!filter?.required) return {};
  if (filter.store_id == null) {
    return { establishments: { some: { id: { lt: 0 } } } };
  }
  // Suya por `store_id` o por asignación: la misma propiedad que usa la
  // selección por tienda (`storeOwnershipCondition`).
  return storeOwnershipCondition(filter.store_id);
}

/** `where` de la resolución activa y vigente (opcionalmente una concreta). */
export function activeResolutionWhere(params: ActiveResolutionWhereParams) {
  const { accounting_entity_id, document_type, now, resolution_id } = params;
  return {
    ...establishmentCondition(params.establishment),
    accounting_entity_id,
    document_type: document_type as FiscalDocumentType,
    is_active: true,
    archived_at: null,
    valid_from: { lte: now },
    valid_to: { gte: now },
    ...(resolution_id ? { id: resolution_id } : {}),
  };
}

export interface DormantInternalSeriesWhereParams {
  accounting_entity_id: number;
  document_type: FiscalDocumentType | string;
}

/**
 * `where` de la búsqueda de la serie interna "dormida": SIN filtro de
 * `is_active` ni de vigencia, porque busca justo la que quedó inactiva/vencida.
 * Sí filtra `archived_at: null`: una serie ARCHIVADA no se reactiva nunca (su
 * prefijo sigue ocupado, así que tampoco se abre otra con el mismo).
 * Prefiere la serie que el usuario dejó activa (aunque esté vencida); solo si
 * no hay ninguna activa toma la inactiva más reciente.
 */
export function dormantInternalSeriesWhere(
  params: DormantInternalSeriesWhereParams,
) {
  return {
    accounting_entity_id: params.accounting_entity_id,
    document_type: params.document_type as FiscalDocumentType,
    archived_at: null,
  };
}

/** `client` = `tx` o prisma `withoutScope()`. */
export function findActiveResolution(
  client: any,
  params: ActiveResolutionWhereParams,
): Promise<any | null> {
  return client.invoice_resolutions.findFirst({
    where: activeResolutionWhere(params),
    orderBy: ACTIVE_RESOLUTION_ORDER_BY,
  });
}

export function findDormantInternalSeries(
  client: any,
  params: DormantInternalSeriesWhereParams,
): Promise<any | null> {
  return client.invoice_resolutions.findFirst({
    where: dormantInternalSeriesWhere(params),
    orderBy: [...DORMANT_SERIES_ORDER_BY],
  });
}

/**
 * Tipos de documento con UNA sola serie activa por entidad: los que tienen
 * serie interna (notas). `sales_invoice` y el resto pueden tener varias.
 */
export function isSingleActiveDocumentType(
  document_type: FiscalDocumentType | string,
): boolean {
  return internalSeriesPrefixFor(document_type as FiscalDocumentType) !== null;
}

/**
 * Desactiva las demás series activas de la nota (misma entidad y tipo) dentro
 * de la transacción `tx`. Devuelve los ids desactivados. No hace nada para
 * tipos que no son de nota.
 */
export async function deactivateOtherActiveSeries(
  tx: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    keep_id: number;
    /**
     * Tienda dueña de la serie que se activa. Con valor, solo se apagan las
     * series de ESA tienda (y las viejas sin tienda de la entidad cuando la
     * entidad es solo suya): activar la nota de una tienda nunca apaga la de
     * otra. Omitida = por entidad, como antes (plataforma).
     */
    store_id?: number | null;
    /** La entidad es exclusiva de `store_id` (modo STORE). */
    entity_owned_by_store?: boolean;
  },
): Promise<number[]> {
  if (!isSingleActiveDocumentType(params.document_type)) return [];
  const store_condition =
    params.store_id != null
      ? params.entity_owned_by_store
        ? { OR: [{ store_id: params.store_id }, { store_id: null }] }
        : { store_id: params.store_id }
      : {};
  const where = {
    accounting_entity_id: params.accounting_entity_id,
    document_type: params.document_type as FiscalDocumentType,
    is_active: true,
    id: { not: params.keep_id },
    ...store_condition,
  };
  const others: Array<{ id: number }> = await tx.invoice_resolutions.findMany({
    where,
    select: { id: true },
  });
  if (others.length === 0) return [];
  await tx.invoice_resolutions.updateMany({
    where,
    data: { is_active: false },
  });
  return others.map((o) => o.id);
}

/**
 * Llave del advisory lock de una serie. Con tienda: (entidad, tipo, tienda),
 * porque cada tienda numera con sus propias series y dos tiendas de la misma
 * entidad no tienen por qué serializarse. Sin tienda: (entidad, tipo), la llave
 * de siempre (plataforma y altas que todavía no saben su tienda).
 */
export const resolutionSeriesLockKey = (
  accounting_entity_id: number,
  document_type: FiscalDocumentType | string,
  store_id?: number | null,
): string =>
  store_id != null
    ? `invoice_resolution:${accounting_entity_id}:${document_type}:store:${store_id}`
    : `invoice_resolution:${accounting_entity_id}:${document_type}`;

/**
 * Toma el `pg_advisory_xact_lock` de la serie dentro de `tx`. ÚNICA definición
 * de la llave: la comparten el generador de consecutivos y los alta/edición de
 * resoluciones, para serializar la emisión contra las activaciones.
 */
export async function lockResolutionSeries(
  tx: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    /** Tienda dueña de la serie; omitida = llave por entidad. */
    store_id?: number | null;
  },
): Promise<void> {
  // pg_advisory_xact_lock returns void — must use $executeRaw, not $queryRaw.
  // Prisma's driver adapter (7.4.1) cannot map a `void` result column and
  // throws P2010 UnsupportedNativeDataType when this runs through $queryRaw.
  await tx.$executeRawUnsafe(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    resolutionSeriesLockKey(
      params.accounting_entity_id,
      params.document_type,
      params.store_id,
    ),
  );
}

// ---------------------------------------------------------------------------
// Numeración POR TIENDA (regla de Rafael, 2026-12-09)
//
// «Aunque sean por org, la debe usar por tienda.» Cada serie pertenece a UNA
// tienda —por `invoice_resolutions.store_id` o, en filas viejas, por su
// asignación en `invoice_resolution_establishments`— y solo esa tienda la usa,
// en los dos modos fiscales. Una serie sin tienda (`store_id NULL`, herencia de
// antes de esta regla) solo la usa una tienda cuando ninguna otra puede verla
// (la entidad es solo suya y ninguna otra tienda emitió con ella), y en ese caso
// el generador la sella a esa tienda. Si hay duda, no se adivina.
// ---------------------------------------------------------------------------

/** Tienda que numera y qué tan suya es la entidad contable. */
export interface StoreNumberingScope {
  store_id: number;
  /** La entidad es la consolidada de una organización (modo ORGANIZATION). */
  organization_entity: boolean;
  /**
   * Ninguna otra tienda puede ver la entidad: modo STORE con la entidad de esta
   * tienda, o modo ORGANIZATION con una sola tienda en la organización.
   */
  sole_store_of_entity: boolean;
}

/**
 * Resuelve la tienda que numera. Sin `store_id` explícito se toma la tienda de
 * la entidad (modo STORE); en una entidad de organización sin tienda devuelve
 * `null`: no hay a quién atribuirle la serie.
 */
export async function resolveStoreNumberingScope(
  client: any,
  params: { accounting_entity_id: number; store_id?: number | null },
): Promise<StoreNumberingScope | null> {
  const entity = await client.accounting_entities.findUnique({
    where: { id: params.accounting_entity_id },
    select: { fiscal_scope: true, store_id: true, organization_id: true },
  });
  const organization_entity =
    entity?.fiscal_scope === 'ORGANIZATION' && entity?.store_id == null;
  const store_id =
    params.store_id ?? (organization_entity ? null : (entity?.store_id ?? null));
  if (store_id == null) return null;

  let sole_store_of_entity = !organization_entity && entity?.store_id === store_id;
  if (organization_entity && entity?.organization_id != null) {
    const stores: number = await client.stores.count({
      where: { organization_id: entity.organization_id },
    });
    sole_store_of_entity = stores === 1;
  }
  return { store_id, organization_entity, sole_store_of_entity };
}

/** Series de la tienda: suya por `store_id` o asignada en la tabla puente. */
export function storeOwnershipCondition(store_id: number) {
  return {
    OR: [
      { store_id },
      { store_id: null, establishments: { some: { store_id } } },
    ],
  };
}

/** Series viejas sin tienda ni asignación. */
export const LEGACY_UNOWNED_CONDITION = {
  store_id: null,
  establishments: { none: {} },
} as const;

/**
 * ¿La tienda puede quedarse con esta serie sin tienda? Solo si nadie más puede
 * verla y ninguna otra tienda emitió con ella.
 */
export async function isLegacySeriesClaimableByStore(
  client: any,
  resolution_id: number,
  scope: StoreNumberingScope,
): Promise<boolean> {
  if (!scope.sole_store_of_entity) return false;
  const foreign = await client.invoices.findFirst({
    where: { resolution_id, store_id: { not: scope.store_id } },
    select: { id: true },
  });
  return !foreign;
}

/** Resultado de la selección por tienda. */
export interface StoreResolutionPick {
  /** Serie a usar (o `null`). */
  row: any | null;
  /** `true` si es una serie sin tienda que hay que sellar a `scope.store_id`. */
  seal: boolean;
  /** Serie sin tienda que la tienda NO puede reclamar (otras la ven). */
  ambiguous: any | null;
}

/**
 * LA selección por tienda de la resolución activa y vigente. Misma regla para
 * el generador, la vista previa y `in-use`.
 */
export async function findStoreActiveResolution(
  client: any,
  params: Omit<ActiveResolutionWhereParams, 'establishment'> & {
    scope: StoreNumberingScope;
  },
): Promise<StoreResolutionPick> {
  const base = activeResolutionWhere(params);
  const owned = await client.invoice_resolutions.findFirst({
    where: { ...base, ...storeOwnershipCondition(params.scope.store_id) },
    orderBy: ACTIVE_RESOLUTION_ORDER_BY,
  });
  if (owned) return { row: owned, seal: false, ambiguous: null };

  const legacy = await client.invoice_resolutions.findFirst({
    where: { ...base, ...LEGACY_UNOWNED_CONDITION },
    orderBy: ACTIVE_RESOLUTION_ORDER_BY,
  });
  if (!legacy) return { row: null, seal: false, ambiguous: null };
  if (await isLegacySeriesClaimableByStore(client, legacy.id, params.scope)) {
    return { row: legacy, seal: true, ambiguous: null };
  }
  return { row: null, seal: false, ambiguous: legacy };
}

/**
 * Serie interna dormida DE LA TIENDA (sin filtro de `is_active` ni vigencia).
 * Una serie de otra tienda jamás se reactiva; una sin tienda, solo si la tienda
 * puede reclamarla.
 */
export async function findStoreDormantInternalSeries(
  client: any,
  params: DormantInternalSeriesWhereParams & { scope: StoreNumberingScope },
): Promise<StoreResolutionPick> {
  const base = dormantInternalSeriesWhere(params);
  const owned = await client.invoice_resolutions.findFirst({
    where: { ...base, ...storeOwnershipCondition(params.scope.store_id) },
    orderBy: [...DORMANT_SERIES_ORDER_BY],
  });
  if (owned) return { row: owned, seal: false, ambiguous: null };

  const legacy = await client.invoice_resolutions.findFirst({
    where: { ...base, ...LEGACY_UNOWNED_CONDITION },
    orderBy: [...DORMANT_SERIES_ORDER_BY],
  });
  if (!legacy) return { row: null, seal: false, ambiguous: null };
  if (await isLegacySeriesClaimableByStore(client, legacy.id, params.scope)) {
    return { row: legacy, seal: true, ambiguous: null };
  }
  return { row: null, seal: false, ambiguous: legacy };
}

/**
 * Raíz de dos letras de los prefijos derivados por tienda, por tipo. Distintas
 * entre tipos para que un prefijo derivado nunca se repita en la entidad.
 */
const DERIVED_PREFIX_ROOT: Record<string, string> = {
  credit_note: 'NC',
  debit_note: 'ND',
  support_adjustment_note: 'NS',
  equivalent_adjustment_note: 'NE',
};

const BASE36_PAIRS = 36 * 36;

/**
 * Candidatos deterministas de prefijo de serie interna para una tienda en modo
 * ORGANIZATION, donde todas las tiendas comparten la entidad y la segunda no
 * puede repetir `NCVS`: raíz del tipo + 2 caracteres base36 a partir del id de
 * la tienda (tienda 138 → `NC3U`). Alfanumérico, máximo 4 caracteres. El
 * primero libre gana.
 */
export function derivedInternalSeriesPrefixes(
  document_type: FiscalDocumentType | string,
  store_id: number,
): string[] {
  const root =
    DERIVED_PREFIX_ROOT[document_type as string] ??
    (internalSeriesPrefixFor(document_type as FiscalDocumentType) ?? 'NX').slice(0, 2);
  const out: string[] = [];
  for (let k = 0; k < BASE36_PAIRS; k++) {
    const n = (store_id + k) % BASE36_PAIRS;
    out.push(root + n.toString(36).toUpperCase().padStart(2, '0'));
  }
  return out;
}

/**
 * Prefijo de la serie interna NUEVA de una tienda (sin escribir nada). Lo usan
 * el generador y la vista previa, para que anuncien lo mismo.
 *
 * - Libre en la entidad para el tipo → el de siempre.
 * - Ocupado y modo STORE → `prefix: null` (fila archivada: no se reabre).
 * - Ocupado y modo ORGANIZATION → el primer derivado libre en la entidad.
 */
export async function pickInternalSeriesPrefix(
  client: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    default_prefix: string;
    scope: StoreNumberingScope;
  },
): Promise<{ prefix: string | null; derived: boolean; occupying_id: number | null }> {
  const { accounting_entity_id, document_type, default_prefix, scope } = params;
  const occupying = await client.invoice_resolutions.findFirst({
    where: {
      accounting_entity_id,
      document_type: document_type as FiscalDocumentType,
      prefix: default_prefix,
    },
    select: { id: true },
  });
  if (!occupying) {
    return { prefix: default_prefix, derived: false, occupying_id: null };
  }
  if (!scope.organization_entity) {
    return { prefix: null, derived: false, occupying_id: occupying.id };
  }
  const taken: Array<{ prefix: string | null }> =
    await client.invoice_resolutions.findMany({
      where: { accounting_entity_id },
      select: { prefix: true },
    });
  const used = new Set(taken.map((row) => (row.prefix ?? '').toUpperCase()));
  const derived =
    derivedInternalSeriesPrefixes(document_type, scope.store_id).find(
      (candidate) => !used.has(candidate),
    ) ?? null;
  return { prefix: derived, derived: derived != null, occupying_id: occupying.id };
}

import {
  internalSeriesPrefixFor,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';
import type { EstablishmentFilter } from './establishment-resolution.util';
import {
  findNumberingRegisteredElsewhere,
  issuerPrefixesElsewhere,
  loadIssuerNits,
} from './cross-tenant-numbering-guard.util';
import {
  lockSameIssuerNumberingPrefixes,
  sameIssuerEntityIds,
} from './same-issuer-numbering.util';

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

/**
 * R3 · Orden determinista entre VARIAS resoluciones activas y vigentes del
 * mismo tipo: primero la que vence antes, luego la de menor rango, luego el id.
 * ÚNICA definición: la usan el generador, la vista previa, «en uso» y el
 * archivado, para que todos anuncien la misma resolución. Antes era
 * `created_at desc` (la más nueva), que dejaba sin consumir el rango viejo
 * hasta que vencía.
 */
export const ACTIVE_RESOLUTION_ORDER_BY = [
  { valid_to: 'asc' },
  { range_from: 'asc' },
  { id: 'asc' },
] as const;

/** El mismo orden que {@link ACTIVE_RESOLUTION_ORDER_BY}, en memoria. */
export function compareResolutionCandidates(
  a: { valid_to: Date | string; range_from: number; id: number },
  b: { valid_to: Date | string; range_from: number; id: number },
): number {
  const by_valid_to =
    new Date(a.valid_to).getTime() - new Date(b.valid_to).getTime();
  if (by_valid_to !== 0) return by_valid_to;
  if (a.range_from !== b.range_from) return a.range_from - b.range_from;
  return a.id - b.id;
}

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
    orderBy: [...ACTIVE_RESOLUTION_ORDER_BY],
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

/**
 * Espacio de nombres del candado POR RESOLUCIÓN. Usa la forma de dos enteros
 * `pg_advisory_xact_lock(int4, int4)`, que en Postgres vive en un espacio de
 * llaves distinto de la forma de un `bigint` (`hashtext(...)`) que usan las
 * llaves por tienda/entidad: no puede chocar con ellas. 0x56524553 = «VRES».
 */
export const RESOLUTION_ROW_LOCK_NAMESPACE = 0x56524553;

/**
 * Candado transaccional de UNA resolución (R2). Lo toma todo el que mueve su
 * cursor o la modifica: así una fila heredada que consumen varias tiendas
 * (cada una con SU candado de tienda) queda serializada por resolución.
 *
 * ORDEN ÚNICO de candados en todo el código: tienda → entidad → emisor
 * (NIT, prefijo, tipo) → resolución.
 */
export async function lockResolutionRow(
  tx: any,
  resolution_id: number,
): Promise<void> {
  await tx.$executeRawUnsafe(
    'SELECT pg_advisory_xact_lock($1::int4, $2::int4)',
    RESOLUTION_ROW_LOCK_NAMESPACE,
    resolution_id,
  );
}

/**
 * Tiendas que pueden estar numerando con la fila: la suya (`store_id`) o, para
 * una fila sin tienda, las asignadas, las que emitieron con ella y la dueña de
 * la entidad (modo STORE). Ordenadas de menor a mayor.
 */
export async function resolutionStoreIds(
  client: any,
  row: { id: number; accounting_entity_id: number; store_id?: number | null },
): Promise<number[]> {
  if (row.store_id != null) return [row.store_id];
  const ids = new Set<number>();
  const assigned: Array<{ store_id: number }> =
    (await client.invoice_resolution_establishments?.findMany?.({
      where: { invoice_resolution_id: row.id },
      select: { store_id: true },
    })) ?? [];
  for (const a of assigned) ids.add(a.store_id);
  const emitters: Array<{ store_id: number | null }> =
    (await client.invoices?.findMany?.({
      where: { resolution_id: row.id },
      distinct: ['store_id'],
      select: { store_id: true },
    })) ?? [];
  for (const e of emitters) if (e.store_id != null) ids.add(e.store_id);
  const entity = await client.accounting_entities?.findUnique?.({
    where: { id: row.accounting_entity_id },
    select: { store_id: true },
  });
  if (entity?.store_id != null) ids.add(entity.store_id);
  return [...ids].sort((a, b) => a - b);
}

/**
 * Candados para EDITAR o ARCHIVAR una resolución existente, en el orden único
 * tienda → entidad → emisor → resolución (el mismo del generador). Para una fila sin
 * tienda toma la llave de cada tienda que puede estar consumiéndola, así el
 * archivado/edición se serializa con la emisión que la está sellando o usando.
 *
 * `destination`: la serie a la que la edición mueve la fila (otra tienda, tipo
 * o entidad); sus llaves entran en el mismo orden.
 *
 * `issuer`: llaves del emisor (NIT, prefijo, tipo) que la operación va a tomar
 * después en sus guardas (018 y 017 con `lock_in_transaction`). Se toman AQUÍ,
 * antes del candado de la resolución, porque el generador toma el emisor antes
 * que la resolución: si la edición los tomara al revés, las dos transacciones
 * podrían esperarse mutuamente. Las guardas los vuelven a pedir sin costo (el
 * candado transaccional es reentrante).
 */
export async function lockResolutionForMaintenance(
  tx: any,
  row: {
    id: number;
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    store_id?: number | null;
  },
  opts: {
    destination?: {
      accounting_entity_id: number;
      document_type: FiscalDocumentType | string;
      store_id?: number | null;
    };
    issuer?: {
      accounting_entity_id: number;
      prefixes: Array<string | null | undefined>;
      document_type: FiscalDocumentType | string;
    };
  } = {},
): Promise<void> {
  type Series = {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    store_id?: number | null;
  };
  const store_series: Series[] = (await resolutionStoreIds(tx, row)).map(
    (store_id) => ({
      accounting_entity_id: row.accounting_entity_id,
      document_type: row.document_type,
      store_id,
    }),
  );
  const entity_series: Series[] = [
    { accounting_entity_id: row.accounting_entity_id, document_type: row.document_type },
  ];
  const dest = opts.destination;
  if (dest) {
    if (dest.store_id != null) store_series.push({ ...dest });
    entity_series.push({
      accounting_entity_id: dest.accounting_entity_id,
      document_type: dest.document_type,
    });
  }
  const uniqueSorted = (series: Series[]) => {
    const seen = new Map<string, Series>();
    for (const s of series) {
      seen.set(
        resolutionSeriesLockKey(s.accounting_entity_id, s.document_type, s.store_id),
        s,
      );
    }
    return [...seen.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, s]) => s);
  };
  for (const series of uniqueSorted(store_series)) {
    await lockResolutionSeries(tx, series);
  }
  for (const series of uniqueSorted(entity_series)) {
    await lockResolutionSeries(tx, { ...series, store_id: null });
  }
  if (opts.issuer) {
    await lockSameIssuerNumberingPrefixes(tx, {
      accounting_entity_id: opts.issuer.accounting_entity_id,
      prefixes: opts.issuer.prefixes,
      document_type: opts.issuer.document_type,
    });
  }
  await lockResolutionRow(tx, row.id);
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
  /**
   * Organización de la entidad. Los prefijos de las series internas son únicos
   * en TODA la organización (regla 3), no por entidad.
   */
  organization_id?: number | null;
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
    // Solo tiendas ACTIVAS (mismo filtro por defecto que el listado de
    // tiendas): una tienda dada de baja no vuelve ambigua la serie de la única
    // tienda que opera.
    const stores: number = await client.stores.count({
      where: { organization_id: entity.organization_id, is_active: true },
    });
    sole_store_of_entity = stores === 1;
  }
  return {
    store_id,
    organization_entity,
    sole_store_of_entity,
    organization_id: entity?.organization_id ?? null,
  };
}

/**
 * Series que la tienda VE y puede usar: suya por `store_id` o asignada en la
 * tabla puente (exclusiva o compartida con otras tiendas). Para listados y
 * conteos; la selección distingue propias y compartidas con las dos de abajo.
 */
export function storeOwnershipCondition(store_id: number) {
  return {
    OR: [
      { store_id },
      { store_id: null, establishments: { some: { store_id } } },
    ],
  };
}

/**
 * Series PROPIAS de la tienda: `store_id = X`, o sin tienda pero asignadas SOLO
 * a X (asignación exclusiva).
 */
export function storeExclusiveCondition(store_id: number) {
  return {
    OR: [
      { store_id },
      {
        store_id: null,
        establishments: {
          some: { store_id },
          none: { store_id: { not: store_id } },
        },
      },
    ],
  };
}

/**
 * Series heredadas COMPARTIDAS (R2): sin tienda y asignadas a X y a otra
 * tienda. Cada tienda asignada la consume hasta agotarla, serializada por el
 * candado de la resolución.
 */
export function storeSharedCondition(store_id: number) {
  return {
    store_id: null,
    AND: [
      { establishments: { some: { store_id } } },
      { establishments: { some: { store_id: { not: store_id } } } },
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
  /**
   * Serie sin tienda ni asignación que la tienda NO puede usar sin que alguien
   * la asigne (nadie emitió con ella y hay varias tiendas). Solo se reporta
   * cuando no hay ninguna candidata utilizable.
   */
  ambiguous: any | null;
  /** R4 · La siguiente candidata utilizable en la fila (o `null`). */
  next?: any | null;
  /** Candidatas saltadas por agotadas antes de llegar a `row`. */
  exhausted?: any[];
}

/** Por qué la fila es candidata de la tienda. */
export type ResolutionCandidateKind = 'owned' | 'shared';

export interface ResolutionCandidate {
  row: any;
  kind: ResolutionCandidateKind;
  /** Sin tienda y solo esta tienda la usa: el generador la sella al usarla. */
  seal: boolean;
}

export interface StoreResolutionCandidates {
  /**
   * En orden de uso (R3): primero las propias, luego las compartidas; dentro de
   * cada grupo, {@link ACTIVE_RESOLUTION_ORDER_BY}.
   */
  candidates: ResolutionCandidate[];
  /** Primera fila sin tienda ni asignación que necesita asignarse en el panel. */
  unassigned: any | null;
}

/**
 * LAS candidatas activas y vigentes de la tienda para el tipo (R1–R3):
 *
 * - Propias: `store_id = X` o asignación exclusiva a X.
 * - Compartidas: sin tienda y asignadas a X y a otras tiendas (R2).
 * - Sin tienda ni asignación: si solo X emitió con ella (o la entidad es solo
 *   de X y nadie más emitió) → propia, se sella al usarla; si emitieron varias
 *   tiendas incluida X → compartida entre ellas; si nadie emitió y hay varias
 *   tiendas → `unassigned` (hay que asignarla en el panel; no se desperdicia).
 */
export async function listStoreResolutionCandidates(
  client: any,
  params: Omit<ActiveResolutionWhereParams, 'establishment'> & {
    scope: StoreNumberingScope;
  },
): Promise<StoreResolutionCandidates> {
  const base = activeResolutionWhere(params);
  const store_id = params.scope.store_id;
  const orderBy = [...ACTIVE_RESOLUTION_ORDER_BY];

  const owned: any[] =
    (await client.invoice_resolutions.findMany({
      where: { ...base, ...storeExclusiveCondition(store_id) },
      orderBy,
    })) ?? [];
  const shared: any[] =
    (await client.invoice_resolutions.findMany({
      where: { ...base, ...storeSharedCondition(store_id) },
      orderBy,
    })) ?? [];
  const legacy: any[] =
    (await client.invoice_resolutions.findMany({
      where: { ...base, ...LEGACY_UNOWNED_CONDITION },
      orderBy,
    })) ?? [];

  const own_group: ResolutionCandidate[] = owned.map((row) => ({
    row,
    kind: 'owned',
    seal: false,
  }));
  const shared_group: ResolutionCandidate[] = shared.map((row) => ({
    row,
    kind: 'shared',
    seal: false,
  }));
  let unassigned: any | null = null;

  for (const row of legacy) {
    const emitters: Array<{ store_id: number | null }> =
      (await client.invoices.findMany({
        where: { resolution_id: row.id },
        distinct: ['store_id'],
        select: { store_id: true },
      })) ?? [];
    const stores = new Set(
      emitters.map((e) => e.store_id).filter((id): id is number => id != null),
    );
    if (stores.size === 0) {
      if (params.scope.sole_store_of_entity) {
        own_group.push({ row, kind: 'owned', seal: true });
      } else if (!unassigned) {
        unassigned = row;
      }
      continue;
    }
    if (!stores.has(store_id)) continue; // de otra(s) tienda(s)
    if (stores.size === 1) {
      own_group.push({ row, kind: 'owned', seal: true });
    } else {
      shared_group.push({ row, kind: 'shared', seal: false });
    }
  }

  const byOrder = (a: ResolutionCandidate, b: ResolutionCandidate) =>
    compareResolutionCandidates(a.row, b.row);
  return {
    candidates: [...own_group.sort(byOrder), ...shared_group.sort(byOrder)],
    unassigned,
  };
}

/**
 * ¿El rango DIAN de la fila ya no admite otro consecutivo? Las series internas
 * nunca se agotan (se amplían solas).
 */
export function isResolutionExhausted(
  row: { range_from: number; range_to: number; current_number: number },
  document_type: FiscalDocumentType | string,
): boolean {
  if (internalSeriesPrefixFor(document_type as FiscalDocumentType) !== null) {
    return false;
  }
  const floor = Number(row.range_from) - 1;
  const cursor = Math.max(Number(row.current_number), floor);
  return cursor >= Number(row.range_to);
}

/**
 * LA selección por tienda de la resolución activa y vigente. Misma regla y
 * mismo orden que el generador (vista previa, «en uso»): la primera candidata
 * que no está agotada; `next` es la que sigue en la fila.
 */
export async function findStoreActiveResolution(
  client: any,
  params: Omit<ActiveResolutionWhereParams, 'establishment'> & {
    scope: StoreNumberingScope;
  },
): Promise<StoreResolutionPick> {
  const { candidates, unassigned } = await listStoreResolutionCandidates(
    client,
    params,
  );
  const exhausted: any[] = [];
  const usable: ResolutionCandidate[] = [];
  for (const candidate of candidates) {
    if (isResolutionExhausted(candidate.row, params.document_type)) {
      exhausted.push(candidate.row);
    } else {
      usable.push(candidate);
    }
  }
  const first = usable[0];
  if (first) {
    return {
      row: first.row,
      seal: first.seal,
      ambiguous: null,
      next: usable[1]?.row ?? null,
      exhausted,
    };
  }
  // Ninguna utilizable: la agotada sigue siendo «la elegida» (el generador
  // rechaza con el detalle); si no hay ninguna, la sin asignar pide asignación.
  if (exhausted.length > 0) {
    return { row: exhausted[0], seal: false, ambiguous: null, next: null, exhausted };
  }
  return { row: null, seal: false, ambiguous: unassigned, next: null, exhausted };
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
 * Candidatos deterministas de prefijo de serie interna para una tienda cuyo
 * prefijo por defecto ya existe en la organización (en los dos modos: la
 * segunda tienda no puede repetir `NCVS`): raíz del tipo + 2 caracteres base36
 * a partir del id de la tienda (tienda 138 → `NC3U`). Alfanumérico, máximo 4 caracteres. El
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
 * Regla (Rafael, 11-dic-2026): el prefijo puede repetirse entre tiendas con
 * NIT distinto porque cada emisor numera aparte (reserva por entidad + prefijo).
 * Solo se evita bajo el MISMO NIT, donde las dos series internas (1–10 000 000)
 * se cruzarían y emitirían el mismo consecutivo ante la DIAN.
 *
 * - Libre en el emisor (misma entidad o entidades de la organización con el
 *   mismo NIT) → el de siempre, aunque otra tienda de otro NIT lo use.
 * - Ocupado en la MISMA entidad y tipo en modo STORE → `prefix: null` (es la
 *   fila archivada de la propia tienda: no se reabre ni se inventa otra).
 * - Ocupado en otra entidad con el mismo NIT (STORE) o en la entidad
 *   compartida (ORGANIZATION) → el primer derivado libre en la organización.
 * - Ocupado por OTRA CUENTA con el mismo NIT (QUI-1431: una tienda demo y Super
 *   Admin emiten con el NIT de la plataforma) → igual, un derivado que tampoco
 *   use esa cuenta. `occupying_id` queda `null`: el id ajeno no sale de aquí.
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
  // Sin organización conocida se cae al alcance de la entidad (comportamiento
  // previo); el generador y la vista previa siempre la traen. Los derivados se
  // eligen libres en toda la organización (conservador: no chocan con nadie).
  const organization_where =
    scope.organization_id != null
      ? { organization_id: scope.organization_id }
      : { accounting_entity_id };
  const own = await client.invoice_resolutions.findFirst({
    where: {
      accounting_entity_id,
      document_type: document_type as FiscalDocumentType,
      prefix: default_prefix,
    },
    select: { id: true },
  });
  if (own && !scope.organization_entity) {
    return { prefix: null, derived: false, occupying_id: own.id };
  }
  const issuer_entity_ids =
    scope.organization_id != null
      ? await sameIssuerEntityIds(client, {
          organization_id: scope.organization_id,
          accounting_entity_id,
        })
      : [accounting_entity_id];
  const occupying =
    own ??
    (await client.invoice_resolutions.findFirst({
      where: {
        accounting_entity_id: { in: issuer_entity_ids },
        prefix: default_prefix,
      },
      select: { id: true },
    }));
  const elsewhere = await issuerPrefixesElsewhere(client, accounting_entity_id);
  if (!occupying && !elsewhere.has(default_prefix.toUpperCase())) {
    return { prefix: default_prefix, derived: false, occupying_id: null };
  }
  const derived = await firstFreeDerivedPrefix(client, {
    organization_where,
    elsewhere,
    document_type,
    seed: scope.store_id,
  });
  return {
    prefix: derived,
    derived: derived != null,
    occupying_id: occupying?.id ?? null,
  };
}

/** Primer derivado que no usa la organización ni otra cuenta con el mismo NIT. */
async function firstFreeDerivedPrefix(
  client: any,
  params: {
    organization_where: Record<string, unknown>;
    elsewhere: Set<string>;
    document_type: FiscalDocumentType | string;
    /** Id de la tienda; sin tienda (plataforma), el de la entidad. */
    seed: number;
  },
): Promise<string | null> {
  const taken: Array<{ prefix: string | null }> =
    await client.invoice_resolutions.findMany({
      where: params.organization_where,
      select: { prefix: true },
    });
  const used = new Set(taken.map((row) => (row.prefix ?? '').toUpperCase()));
  return (
    derivedInternalSeriesPrefixes(params.document_type, params.seed).find(
      (candidate) => !used.has(candidate) && !params.elsewhere.has(candidate),
    ) ?? null
  );
}

/** Respuesta de `GET .../resolutions/note-prefix`. */
export interface NotePrefixCheck {
  /** Otra cuenta con el mismo NIT ya tiene una serie de ESTE tipo con el prefijo. */
  used_elsewhere: boolean;
  /** Prefijo libre para proponer en su lugar; `null` si no hace falta. */
  suggested_prefix: string | null;
}

/**
 * QUI-1431 · ¿El prefijo que la persona escribe para una serie de NOTAS ya lo
 * usa otra cuenta con el mismo NIT? Solo informa: las series internas no tienen
 * guarda entre cuentas (D10). En los demás tipos el rechazo es de la 017.
 */
export async function checkNotePrefix(
  client: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    prefix: string;
    store_id: number | null;
  },
): Promise<NotePrefixCheck> {
  const { accounting_entity_id, document_type } = params;
  const free: NotePrefixCheck = { used_elsewhere: false, suggested_prefix: null };
  const prefix = params.prefix.trim();
  if (!prefix || !isSingleActiveDocumentType(document_type)) return free;

  const registered = await findNumberingRegisteredElsewhere(client, {
    accounting_entity_id,
    prefixes: [prefix],
  });
  if (!registered.some((row) => row.document_type === document_type)) return free;

  const { organization_id } = await loadIssuerNits(client, accounting_entity_id);
  return {
    used_elsewhere: true,
    suggested_prefix: await firstFreeDerivedPrefix(client, {
      organization_where:
        organization_id != null ? { organization_id } : { accounting_entity_id },
      elsewhere: await issuerPrefixesElsewhere(client, accounting_entity_id),
      document_type,
      seed: params.store_id ?? accounting_entity_id,
    }),
  };
}

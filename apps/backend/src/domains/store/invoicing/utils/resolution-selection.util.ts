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
  return { establishments: { some: { store_id: filter.store_id } } };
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
  },
): Promise<number[]> {
  if (!isSingleActiveDocumentType(params.document_type)) return [];
  const where = {
    accounting_entity_id: params.accounting_entity_id,
    document_type: params.document_type as FiscalDocumentType,
    is_active: true,
    id: { not: params.keep_id },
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

/** Llave del advisory lock de una serie: (entidad contable, tipo). */
export const resolutionSeriesLockKey = (
  accounting_entity_id: number,
  document_type: FiscalDocumentType | string,
): string => `invoice_resolution:${accounting_entity_id}:${document_type}`;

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
    ),
  );
}

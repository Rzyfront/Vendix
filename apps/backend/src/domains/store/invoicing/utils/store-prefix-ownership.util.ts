import { ErrorCodes, VendixHttpException } from '@common/errors';
import { DIAN_HABILITATION_PREFIX } from '../dian-config/habilitation-numbering.util';

/**
 * Regla 1 de Rafael: cada tienda tiene SIEMPRE su propia numeración. Un prefijo
 * de un tipo de documento pertenece a UNA tienda dentro de la organización.
 *
 * El índice único `(accounting_entity_id, prefix)` ya lo garantiza cuando las
 * tiendas comparten entidad (modo ORGANIZATION), pero en modo STORE cada tienda
 * tiene su propia entidad —a veces con NIT distinto— y la tienda B podía cargar
 * a mano `NCVS` aunque la tienda A ya lo usara. La reserva por organización
 * impide el duplicado, pero las dos tiendas intercalaban el prefijo y cada una
 * perdía números de su rango.
 *
 * Bloquea solo si la otra fila está VIGENTE (sin archivar, activa y con vigencia
 * abierta) o CONSUMIDA (ya numeró ante la DIAN, aunque esté archivada o
 * vencida). Una fila sin tienda ni asignaciones no es de «otra tienda». Los
 * datos existentes no se tocan: esto solo juzga altas y cambios manuales.
 *
 * Excepción: el prefijo de habilitación (`SETP`). La DIAN reparte ese mismo
 * rango de pruebas a TODO contribuyente, así que dos tiendas con NIT distinto lo
 * tienen legítimamente; el cruce de rangos por NIT lo sigue vigilando
 * `assertNoCrossTenantNumberingOverlap`.
 */
export interface StorePrefixOwnershipInput {
  organization_id: number;
  prefix: string;
  document_type: string;
  /** Tiendas a las que pertenece (o pertenecerá) la fila que se escribe. */
  owner_store_ids: number[];
  /** Fila que se edita: nunca choca consigo misma. */
  exclude_resolution_id?: number;
  now?: Date;
}

interface CandidateRow {
  id: number;
  prefix?: string | null;
  document_type?: string | null;
  store_id?: number | null;
  is_active?: boolean | null;
  archived_at?: Date | null;
  valid_to?: Date | null;
  current_number?: number | null;
  range_from?: number | null;
  store?: { id: number; name: string | null } | null;
  establishments?: Array<{
    store_id: number;
    store?: { name: string | null } | null;
  }> | null;
}

export async function assertPrefixNotUsedByOtherStore(
  client: any,
  input: StorePrefixOwnershipInput,
): Promise<void> {
  if (input.prefix?.trim().toUpperCase() === DIAN_HABILITATION_PREFIX) return;

  const owners = new Set(input.owner_store_ids);
  const now = input.now ?? new Date();

  const rows: CandidateRow[] =
    (await client.invoice_resolutions.findMany({
      where: {
        organization_id: input.organization_id,
        prefix: input.prefix,
        document_type: input.document_type,
        ...(input.exclude_resolution_id !== undefined && {
          id: { not: input.exclude_resolution_id },
        }),
      },
      select: {
        id: true,
        prefix: true,
        document_type: true,
        store_id: true,
        is_active: true,
        archived_at: true,
        valid_to: true,
        current_number: true,
        range_from: true,
        store: { select: { id: true, name: true } },
        establishments: {
          select: { store_id: true, store: { select: { name: true } } },
          orderBy: { store_id: 'asc' as const },
        },
      },
    })) ?? [];

  for (const row of rows) {
    // Defensa: el filtro ya lo hace la base, pero un cliente parcial no.
    if (row.prefix !== input.prefix) continue;
    if (row.document_type !== input.document_type) continue;
    if (row.id === input.exclude_resolution_id) continue;

    const consumed =
      typeof row.current_number === 'number' &&
      typeof row.range_from === 'number' &&
      row.current_number >= row.range_from;
    const in_force =
      row.archived_at == null &&
      row.is_active === true &&
      (row.valid_to == null || new Date(row.valid_to) >= now);
    if (!consumed && !in_force) continue;

    const other_stores = storesOf(row).filter((s) => !owners.has(s.id));
    if (other_stores.length === 0) continue;

    const names = other_stores.map((s) => s.name ?? `#${s.id}`).join(', ');
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_018,
      `El prefijo ${input.prefix} ya lo usa la tienda ${names} de tu organización; usa un prefijo propio para esta tienda.`,
      {
        resolution_id: row.id,
        prefix: input.prefix,
        document_type: input.document_type,
        store_ids: other_stores.map((s) => s.id),
      },
    );
  }
}

function storesOf(row: CandidateRow): Array<{ id: number; name: string | null }> {
  const out = new Map<number, string | null>();
  if (row.store_id != null) out.set(row.store_id, row.store?.name ?? null);
  for (const e of row.establishments ?? []) {
    if (!out.has(e.store_id)) out.set(e.store_id, e.store?.name ?? null);
  }
  return Array.from(out, ([id, name]) => ({ id, name }));
}

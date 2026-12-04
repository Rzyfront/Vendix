import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import type { FiscalDocumentType } from '../fiscal-document-requirements';
import {
  isEstablishmentDocumentType,
  isOrganizationFiscalEntity,
} from './establishment-resolution.util';

/**
 * F8 · Asignación de una resolución a establecimientos (tiendas), compartida
 * por el carril de organización y el de tienda (que también usa la consola de
 * super admin). Una sola definición de las reglas:
 *
 *  - Modo STORE (entidad de tienda): la resolución ya es de su tienda. Pedir
 *    otra tienda → `INVOICING_RESOLUTION_ESTABLISHMENT_001`.
 *  - Modo ORGANIZATION: solo factura, documento soporte y POS se asignan (las
 *    series de notas son de la entidad); cada tienda debe ser de la
 *    organización → `INVOICING_RESOLUTION_ESTABLISHMENT_003`.
 *  - DT-18: con numeración consumida, el conjunto de tiendas solo puede
 *    achicarse; agregar o cambiar una tienda → `INVOICING_RESOLUTION_005`.
 */

/** `include` de Prisma con lo que la pantalla necesita (nombre, nunca id visible). */
export const ESTABLISHMENTS_INCLUDE = {
  establishments: {
    select: { store_id: true, store: { select: { name: true } } },
    orderBy: { store_id: 'asc' as const },
  },
} as const;

/** Fila que devuelve {@link ESTABLISHMENTS_INCLUDE}. */
export interface EstablishmentAssignmentRow {
  store_id: number;
  store?: { name: string | null } | null;
}

/**
 * Proyecta las asignaciones a la forma pública: `establishment_store_ids` (el
 * formulario los necesita para editar; no se muestran) y `establishments`
 * con el nombre de cada tienda.
 *
 * `T & {...}` y no `T extends { establishments?: ... }`: ese último es un tipo
 * «débil» (todo opcional) y TS rechaza con TS2559 cualquier argumento sin una
 * propiedad en común, como la salida de `toPublicResolution()` cuando la fila
 * viene de un cliente transaccional sin tipar. Con la intersección se sigue
 * comprobando la forma de `establishments` cuando la fila la declara.
 */
export function withEstablishments<T extends object>(
  row: T & { establishments?: EstablishmentAssignmentRow[] | null },
): Omit<T, 'establishments'> & {
  establishment_store_ids: number[];
  establishments: Array<{ store_name: string }>;
} {
  const { establishments, ...rest } = row;
  const list = Array.isArray(establishments) ? establishments : [];
  return {
    ...(rest as Omit<T, 'establishments'>),
    establishment_store_ids: list.map((e) => e.store_id),
    establishments: list.map((e) => ({ store_name: e.store?.name ?? '' })),
  };
}

const normalizeIds = (ids: number[] | undefined | null): number[] =>
  Array.from(new Set((ids ?? []).filter((id) => Number.isInteger(id)))).sort(
    (a, b) => a - b,
  );

/**
 * Valida la lista pedida contra el modo, el tipo y la organización. Devuelve
 * los ids normalizados que se deben guardar (vacío en modo STORE).
 */
export async function validateEstablishmentAssignment(
  client: any,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    establishment_store_ids: number[] | undefined | null;
  },
): Promise<number[]> {
  const ids = normalizeIds(params.establishment_store_ids);
  if (ids.length === 0) return [];

  const is_org = await isOrganizationFiscalEntity(
    client,
    params.accounting_entity_id,
  );

  if (!is_org) {
    const entity = await client.accounting_entities.findUnique({
      where: { id: params.accounting_entity_id },
      select: { store_id: true },
    });
    const own = entity?.store_id ?? null;
    if (ids.some((id) => id !== own)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_001,
        'En modo fiscal por tienda, cada resolución ya es de su tienda.',
      );
    }
    return [];
  }

  if (!isEstablishmentDocumentType(params.document_type)) {
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_003,
      'Las series de notas son de la organización y no se asignan a una tienda. ' +
        'Solo la factura, el documento soporte y el documento equivalente POS se asignan por tienda.',
    );
  }

  const stores: Array<{ id: number }> = await client.stores.findMany({
    where: { id: { in: ids }, organization_id: params.organization_id },
    select: { id: true },
  });
  if (stores.length !== ids.length) {
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_003,
      'Una de las tiendas elegidas no pertenece a tu organización.',
    );
  }
  return ids;
}

/**
 * Deja la resolución asignada exactamente a `next_ids` dentro de `tx`.
 * Con numeración consumida solo se permite quitar tiendas (DT-18).
 */
export async function syncEstablishmentAssignment(
  tx: any,
  params: {
    resolution: {
      id: number;
      prefix: string | null;
      current_number: number;
      range_from: number;
    };
    next_ids: number[];
  },
): Promise<void> {
  const { resolution } = params;
  const next = normalizeIds(params.next_ids);
  const current: Array<{ store_id: number }> =
    await tx.invoice_resolution_establishments.findMany({
      where: { invoice_resolution_id: resolution.id },
      select: { store_id: true },
    });
  const current_ids = new Set(current.map((row) => row.store_id));
  const added = next.filter((id) => !current_ids.has(id));
  const removed = [...current_ids].filter((id) => !next.includes(id));

  // P2-2 (F8-P1 = A): el modelo permite asignar una resolución a VARIAS
  // tiendas (tabla puente, sin único por tienda). Comparten consecutivo bajo el
  // mismo candado `entidad:tipo` y el incremento por fila, sin repetir números,
  // igual que la numeración compartida que M1b migró. Lo que no se permite es
  // AMPLIAR a otra tienda una resolución que ya usó numeración (abajo).
  const consumed = resolution.current_number >= resolution.range_from;
  if (consumed && added.length > 0) {
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_005,
      `La resolución ${resolution.prefix ?? ''} ya consumió numeración ante la DIAN (va en ${resolution.current_number}): ` +
        'su establecimiento no se puede cambiar ni ampliar a otra tienda. Crea una resolución para esa tienda.',
      {
        immutable_fields: ['establishment'],
        current_number: resolution.current_number,
      },
    );
  }

  if (removed.length > 0) {
    await tx.invoice_resolution_establishments.deleteMany({
      where: { invoice_resolution_id: resolution.id, store_id: { in: removed } },
    });
  }
  if (added.length > 0) {
    await tx.invoice_resolution_establishments.createMany({
      data: added.map((store_id) => ({
        invoice_resolution_id: resolution.id,
        store_id,
        source: 'manual',
      })),
      skipDuplicates: true,
    });
  }
}

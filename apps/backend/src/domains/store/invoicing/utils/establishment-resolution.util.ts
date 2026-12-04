import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  FISCAL_DOCUMENT_TYPES,
  requirementsFor,
  requiresAuthorizedRange,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';

/**
 * F8 · Resoluciones por establecimiento.
 *
 * Regla de Rafael (Q11): «la numeración la configura la org pero cada tienda
 * debe tener seteada su resolución; si no tiene, no factura».
 *
 * En modo fiscal ORGANIZATION, la factura, el documento soporte y el documento
 * equivalente POS (los tipos con Autorización de Numeración DIAN) solo se
 * numeran con una resolución asignada EXPLÍCITAMENTE a la tienda que emite
 * (`invoice_resolution_establishments`). No hay respaldo a una resolución sin
 * asignar. Las series internas de notas siguen siendo de la entidad.
 *
 * El modo se lee de la ENTIDAD contable que numera: una entidad
 * `fiscal_scope = ORGANIZATION` sin `store_id` es la de la organización. Así la
 * regla vale igual para el generador, la vista previa, `in-use` y la
 * preparación de producción, sin que cada uno consulte el modo por su lado.
 */

/** Tipos que se numeran por establecimiento en modo ORGANIZATION. */
export const ESTABLISHMENT_DOCUMENT_TYPES: readonly FiscalDocumentType[] =
  FISCAL_DOCUMENT_TYPES.filter((type) => requiresAuthorizedRange(type));

export function isEstablishmentDocumentType(
  document_type: FiscalDocumentType | string,
): boolean {
  return (ESTABLISHMENT_DOCUMENT_TYPES as readonly string[]).includes(
    document_type,
  );
}

/**
 * `required: false` → selección de siempre (por entidad y tipo).
 * `required: true`  → solo resoluciones asignadas a `store_id`; si
 * `store_id` es `null` (emisión sin tienda) no hay ninguna utilizable.
 */
export type EstablishmentFilter =
  | { required: false }
  | { required: true; store_id: number | null };

/** ¿La entidad contable es la consolidada de una organización? */
export async function isOrganizationFiscalEntity(
  client: any,
  accounting_entity_id: number,
): Promise<boolean> {
  const entity = await client.accounting_entities.findUnique({
    where: { id: accounting_entity_id },
    select: { fiscal_scope: true, store_id: true },
  });
  return entity?.fiscal_scope === 'ORGANIZATION' && entity.store_id == null;
}

export async function resolveEstablishmentFilter(
  client: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    store_id: number | null | undefined;
  },
): Promise<EstablishmentFilter> {
  if (!isEstablishmentDocumentType(params.document_type)) {
    return { required: false };
  }
  if (!(await isOrganizationFiscalEntity(client, params.accounting_entity_id))) {
    return { required: false };
  }
  return { required: true, store_id: params.store_id ?? null };
}

/** Nombre legible de la tienda (nunca su id) para los mensajes. */
async function storeLabel(client: any, store_id: number | null): Promise<string> {
  if (store_id == null) return 'sin tienda';
  const store = await client.stores.findUnique({
    where: { id: store_id },
    select: { name: true },
  });
  return store?.name ?? 'esta tienda';
}

/**
 * `INVOICING_RESOLUTION_ESTABLISHMENT_002`: la tienda no tiene resolución
 * asignada para el tipo. Se lanza ANTES de tocar `current_number`.
 */
export async function buildEstablishmentResolutionMissing(
  client: any,
  params: {
    store_id: number | null;
    document_type: FiscalDocumentType | string;
  },
): Promise<VendixHttpException> {
  const store_name = await storeLabel(client, params.store_id);
  const { label } = requirementsFor(params.document_type as FiscalDocumentType);
  return new VendixHttpException(
    ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_002,
    `Tu organización aún no asignó una resolución a esta tienda (${store_name}). ` +
      `Para emitir «${label}», la organización debe asignarle una resolución vigente en ` +
      'Facturación → Resoluciones. No se asignó numeración.',
    {
      store_name,
      document_type: params.document_type,
      document_label: label,
      pending: [
        {
          code: 'establishment.resolution',
          label: `Asignar una resolución de «${label}» a ${store_name}`,
          where: 'Organización → Facturación → Resoluciones',
        },
      ],
    },
  );
}

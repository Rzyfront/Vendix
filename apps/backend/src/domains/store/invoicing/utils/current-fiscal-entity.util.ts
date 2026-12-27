import type { Prisma } from '@prisma/client';

import { sameIssuerEntityIds } from './same-issuer-numbering.util';

/**
 * Entidades que `currentFiscalEntityId` nunca traduce: las que no son de una
 * tienda, o las de una organización que no factura con un solo NIT. Como filtro,
 * evita leer aparte el modo de la organización.
 */
export const UNTRANSLATED_ENTITY_WHERE = {
  NOT: {
    store_id: { not: null },
    fiscal_scope: 'STORE',
    organization: { fiscal_scope: 'ORGANIZATION' },
  },
} satisfies Prisma.accounting_entitiesWhereInput;

/** ¿La organización factura hoy con un solo NIT? Lectura fresca, sin caché. */
export async function isOrganizationFiscalMode(
  client: any,
  organization_id: number,
): Promise<boolean> {
  const organization = await client.organizations?.findUnique?.({
    where: { id: organization_id },
    select: { fiscal_scope: true },
  });
  return organization?.fiscal_scope === 'ORGANIZATION';
}

/**
 * QUI-1451 · Entidad fiscal con la que se numera y se envía HOY un documento.
 *
 * Al pasar al modo de la organización, la numeración y la habilitación de la
 * tienda quedan en la entidad de la organización, pero los documentos anteriores
 * conservan la de la tienda. Un borrador, un reenvío o una nota de esos
 * documentos usa la numeración donde está ahora: la misma, con su consecutivo.
 *
 * Solo traduce entidad de tienda → entidad de su organización, con la
 * organización en modo ORGANIZATION y el MISMO NIT. En cualquier otro caso
 * devuelve la recibida: nunca se mezclan dos NIT.
 */
export async function currentFiscalEntityId(
  client: any,
  params: { organization_id: number; accounting_entity_id: number },
): Promise<number> {
  const { organization_id, accounting_entity_id } = params;
  if (!(await isOrganizationFiscalMode(client, organization_id))) {
    return accounting_entity_id;
  }

  const entity = await client.accounting_entities?.findUnique?.({
    where: { id: accounting_entity_id },
    select: { fiscal_scope: true, store_id: true, organization_id: true },
  });
  if (
    !entity ||
    entity.store_id == null ||
    entity.fiscal_scope !== 'STORE' ||
    entity.organization_id !== organization_id
  ) {
    return accounting_entity_id;
  }
  const consolidated = await client.accounting_entities?.findFirst?.({
    where: {
      organization_id,
      store_id: null,
      scope: 'ORGANIZATION',
      fiscal_scope: 'ORGANIZATION',
    },
    select: { id: true },
  });
  if (!consolidated) return accounting_entity_id;
  const issuer = await sameIssuerEntityIds(client, {
    organization_id,
    accounting_entity_id,
  });
  return issuer.includes(consolidated.id) ? consolidated.id : accounting_entity_id;
}

/**
 * ¿Puede la tienda corregir con una nota un documento de `source_entity_id`?
 * Sí, si es de la entidad vigente o si es de la entidad que ESA tienda tenía
 * antes de pasar al modo de la organización (mismo NIT). La nota queda en la
 * entidad de su factura: la contabilidad anterior no se mueve.
 */
export async function isNoteSourceEntityOfStore(
  client: any,
  params: {
    organization_id: number;
    store_id: number;
    source_entity_id: number;
    current_entity_id: number;
  },
): Promise<boolean> {
  if (params.source_entity_id === params.current_entity_id) return true;
  const source = await client.accounting_entities?.findUnique?.({
    where: { id: params.source_entity_id },
    select: { store_id: true },
  });
  if (source?.store_id !== params.store_id) return false;
  const current = await currentFiscalEntityId(client, {
    organization_id: params.organization_id,
    accounting_entity_id: params.source_entity_id,
  });
  return current === params.current_entity_id;
}

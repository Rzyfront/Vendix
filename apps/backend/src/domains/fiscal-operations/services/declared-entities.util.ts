import type { Prisma, tax_declaration_type_enum } from '@prisma/client';

import { sameIssuerEntityIds } from '../../store/invoicing/utils/same-issuer-numbering.util';
import { LOCKED_DECLARATION_STATUSES } from './fiscal-declaration-status.util';

/**
 * QUI-1451 · Entidades cuyos documentos entran en una declaración.
 *
 * Una declaración es por NIT. Al pasar al modo de la organización, las facturas
 * anteriores y sus notas se quedan en la entidad de su tienda, con el MISMO NIT:
 * si solo se leyera la entidad de la organización, su impuesto no se declararía.
 *
 * - En modo por tienda, solo la propia (sin consultas adicionales).
 * - Nunca una entidad con otro NIT.
 * - Se omite la entidad que ya presentó (o aprobó) esa misma declaración para
 *   fechas de este periodo: declararla otra vez duplicaría el impuesto.
 */
export async function declaredEntityIds(
  // Sin scope: `GlobalPrismaService` no expone `accounting_entities`.
  client: Pick<
    Prisma.TransactionClient,
    'accounting_entities' | 'tax_declaration_drafts'
  >,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    fiscal_scope: string;
    declaration_type: tax_declaration_type_enum;
    period_start: Date;
    period_end: Date;
  },
): Promise<number[]> {
  const { organization_id, accounting_entity_id } = params;
  if (params.fiscal_scope !== 'ORGANIZATION') return [accounting_entity_id];

  const others = (
    await sameIssuerEntityIds(client, { organization_id, accounting_entity_id })
  ).filter((id) => id !== accounting_entity_id);
  if (others.length === 0) return [accounting_entity_id];

  const declared: Array<{ accounting_entity_id: number }> =
    await client.tax_declaration_drafts.findMany({
      where: {
        organization_id,
        accounting_entity_id: { in: others },
        declaration_type: params.declaration_type,
        status: { in: LOCKED_DECLARATION_STATUSES },
        period_start: { lte: params.period_end },
        period_end: { gte: params.period_start },
      },
      select: { accounting_entity_id: true },
    });
  const already_declared = new Set(declared.map((d) => d.accounting_entity_id));
  return [
    accounting_entity_id,
    ...others.filter((id) => !already_declared.has(id)).sort((a, b) => a - b),
  ];
}

/** Filtro de Prisma para `accounting_entity_id`. */
export const entityIdFilter = (ids: number[]): number | { in: number[] } =>
  ids.length === 1 ? ids[0] : { in: ids };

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

  const { others, already_declared } = await sameNitDeclarations(client, params);
  return [
    accounting_entity_id,
    ...others.filter((id) => !already_declared.has(id)).sort((a, b) => a - b),
  ];
}

/** Las demás entidades del NIT y cuáles ya presentaron esa misma declaración. */
async function sameNitDeclarations(
  client: Pick<
    Prisma.TransactionClient,
    'accounting_entities' | 'tax_declaration_drafts'
  >,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    declaration_type: tax_declaration_type_enum;
    period_start: Date;
    period_end: Date;
  },
): Promise<{ others: number[]; already_declared: Set<number> }> {
  const { organization_id, accounting_entity_id } = params;
  const others = (
    await sameIssuerEntityIds(client, { organization_id, accounting_entity_id })
  ).filter((id) => id !== accounting_entity_id);
  if (others.length === 0) return { others, already_declared: new Set() };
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
  return {
    others,
    already_declared: new Set(declared.map((d) => d.accounting_entity_id)),
  };
}

/**
 * Ventas sin documento electrónico (y sus devoluciones) que ya declaró otra
 * entidad del mismo NIT. No llevan entidad propia, como las facturas: son de la
 * que llevaba los libros de esa tienda ese día. Lo posterior al cambio de modo es
 * de la nueva y sí se declara. Vale en los dos sentidos del cambio.
 */
export async function undocumentedSaleDeclaredElsewhere(
  client: Pick<
    Prisma.TransactionClient,
    'accounting_entities' | 'fiscal_scope_audit_log' | 'tax_declaration_drafts'
  >,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    declaration_type: tax_declaration_type_enum;
    period_start: Date;
    period_end: Date;
  },
): Promise<(store_id: number, date: Date | null | undefined) => boolean> {
  const nothing = () => false;
  const changes = await client.fiscal_scope_audit_log.findMany({
    where: { organization_id: params.organization_id },
    orderBy: { id: 'asc' },
    select: { previous_value: true, new_value: true, changed_at: true },
  });
  if (changes.length === 0) return nothing;
  const { already_declared } = await sameNitDeclarations(client, params);
  if (already_declared.size === 0) return nothing;
  const books = await client.accounting_entities.findMany({
    where: { organization_id: params.organization_id, id: { in: [...already_declared] } },
    select: { store_id: true },
  });
  const declared_stores = new Set(books.map((book) => book.store_id));
  return (store_id, date) => {
    if (!date) return false;
    const scope =
      changes.filter((change) => change.changed_at <= date).pop()?.new_value ??
      changes[0].previous_value;
    return declared_stores.has(scope === 'ORGANIZATION' ? null : store_id);
  };
}

/** Filtro de Prisma para `accounting_entity_id`. */
export const entityIdFilter = (ids: number[]): number | { in: number[] } =>
  ids.length === 1 ? ids[0] : { in: ids };

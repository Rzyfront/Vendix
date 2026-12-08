import type { PrismaClient } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { invoiceProfileTemplateUses } from './templates-usage.service';

/**
 * QUI-1199 (r6 H3) · Options of the store-deletion transaction. `stores.delete`
 * cascades over hundreds of relations; a store with years of data takes longer
 * than Prisma's 5 s interactive default (P2028 → 500, nothing deleted), which
 * the deletion did not have before it ran in a transaction.
 */
export const STORE_DELETION_TRANSACTION_OPTIONS = { timeout: 60_000, maxWait: 10_000 } as const;

/**
 * QUI-1199 (D99) · Before deleting a store: remove what the templates module
 * keeps for it. `template_versions.store_id` is RESTRICT (a store with history
 * could not be deleted: P2003 → 500) and `print_templates.store_id` is RESTRICT
 * too, because a private template must never turn into an organization
 * template by a SET NULL. Both are deleted on purpose, scoped by `store_id`;
 * the format assignments that pointed at those templates fall back to the
 * system template (`store_print_format_configs.template_id` is SET NULL, and
 * the configs themselves go with the store).
 *
 * r4 H4 · Run it inside the SAME transaction as `stores.delete` (pass its
 * `tx`): if the store delete fails on another RESTRICT FK, the history and the
 * private templates stay. A private template an invoice profile version froze
 * blocks the deletion with 409 `TEMPLATE_IN_USE_001`: that profile's issued
 * invoices reprint with it.
 *
 * Pass an UNSCOPED client (`withoutScope()` or its transaction): the scope of
 * the request may be the organization, and the global service exposes no
 * per-model getters.
 */
export async function prepareStoreDeletionTemplates(
  client: Pick<PrismaClient, 'template_versions' | 'print_templates' | 'invoice_profile_versions'>,
  store_id: number,
): Promise<void> {
  const privateTemplates = await client.print_templates.findMany({
    where: { store_id },
    select: { id: true },
  });
  const uses = await invoiceProfileTemplateUses(
    client,
    privateTemplates.map((template) => template.id),
  );
  const live = [...uses.values()].flat();
  if (live.length) {
    throw new VendixHttpException(
      ErrorCodes.TEMPLATE_IN_USE_001,
      'Un perfil de facturación usa una plantilla de impresión de esta tienda. Cámbiale la plantilla antes de eliminar la tienda.',
      { uses: live },
    );
  }
  await client.template_versions.deleteMany({ where: { store_id } });
  await client.print_templates.deleteMany({ where: { store_id } });
}

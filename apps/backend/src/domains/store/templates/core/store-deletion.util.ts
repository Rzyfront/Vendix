import type { PrismaClient } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { invoiceProfileTemplateUses } from './templates-usage.service';

/**
 * QUI-1199 (D99) · Before deleting a store: what the templates module keeps
 * for it has to go. `template_versions.store_id` is RESTRICT (a store with
 * history could not be deleted: P2003 → 500) and `print_templates.store_id`
 * is RESTRICT too, because a private template must never turn into an
 * organization template by a SET NULL. Both are deleted on purpose, scoped by
 * `store_id`; the format assignments that pointed at those templates fall back
 * to the system template (`store_print_format_configs.template_id` is SET
 * NULL, and the configs themselves go with the store).
 *
 * Two steps:
 *  1. {@link assertStoreTemplatesDeletable}: reads only. A private template
 *     frozen by a profile's current version or by a version issued invoices
 *     use blocks the deletion with 409 `TEMPLATE_IN_USE_001` (the next invoice
 *     prints with it, issued ones reprint with it). An older version nobody
 *     issued with does not block: changing the profile's template frees it.
 *  2. {@link storeTemplatesCleanup}: the deletes, as queries not yet run, for
 *     the caller's BATCH transaction (`$transaction([...])`) together with
 *     `stores.delete`. If the store delete fails on another RESTRICT FK, the
 * history and the private templates stay; and a batch has no
 *     interactive-transaction timeout, so a store with years of data deletes
 *     as it did before this module (an interactive transaction cut it at 60 s).
 *
 * Pass an UNSCOPED client (`withoutScope()`): the scope of the request may be
 * the organization, and the global service exposes no per-model getters.
 */
export async function assertStoreTemplatesDeletable(
  client: Pick<PrismaClient, 'print_templates' | 'invoice_profile_versions'>,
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
      'Un perfil de facturación usa una plantilla de impresión de esta tienda. Si es su versión actual, cámbiale la plantilla al perfil y vuelve a intentarlo. Si hay facturas emitidas con ella («facturas emitidas»), se reimprimen con esa plantilla y la tienda no se puede eliminar.',
      { uses: live },
    );
  }
}

/** The deletes of step 2, in order, for the batch transaction of the store deletion. */
export function storeTemplatesCleanup(
  client: Pick<PrismaClient, 'template_versions' | 'print_templates'>,
  store_id: number,
) {
  return [
    client.template_versions.deleteMany({ where: { store_id } }),
    client.print_templates.deleteMany({ where: { store_id } }),
  ] as const;
}

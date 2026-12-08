import type { PrismaClient } from '@prisma/client';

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
 * Pass an UNSCOPED client (`withoutScope()`): the scope of the request may be
 * the organization, and the global service exposes no per-model getters.
 */
export async function prepareStoreDeletionTemplates(
  client: Pick<PrismaClient, 'template_versions' | 'print_templates'>,
  store_id: number,
): Promise<void> {
  await client.template_versions.deleteMany({ where: { store_id } });
  await client.print_templates.deleteMany({ where: { store_id } });
}

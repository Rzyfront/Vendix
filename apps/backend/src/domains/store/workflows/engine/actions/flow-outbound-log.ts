import type { OutboundEmailLogContext } from '../../../../../email/interfaces/email.interface';
import { staffRecipientExcluder } from '../../../../../email/outbound-log/outbound-email-staff';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { WorkflowActionContext } from './workflow-action.types';

/**
 * QUI-1198: inbox context of an email a flow sends (origin «Flujo»), shared by
 * the email node and the invoice node (r3 H2). Pure: the send never waits for
 * the inbox (r2 H3). The recorder, after the send:
 * - reads the current flow name (`resolve_origin_name`; the instance title
 *   is the fallback);
 * - leaves out the copies to the store's staff (`exclude_recipient`, D12;
 *   a failed lookup records nothing for that copy);
 * - resolves the customer by each address (`customer_id: null`, r2 H2): the
 *   node's customer is not the owner of a copy to an accountant or a relative.
 */
export function flowOutboundLog(
  prisma: StorePrismaService,
  ctx: WorkflowActionContext,
): OutboundEmailLogContext {
  const { store_id: storeId, organization_id: organizationId, definition_id: definitionId } =
    ctx.instance;
  const db = prisma.withoutScope();
  return {
    store_id: storeId,
    origin: 'flow',
    origin_key: 'workflow_email',
    origin_name: ctx.instance.title,
    business_ref: { type: 'workflow_instance', id: ctx.instance.id },
    customer_id: null,
    resolve_origin_name: async () =>
      (
        await db.workflow_definitions.findFirst({
          where: { id: definitionId, store_id: storeId },
          select: { name: true },
        })
      )?.name,
    exclude_recipient: staffRecipientExcluder(db, { organization_id: organizationId }),
  };
}

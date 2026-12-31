import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../prisma/services/store-prisma.service';

/**
 * Actions of their own for sending something to the recycle bin (QUI-1530).
 * The generic `DELETE` of `AuditInterceptor` names the resource after the last
 * known word of the URL, so deleting the expense category 12 or the CRM tag 7
 * reads the same as deleting the product category 12 or the customer 7.
 */
export type ArchiveAuditAction = 'CATEGORY_ARCHIVE' | 'CUSTOMER_ARCHIVE';

/** Like the rest of the trail, a failure here is logged and never undoes the archive. */
export async function recordArchive(
  prisma: Pick<StorePrismaService, 'audit_logs'>,
  entry: { action: ArchiveAuditAction; resource: string; resourceId: number; storeId: number | null },
): Promise<void> {
  try {
    await prisma.audit_logs.create({
      data: {
        user_id: RequestContextService.getUserId() ?? null,
        organization_id: RequestContextService.getOrganizationId() ?? null,
        store_id: entry.storeId,
        action: entry.action,
        resource: entry.resource,
        resource_id: entry.resourceId,
      },
    });
  } catch (error) {
    new Logger('ArchiveAudit').error(
      `${entry.action} #${entry.resourceId} was not recorded: ${(error as Error)?.message}`,
    );
  }
}

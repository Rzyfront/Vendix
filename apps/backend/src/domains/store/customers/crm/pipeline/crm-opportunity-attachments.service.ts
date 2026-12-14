import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { sanitizeUploadFileName } from '../../../data-collection/utils/file-name.util';
import { ALLOWED_ATTACHMENTS } from '../data-sheet/customer-data-sheet.service';
import { resolveCrmViewer } from '../shared/crm-access';
import { CrmPipelineService } from './crm-pipeline.service';

/** 10 MB per file, like the customer data sheet. */
export const CRM_OPPORTUNITY_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Attachments of an opportunity (QUI-1220). Same file rules as the customer
 * data sheet (MIME + extension allow-list, images stored as WebP); the row
 * keeps the S3 key and URLs are signed only on read. Whoever sees the
 * opportunity lists and downloads them; uploading and deleting need
 * `crm_pipeline:manage` (the controller) and seeing it (here).
 */
@Injectable()
export class CrmOpportunityAttachmentsService {
  private readonly logger = new Logger(CrmOpportunityAttachmentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly paths: S3PathHelper,
    private readonly audit: AuditService,
    private readonly pipeline: CrmPipelineService,
  ) {}

  async list(opportunityId: number) {
    await this.pipeline.assertVisible(opportunityId);
    const rows = await this.prisma.crm_opportunity_attachments.findMany({
      where: { opportunity_id: opportunityId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        file_key: true,
        file_name: true,
        mime_type: true,
        size_bytes: true,
        created_at: true,
        uploaded_by: { select: { id: true, first_name: true, last_name: true } },
      },
    });
    return Promise.all(
      rows.map(async ({ file_key, ...row }) => ({
        ...row,
        url: (await this.s3.signUrl(file_key)) ?? null,
      })),
    );
  }

  async upload(opportunityId: number, file: Express.Multer.File | undefined) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_OPPORTUNITY_001);
    await this.pipeline.assertVisible(opportunityId);
    if (!file?.buffer) throw new VendixHttpException(ErrorCodes.UPLOAD_FILE_001);
    const original = file.originalname || 'archivo';
    const mimetype = (file.mimetype ?? '').toLowerCase();
    const extension = original.split('.').pop()?.toLowerCase() ?? '';
    if (!original.includes('.') || !ALLOWED_ATTACHMENTS[mimetype]?.includes(extension)) {
      throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_004);
    }
    const prefix = `${await this.storeBasePath(viewer.store_id)}/crm/opportunities/${opportunityId}`;
    const safe = sanitizeUploadFileName(original);
    const stamp = Date.now();
    let key: string;
    let storedMime = mimetype;
    try {
      if (mimetype.startsWith('image/')) {
        const stem = safe.replace(/\.[^.]*$/, '') || 'imagen';
        key = (await this.s3.uploadImage(file.buffer, `${prefix}/${stamp}-${stem}.webp`)).key;
        storedMime = 'image/webp';
      } else {
        key = await this.s3.uploadFile(file.buffer, `${prefix}/${stamp}-${safe}`, mimetype);
      }
    } catch (error) {
      this.logger.error(
        `Opportunity ${opportunityId} attachment upload failed: ${(error as Error).message}`,
      );
      throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001);
    }
    const created = await this.prisma.crm_opportunity_attachments.create({
      data: {
        store_id: viewer.store_id,
        opportunity_id: opportunityId,
        file_key: key,
        file_name: original.slice(0, 255),
        mime_type: storedMime,
        size_bytes: file.size ?? file.buffer.length,
        uploaded_by_user_id: viewer.user_id,
      },
      select: { id: true },
    });
    await this.touch(opportunityId);
    return (await this.list(opportunityId)).find((row) => row.id === created.id);
  }

  /** Deletes the row (audited) and then its S3 object, best effort. */
  async remove(opportunityId: number, attachmentId: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_OPPORTUNITY_001);
    await this.pipeline.assertVisible(opportunityId);
    const row = await this.prisma.crm_opportunity_attachments.findFirst({
      where: { id: attachmentId, opportunity_id: opportunityId },
      select: { id: true, file_key: true, file_name: true, mime_type: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_OPPORTUNITY_005);
    await this.prisma.crm_opportunity_attachments.deleteMany({ where: { id: row.id } });
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'DELETE',
      resource: 'crm_opportunity_attachments',
      resourceId: row.id,
      oldValues: { opportunity_id: opportunityId, ...row },
    });
    try {
      await this.s3.deleteFile(row.file_key);
    } catch (error) {
      this.logger.warn(
        `Opportunity ${opportunityId} attachment ${row.id}: S3 delete failed: ${(error as Error).message}`,
      );
    }
    await this.touch(opportunityId);
    return { id: row.id };
  }

  /** An attachment is activity on the card ("última actividad"). */
  private async touch(opportunityId: number) {
    await this.prisma.crm_opportunities.updateMany({
      where: { id: opportunityId },
      data: { updated_at: new Date() },
    });
  }

  /** `organizations/{org}/stores/{store}`. */
  private async storeBasePath(storeId: number): Promise<string> {
    const store = await this.prisma.withoutScope().stores.findUnique({
      where: { id: storeId },
      select: { id: true, slug: true, organizations: { select: { id: true, slug: true } } },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_001);
    return this.paths.buildStorePath(store.organizations, store);
  }
}

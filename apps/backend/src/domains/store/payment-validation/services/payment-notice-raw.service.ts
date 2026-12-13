import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';

/** SES rejects inbound mail above 40 MB; nothing larger can be in the bucket. */
export const NOTICE_RAW_DOWNLOAD_MAX_BYTES = 40 * 1024 * 1024;

/** Reads the raw object. Injectable for tests; production reads S3. */
export interface NoticeRawStorage {
  read(bucket: string, key: string): Promise<Buffer | null>;
}

const isMissingObject = (e: unknown) => {
  const name = (e as { name?: string })?.name ?? '';
  const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return name === 'NoSuchKey' || name === 'NotFound' || status === 404;
};

/**
 * D18 (Rafael, 2026-12-08): the original bank mail can be downloaded while it
 * exists, so the parser can be tuned in the demo with real notices. Only the
 * notice of the caller's store (scoped Prisma + explicit `store_id`), only
 * while `raw_expires_at` is in the future, only from the reception bucket the
 * receiver writes to, and every download is audited.
 */
@Injectable()
export class PaymentNoticeRawService implements OnModuleDestroy {
  private readonly logger = new Logger(PaymentNoticeRawService.name);
  private client: S3Client | null = null;
  /** Replaced in tests. */
  storage: NoticeRawStorage = { read: (bucket, key) => this.readFromS3(bucket, key) };

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  onModuleDestroy() {
    this.client?.destroy();
  }

  async download(noticeId: number): Promise<{ filename: string; contents: Buffer; expires_at: string }> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const notice = await this.prisma.bank_payment_notices.findFirst({
      where: { id: noticeId, store_id: storeId },
      select: { id: true, raw_bucket: true, raw_key: true, raw_expires_at: true },
    });
    if (!notice) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_FOUND);

    const expiresAt = notice.raw_expires_at ? new Date(notice.raw_expires_at) : null;
    // Discarded notices never keep a pointer (D8); expired ones are gone from the bucket.
    if (!notice.raw_bucket || !notice.raw_key || !expiresAt || expiresAt.getTime() <= Date.now()) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_RAW_UNAVAILABLE);
    }
    const expectedBucket = this.config.get<string>('EMAIL_RECEPTION_RAW_BUCKET', '');
    if (!expectedBucket || notice.raw_bucket !== expectedBucket) {
      this.logger.warn(`Notice ${notice.id}: raw pointer outside the reception bucket, download refused.`);
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_RAW_UNAVAILABLE);
    }

    let contents: Buffer | null;
    try {
      contents = await this.storage.read(notice.raw_bucket, notice.raw_key);
    } catch (e) {
      if (isMissingObject(e)) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_RAW_UNAVAILABLE);
      this.logger.warn(`Notice ${notice.id}: raw mail could not be read from storage.`);
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_RAW_STORAGE_ERROR);
    }
    if (!contents) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_RAW_UNAVAILABLE);

    await this.audit.log({
      userId: RequestContextService.getUserId(),
      storeId,
      organizationId: RequestContextService.getOrganizationId(),
      action: 'payment_notice.raw_downloaded',
      resource: 'bank_payment_notices',
      resourceId: notice.id,
      metadata: { bytes: contents.length },
    });
    return { filename: `aviso-banco-${notice.id}.eml`, contents, expires_at: expiresAt.toISOString() };
  }

  private async readFromS3(bucket: string, key: string): Promise<Buffer | null> {
    if (!this.client) {
      const region = this.config.get<string>('EMAIL_RECEPTION_AWS_REGION', 'us-east-1');
      this.client = new S3Client({ region, requestHandler: { requestTimeout: 30_000, connectionTimeout: 5000 } });
    }
    const response = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!response.Body) return null;
    if ((response.ContentLength ?? 0) > NOTICE_RAW_DOWNLOAD_MAX_BYTES) return null;
    const bytes = await response.Body.transformToByteArray();
    return bytes.length > NOTICE_RAW_DOWNLOAD_MAX_BYTES ? null : Buffer.from(bytes);
  }
}

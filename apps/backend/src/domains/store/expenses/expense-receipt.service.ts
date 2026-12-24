import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../common/services/s3.service';
import {
  extractS3KeyFromUrl,
  isSafeS3Key,
} from '../../../common/helpers/s3-url.helper';
import { DocumentPagesService } from '../../../common/ai-ingest/documents/document-pages.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/** Signed links live just long enough to look at the file. */
const RECEIPT_URL_TTL_SECONDS = 300;
/** A PDF above this size is only offered as a download. */
const MAX_PREVIEW_PDF_BYTES = 25 * 1024 * 1024;
/** Small print stays readable when the person zooms in. */
const PREVIEW_MAX_SCALE = 4;

/**
 * Folders an expense receipt can live in: the upload of the expense forms and
 * the documents the person attached to Vexi/Vex. `receipt_url` is a free text
 * the client sends, so nothing outside them is ever signed.
 */
const RECEIPT_FOLDERS = '(?:receipts|ai-attachments)';
/** Where Vexi kept its documents until November 2026; those expenses still open. */
const OLD_VEXI_FOLDER = 'vexi-attachments/stores';

export type ExpenseReceiptKind = 'image' | 'pdf' | 'other';

export interface ExpenseReceiptView {
  kind: ExpenseReceiptKind;
  name: string;
  content_type: string | null;
  size_bytes: number | null;
  url: string;
  /** Signed as an attachment; null for a link outside our storage. */
  download_url: string | null;
  /** The saved receipt is a link to another site: it can only be opened. */
  external: boolean;
  expires_at: string | null;
}

export interface ExpenseReceiptPage {
  page: number;
  page_count: number;
  /** `data:image/jpeg;base64,…` */
  image: string;
}

interface StoredReceipt {
  key: string;
  name: string;
  kind: ExpenseReceiptKind;
  content_type: string | null;
  size_bytes: number | null;
}

/**
 * QUI-1369 — opens the receipt of an expense. `expenses.receipt_url` keeps the
 * storage key (or, in old rows, a signed URL already expired), never something
 * a browser can open: this turns it into a short-lived private link.
 */
@Injectable()
export class ExpenseReceiptService {
  private readonly logger = new Logger(ExpenseReceiptService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly pages: DocumentPagesService,
  ) {}

  async getReceipt(expenseId: number): Promise<ExpenseReceiptView> {
    const receipt = await this.resolve(expenseId);
    if ('external_url' in receipt) {
      return {
        kind: 'other',
        name: `Comprobante del gasto #${expenseId}`,
        content_type: null,
        size_bytes: null,
        url: receipt.external_url,
        download_url: null,
        external: true,
        expires_at: null,
      };
    }
    const [url, download_url] = await Promise.all([
      this.s3.getPresignedUrl(receipt.key, RECEIPT_URL_TTL_SECONDS),
      this.s3.getPresignedUrl(receipt.key, RECEIPT_URL_TTL_SECONDS, {
        downloadName: receipt.name,
      }),
    ]);
    return {
      kind: receipt.kind,
      name: receipt.name,
      content_type: receipt.content_type,
      size_bytes: receipt.size_bytes,
      url,
      download_url,
      external: false,
      expires_at: new Date(
        Date.now() + RECEIPT_URL_TTL_SECONDS * 1000,
      ).toISOString(),
    };
  }

  /**
   * One PDF page as an image: phones and tablets do not show an embedded PDF
   * (or only its first page), an image works on every device.
   */
  async getPage(expenseId: number, page: number): Promise<ExpenseReceiptPage> {
    const receipt = await this.resolve(expenseId);
    if ('external_url' in receipt || receipt.kind !== 'pdf') {
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_PREVIEW_001);
    }
    if ((receipt.size_bytes ?? 0) > MAX_PREVIEW_PDF_BYTES) {
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_PREVIEW_001);
    }

    let buffer: Buffer;
    try {
      buffer = await this.s3.downloadFile(receipt.key);
    } catch {
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_UNAVAILABLE_001);
    }
    try {
      const rendered = await this.pages.renderPdfPages(buffer, {
        pageRange: { from: page, to: page },
        maxPages: 1,
        maxScale: PREVIEW_MAX_SCALE,
      });
      const image = rendered.pages[0]?.data_uri;
      if (!image) throw new Error('empty page');
      return { page, page_count: rendered.page_count, image };
    } catch (error) {
      // Damaged, password-protected or a page that does not exist.
      this.logger.warn(
        `Receipt of expense #${expenseId}: page ${page} was not drawn: ${(error as Error).message}`,
      );
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_PREVIEW_001);
    }
  }

  private async resolve(
    expenseId: number,
  ): Promise<StoredReceipt | { external_url: string }> {
    // Store-scoped: an expense of another store is «not found».
    const expense = await this.prisma.expenses.findFirst({
      where: { id: expenseId },
      select: {
        id: true,
        store_id: true,
        organization_id: true,
        receipt_url: true,
      },
    });
    if (!expense) throw new VendixHttpException(ErrorCodes.EXP_FIND_001);

    const key = extractS3KeyFromUrl(
      expense.receipt_url,
      this.s3.getBucketName(),
    );
    if (!key) throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_NOT_FOUND_001);
    if (/^https?:\/\//i.test(key)) return { external_url: key };

    if (!isReceiptKeyOf(key, expense.organization_id, expense.store_id)) {
      this.logger.warn(
        `Expense #${expense.id} has a receipt outside its store; not signed`,
      );
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_NOT_FOUND_001);
    }

    let meta: Awaited<ReturnType<S3Service['headObjectMeta']>>;
    try {
      meta = await this.s3.headObjectMeta(key);
    } catch (error) {
      this.logger.error(
        `Receipt of expense #${expense.id} could not be read: ${(error as Error).message}`,
      );
      throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_UNAVAILABLE_001);
    }
    if (!meta) throw new VendixHttpException(ErrorCodes.EXP_RECEIPT_NOT_FOUND_001);

    return {
      key,
      name: receiptFileName(key, expense.id),
      kind: receiptKindOf(key, meta.contentType),
      content_type: meta.contentType,
      size_bytes: meta.contentLength,
    };
  }
}

/** Compared by ids, not slugs: a renamed store keeps its old folders (QUI-1003). */
export function isReceiptKeyOf(
  key: string,
  organizationId: number,
  storeId: number,
): boolean {
  return (
    isSafeS3Key(key) &&
    new RegExp(
      `^(?:organizations/[^/]+-${organizationId}/stores/[^/]+-${storeId}/${RECEIPT_FOLDERS}|${OLD_VEXI_FOLDER}/${storeId})/.+`,
    ).test(key)
  );
}

export function receiptKindOf(
  key: string,
  contentType: string | null,
): ExpenseReceiptKind {
  const type = (contentType ?? '').toLowerCase().split(';')[0].trim();
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf') return 'pdf';
  if (type && type !== 'application/octet-stream' && type !== 'binary/octet-stream') {
    return 'other';
  }
  if (/\.(png|jpe?g|webp|gif|heic|heif)$/i.test(key)) return 'image';
  return /\.pdf$/i.test(key) ? 'pdf' : 'other';
}

/** Name the person uploaded, without the time prefix the upload adds. */
export function receiptFileName(key: string, expenseId: number): string {
  const base = key.split('/').pop() ?? '';
  const uploaded = /^\d{13}-(.+)$/.exec(base)?.[1];
  if (uploaded) return readableName(uploaded);
  const extension = /\.[a-z0-9]+$/i.exec(base)?.[0]?.toLowerCase() ?? '';
  return `comprobante-gasto-${expenseId}${extension}`;
}

/** Uploads read the file name as latin1: «JosÃ©» is shown back as «José». */
function readableName(name: string): string {
  if (!/[\u0080-\u00ff]/.test(name) || /[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

import { memoryStorage } from 'multer';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import {
  MAX_SUPPORT_DOCUMENT_SCAN_FILES,
  MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH,
  SUPPORT_DOCUMENT_SCAN_MAX_FILE_BYTES,
  SupportDocumentScanContext,
} from './support-document-scan.types';
import type { SupportDocumentScannerService } from './support-document-scanner.service';

/** Holgura de 1: el exceso responde con un código propio y no con el de multer. */
export const SUPPORT_DOCUMENT_SCAN_UPLOAD_MAX_COUNT =
  MAX_SUPPORT_DOCUMENT_SCAN_FILES + 1;
export const SUPPORT_DOCUMENT_SCAN_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  limits: { fileSize: SUPPORT_DOCUMENT_SCAN_MAX_FILE_BYTES },
};

const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];

/**
 * Encola la lectura (kind `support_document_draft`) para tienda y plataforma.
 * Valida antes de tocar S3 o la IA; nada se crea ni se envía a la DIAN.
 */
export async function enqueueSupportDocumentScan(
  deps: {
    scanner: Pick<SupportDocumentScannerService, 'assertReady'>;
    aiScanJobs: Pick<AiScanJobService, 'enqueue'>;
  },
  files: Express.Multer.File[] | undefined,
  rawText: unknown,
  context: SupportDocumentScanContext,
): Promise<{ job_id: string }> {
  const batch = files ?? [];
  const text =
    typeof rawText === 'string'
      ? rawText.trim().slice(0, MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH) || null
      : null;
  if (!batch.length && !text) {
    throw new VendixHttpException(ErrorCodes.SUPPORT_DOCUMENT_SCAN_NO_INPUT);
  }
  if (batch.length > MAX_SUPPORT_DOCUMENT_SCAN_FILES) {
    throw new VendixHttpException(ErrorCodes.SUPPORT_DOCUMENT_SCAN_TOO_MANY_FILES);
  }
  for (const file of batch) {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      throw new VendixHttpException(
        ErrorCodes.SUPPORT_DOCUMENT_SCAN_UNSUPPORTED_TYPE,
        undefined,
        { file: file.originalname, mime_type: file.mimetype },
      );
    }
  }
  await deps.scanner.assertReady();
  return deps.aiScanJobs.enqueue('support_document_draft', batch, {
    text,
    context,
  });
}

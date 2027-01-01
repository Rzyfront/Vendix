import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';

import { environment } from '../../../../environments/environment';
import {
  AiScanJobOptions,
  AiScanJobService,
} from '../../../core/services/ai-scan-job.service';

/** Mismos topes que el servidor (`support-document-scan.types.ts`). */
export const SUPPORT_SCAN_MAX_FILES = 3;
export const SUPPORT_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const SUPPORT_SCAN_TEXT_MAX = 8000;
export const SUPPORT_SCAN_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
];

/** Rutas sin `apiUrl`. */
export const SUPPORT_SCAN_STORE_PATH = 'store/invoicing/scan-support-document/async';
export const SUPPORT_SCAN_PLATFORM_PATH =
  'super-admin/fiscal/invoicing/inbound/scan/async';

export interface SupportScanVendor {
  /** Código DIAN ('31' NIT…); `null` si no se sabe. */
  document_type: string | null;
  document_number: string | null;
  verification_digit: string | null;
  name: string | null;
  person_type: 'NATURAL' | 'JURIDICA' | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  municipality_code: string | null;
  city_name: string | null;
  department_name: string | null;
  postal_code: string | null;
  /** Proveedor de la tienda con ese mismo documento. */
  existing_supplier: { id: number; name: string } | null;
}

export interface SupportScanLine {
  description: string | null;
  quantity: number;
  /** Antes de IVA; `null` si el documento no lo dice. */
  unit_price: number | null;
  tax_rate: number;
}

/** Propuesta de la IA. El servidor no crea ni envía nada. */
export interface SupportDocumentScanResult {
  /** `false`: no se entendió nada útil; se sigue a mano. */
  readable: boolean;
  vendor: SupportScanVendor;
  document: {
    reference: string | null;
    issue_date: string | null;
    due_date: string | null;
    /** '1' contado, '2' crédito. */
    payment_form: '1' | '2' | null;
  };
  account: { code: string; name: string } | null;
  lines: SupportScanLine[];
  missing: { field: string; label: string }[];
  warnings: string[];
}

/** Lo que el panel entrega: la propuesta y los archivos de donde salió. */
export interface SupportDocumentScanOutcome {
  result: SupportDocumentScanResult;
  /** Vacío si se pegó texto o se retomó una lectura anterior. */
  files: File[];
  /** Lectura que siguió tras cerrar la ventana: sus archivos ya no están. */
  resumed?: boolean;
}

const RUT_NAME = /(^|[^a-z])rut([^a-z]|$)/i;

/**
 * El documento guarda UN archivo. Se prefiere el que no parece el RUT, que se
 * sube solo para completar los datos del proveedor.
 */
export function pickSupportFile(
  files: readonly File[],
  attachable: (file: File) => boolean,
): File | null {
  const valid = files.filter(attachable);
  return valid.find((file) => !RUT_NAME.test(file.name)) ?? valid[0] ?? null;
}

/** Aviso cuando algo de lo leído no queda guardado; vacío si no hay nada que decir. */
export function unsavedFilesNotice(
  { files, resumed }: SupportDocumentScanOutcome,
  attached: File | null,
): string {
  if (resumed) {
    return 'Retomamos una lectura anterior y su archivo no quedó adjunto. Adjúntalo abajo.';
  }
  return attached && files.length > 1
    ? `Solo se guarda un archivo como soporte: ${attached.name}. Si es otro, cámbialo abajo.`
    : '';
}

export function buildSupportScanFormData(
  files: readonly File[],
  text: string,
): FormData {
  const data = new FormData();
  for (const file of files.slice(0, SUPPORT_SCAN_MAX_FILES)) {
    data.append('files', file);
  }
  const trimmed = text.trim();
  if (trimmed) data.append('text', trimmed.slice(0, SUPPORT_SCAN_TEXT_MAX));
  return data;
}

const resumeKey = (path: string): string => `support_document_draft:${path}`;

/** QUI-1548 — lectura con IA del soporte de una compra, en tienda y plataforma. */
@Injectable({ providedIn: 'root' })
export class SupportDocumentScanService {
  private readonly jobs = inject(AiScanJobService);

  scan(
    path: string,
    files: readonly File[],
    text: string,
    opts?: Omit<AiScanJobOptions, 'resumeKey'>,
  ): Observable<SupportDocumentScanResult> {
    return this.jobs.enqueueAndWait<SupportDocumentScanResult>(
      `${environment.apiUrl}/${path}`,
      buildSupportScanFormData(files, text),
      { ...opts, resumeKey: resumeKey(path) },
    );
  }

  /** Retoma la lectura que quedó en curso al cerrar la ventana, o `null`. */
  resume(
    path: string,
    opts?: Omit<AiScanJobOptions, 'resumeKey' | 'onEnqueued'>,
  ): Observable<SupportDocumentScanResult> | null {
    return this.jobs.resume<SupportDocumentScanResult>(resumeKey(path), opts);
  }

  forget(path: string): void {
    this.jobs.forget(resumeKey(path));
  }
}

/** Contrato de `store/vendix-print` (backend: `domains/store/vendix-print`). */

/**
 * Descarga de la app para Windows. `null` mientras no esté publicada: la pantalla
 * lo dice en vez de ofrecer un botón que no lleva a ninguna parte.
 */
export const VENDIX_PRINT_DOWNLOAD_URL: string | null = null;

export const VENDIX_PRINT_PERMISSIONS = {
  READ: 'store:vendix_print:read',
  MANAGE: 'store:vendix_print:manage',
  PRINT: 'store:vendix_print:print',
} as const;

export type DirectPrintFormat =
  | 'kitchen_ticket'
  | 'pos_sale_ticket'
  | 'pos_electronic_invoice'
  | 'dispatch_ticket'
  | 'dispatch_note'
  | 'cash_session_close'
  | 'quotation'
  | 'purchase_order'
  | 'fiscal_electronic_invoice'
  | 'dispatch_route'
  | CertificateFormat;

/** Certificados de retención: los arma la pantalla y van siempre en hoja. */
export const CERTIFICATE_FORMATS = [
  'withholding_practiced',
  'withholding_suffered',
  'withholding_employee_certificate',
] as const;
export type CertificateFormat = (typeof CERTIFICATE_FORMATS)[number];
export const isCertificate = (document: string): document is CertificateFormat =>
  (CERTIFICATE_FORMATS as readonly string[]).includes(document);

/** Rollo de tickets u hoja (carta, media carta, A4). */
export type PaperKind = 'roll' | 'sheet';
/** Papel de una impresora de hojas. El tamaño exacto lo pone la plantilla. */
export const SHEET_PAPER_MM = 216;
/** El rollo más ancho; de ahí en adelante es de hojas. Igual que en el servidor. */
export const paperKindOf = (paperWidthMm: number): PaperKind =>
  paperWidthMm > 120 ? 'sheet' : 'roll';

/**
 * Documentos que arma la pantalla. Los de rollo salen por la impresora de tickets de
 * la caja; un certificado, por la suya.
 */
export type LocalPrintDocument =
  | 'pre_bill'
  | 'split_ticket'
  | 'layaway'
  | 'reservation'
  | 'refund_ticket'
  | CertificateFormat;

export type PrintJobStatus =
  | 'pending'
  | 'sent'
  | 'printed'
  | 'failed'
  | 'needs_review'
  | 'cancelled';

export interface PrintPrinter {
  id: number;
  agent_id: number;
  name: string;
  printer_key: string;
  connection: 'windows' | 'network' | 'bluetooth' | 'usb';
  paper_width_mm: number;
  /** Puntos por pulgada del cabezal. `null` = la app decide. */
  dpi: number | null;
  is_active: boolean;
  is_available: boolean;
  status_message: string | null;
}

/** Un equipo de la tienda con la app vinculada: un PC o un Android. */
export interface PrintAgent {
  id: number;
  name: string;
  app_version: string | null;
  os_version: string | null;
  last_seen_at: string | null;
  created_at: string;
  is_online: boolean;
  printers: PrintPrinter[];
}

export interface PrintRoute {
  id: number;
  format_type: DirectPrintFormat;
  kds_id: number | null;
  cash_register_id: number | null;
  kds_name: string | null;
  cash_register_name: string | null;
  printer_id: number;
  copies: number | null;
}

export interface SavePrintRoute {
  format_type: DirectPrintFormat;
  kds_id?: number;
  cash_register_id?: number;
  printer_id: number;
  /** Ausente = las copias de la plantilla. */
  copies?: number;
}

export interface PrintScope {
  id: number;
  name: string;
  /** `false` = área apagada que todavía recibe platos. */
  is_active?: boolean;
}

export interface PrintRouteScopes {
  stations: PrintScope[];
  cash_registers: PrintScope[];
  /** Papel de cada documento, según su plantilla. */
  papers?: Partial<Record<DirectPrintFormat, PaperKind>>;
}

export interface PrintJob {
  id: number;
  /** `null` = hoja de prueba. */
  format_type: DirectPrintFormat | null;
  title: string;
  copies: number;
  status: PrintJobStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  printed_at: string | null;
  /** Papel con el que se armó. Solo viene en la lista de trabajos. */
  paper?: PaperKind;
  printer: { id: number; name: string; agent_id: number; paper_width_mm: number };
}

/** Rótulos del tiquete: cuenta sin pagar y factura electrónica que aún no sale. */
export type PrintNotice = 'pre_bill' | 'fe_pending';

export interface SendPrint {
  format_type: DirectPrintFormat;
  document_id: string;
  trigger: 'auto' | 'manual';
  /** Uno por pulsación; un reenvío lo repite para no imprimir dos veces. */
  request_id?: string;
  notices?: PrintNotice[];
}

export interface SendLocalPrint {
  document: LocalPrintDocument;
  document_id: string;
  title: string;
  html: string;
  copies: number;
  width_mm: number;
  printable_width_mm: number;
  content_width_mm: number;
  request_id: string;
  order_id?: number;
}

export interface SentPrint {
  /** Salen directo en su impresora. */
  jobs: PrintJob[];
  /** Hojas sin impresora: van con el cuadro del navegador, como siempre. */
  browser_documents: string[];
}

export interface PrintSummaryPrinter {
  id: number;
  name: string;
  paper_width_mm: number;
  agent_name: string;
  is_available: boolean;
  is_online: boolean;
}

export interface PrintSummary {
  direct_formats: DirectPrintFormat[];
  /** Impresiones que fallaron o hay que verificar. */
  needs_attention: number;
  /** Impresiones que esperan a un equipo desconectado. */
  waiting_offline: number;
  printers: PrintSummaryPrinter[];
}

export type PrintPanelEvent =
  | { type: 'print_job.updated'; data: { id: number } }
  | { type: 'print_agent.updated'; data: { id: number; linked?: boolean } }
  /** QUI-1484 — cambió la cola de comandas que salen solas. */
  | { type: 'kitchen_print.updated'; data: { order_id: number } }
  | { type: 'ping' };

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

/** Lo que se asigna aparte sin ser una plantilla: cuentas y precuentas; reservas y plan separé. */
export type RouteFormat = DirectPrintFormat | 'bill' | 'reservation';

/** Rollo de tickets u hoja (carta, media carta, A4). */
export type PaperKind = 'roll' | 'sheet';
/** Papel de una impresora de hojas. El tamaño exacto lo pone la plantilla. */
export const SHEET_PAPER_MM = 216;
/** El rollo más ancho; de ahí en adelante es de hojas. Igual que en el servidor. */
export const paperKindOf = (paperWidthMm: number): PaperKind =>
  paperWidthMm > 120 ? 'sheet' : 'roll';

/**
 * Documentos que arma la pantalla. Un certificado va a su impresora de hojas; los demás, a
 * la de rollo que les toque.
 */
export type LocalPrintDocument =
  | 'pre_bill'
  | 'split_ticket'
  | 'layaway'
  | 'reservation'
  | 'refund_ticket'
  | CertificateFormat;

/** Con qué documento se asigna una hoja que arma la pantalla. Igual que en el servidor. */
export const localRouteFormat = (document: LocalPrintDocument): RouteFormat => {
  if (isCertificate(document)) return document;
  if (document === 'pre_bill' || document === 'split_ticket') return 'bill';
  return document === 'refund_ticket' ? 'pos_sale_ticket' : 'reservation';
};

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
  connection: 'windows' | 'network' | 'bluetooth' | 'usb' | 'browser';
  paper_width_mm: number;
  /** Puntos por pulgada del cabezal. `null` = la app decide. */
  dpi: number | null;
  is_active: boolean;
  is_available: boolean;
  status_message: string | null;
}

/** Un equipo de la tienda que imprime: con la app (un PC o un Android), o con Vendix abierto en su navegador. */
export interface PrintAgent {
  id: number;
  name: string;
  app_version: string | null;
  os_version: string | null;
  last_seen_at: string | null;
  created_at: string;
  is_online: boolean;
  kind: 'app' | 'browser';
  /** Es este navegador. */
  is_this: boolean;
  /** «Todo»: lo que se imprima en la tienda y nadie más tenga elegido. */
  prints_all: boolean;
  /** Imprime lo que el principal no pueda. Uno por tienda. */
  is_backup: boolean;
  /** Con cuál imprime «Todo» en rollo y en hoja. `null` = la primera que sirva. */
  roll_printer_id: number | null;
  sheet_printer_id: number | null;
  /** «Desde dónde». Vacías = de todas partes. */
  only_cash_register_ids: number[];
  only_kds_ids: number[];
  only_user_ids: number[];
  printers: PrintPrinter[];
}

export type PrintAgentChanges = Partial<
  Pick<
    PrintAgent,
    | 'name'
    | 'is_backup'
    | 'roll_printer_id'
    | 'sheet_printer_id'
    | 'only_cash_register_ids'
    | 'only_kds_ids'
    | 'only_user_ids'
  >
>;

/** «Qué imprime aquí», y quién manda si otro equipo ya imprime lo mismo. */
export interface PrintCoverage {
  mode: 'all' | 'some' | 'none';
  other_all?: 'replace' | 'copy';
  other_rules?: 'replace' | 'keep';
}

export interface PrintRoute {
  id: number;
  format_type: RouteFormat;
  kds_id: number | null;
  cash_register_id: number | null;
  kds_name: string | null;
  cash_register_name: string | null;
  printer_id: number;
  /** Las que además sacan una copia. */
  copy_printer_ids: number[];
  copies: number | null;
}

/** Un documento en una impresora: para todos, o solo en un área o caja. */
export interface ReleasePrintRoute {
  format_type: RouteFormat;
  kds_id?: number;
  cash_register_id?: number;
  printer_id: number;
}

export interface SavePrintRoute extends ReleasePrintRoute {
  /** Se suma a las que ya lo imprimen, en vez de reemplazarlas. */
  copy?: boolean;
  replaces_printer_id?: number;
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
  papers?: Partial<Record<RouteFormat, PaperKind>>;
}

/** Una línea de «Qué sale y dónde». Sin área ni caja = todas. */
export interface PrintOverviewRow {
  format_type: RouteFormat;
  kds_id: number | null;
  cash_register_id: number | null;
  scope_name: string | null;
  source: 'rule' | 'choice' | 'all' | 'register' | 'backup' | 'browser';
  places: {
    printer_id: number;
    printer_name: string;
    agent_id: number;
    agent_name: string;
    is_ready: boolean;
    only_some_people: boolean;
  }[];
  backup: { printer_name: string; agent_name: string } | null;
  /** `auto_only`: sale la comanda automática; la que alguien imprime a mano, no. */
  issue: 'nobody' | 'paper' | 'not_ready' | 'auto_only' | null;
}

/** Una hoja que este navegador, como equipo que imprime, tiene que sacar. */
export interface ClaimedPrintJob {
  id: number;
  claim_id: string;
  copies: number;
  html: string | null;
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
  direct_formats: RouteFormat[];
  /** Este navegador, si es un equipo que imprime. */
  this_agent: { id: number; name: string } | null;
  /** Impresiones que fallaron o hay que verificar. */
  needs_attention: number;
  /** Impresiones que esperan a un equipo desconectado. */
  waiting_offline: number;
  printers: PrintSummaryPrinter[];
}

export type PrintPanelEvent =
  | { type: 'print_job.updated'; data: Pick<PrintJob, 'id' | 'status' | 'printer'> }
  | { type: 'print_agent.updated'; data: { id: number; linked?: boolean } }
  /** QUI-1484 — cambió la cola de comandas que salen solas. */
  | { type: 'kitchen_print.updated'; data: { order_id: number } }
  | { type: 'ping' };

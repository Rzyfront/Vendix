import { print_format_type_enum } from '@prisma/client';

export const VENDIX_PRINT_PERMISSIONS = {
  READ: 'store:vendix_print:read',
  MANAGE: 'store:vendix_print:manage',
  PRINT: 'store:vendix_print:print',
} as const;

/** Documentos que hoy se pueden mandar directo a una impresora. */
export const KITCHEN_FORMAT = 'kitchen_ticket' satisfies print_format_type_enum;
export const POS_FORMATS = [
  'pos_sale_ticket',
  'pos_electronic_invoice',
] as const satisfies readonly print_format_type_enum[];
/**
 * Su papel lo decide la plantilla: rollo u hoja. Salen directo solo por una
 * impresora de ese mismo papel; si no, desde el navegador.
 */
export const TEMPLATE_PAPER_FORMATS = [
  'dispatch_ticket',
  'dispatch_note',
  'cash_session_close',
  'quotation',
  'purchase_order',
  'fiscal_electronic_invoice',
  'dispatch_route',
] as const satisfies readonly print_format_type_enum[];
/** Los que arma el servidor. */
export const DIRECT_PRINT_FORMATS = [
  KITCHEN_FORMAT,
  ...POS_FORMATS,
  ...TEMPLATE_PAPER_FORMATS,
] as const;
/** Certificados de retención: siempre en hoja, y los arma la pantalla. */
export const CERTIFICATE_FORMATS = [
  'withholding_practiced',
  'withholding_suffered',
  'withholding_employee_certificate',
] as const satisfies readonly print_format_type_enum[];
export type CertificateFormat = (typeof CERTIFICATE_FORMATS)[number];
/** Todo lo que se le puede asignar a una impresora. */
export const ROUTE_FORMATS = [...DIRECT_PRINT_FORMATS, ...CERTIFICATE_FORMATS] as const;
/** Los que se asignan por caja. */
export const CASH_REGISTER_FORMATS: readonly RouteFormat[] = [
  ...POS_FORMATS,
  'cash_session_close',
  'bill',
];
/**
 * Documentos que arma la pantalla y no el servidor. Los de rollo salen por la
 * impresora de tickets de la caja y se guardan como `LOCAL_DOCUMENT_FORMAT`; los
 * certificados, por la suya y con su propio formato.
 */
export const LOCAL_PRINT_DOCUMENTS = [
  'pre_bill',
  'split_ticket',
  'layaway',
  'reservation',
  'refund_ticket',
  ...CERTIFICATE_FORMATS,
] as const;
export type LocalPrintDocument = (typeof LOCAL_PRINT_DOCUMENTS)[number];
export const LOCAL_DOCUMENT_FORMAT = 'pos_sale_ticket' satisfies print_format_type_enum;
export const LOCAL_DOCUMENT_MAX_CHARS = 2_000_000;
/** Uno de estos abre hoy un ticket o una factura: los mismos de `POST print-formats/render`. */
export const POS_DOCUMENT_PERMISSIONS = [
  'store:pos:access',
  'store:orders:read',
  'store:settings:read',
  'invoicing:read',
] as const;
/** El mismo que pide `GET withholding-tax/certificates/*`. */
export const CERTIFICATE_PERMISSION = 'withholding:read';
export type DirectPrintFormat = (typeof ROUTE_FORMATS)[number];

/**
 * QUI-1494 — lo que se asigna aparte sin ser una plantilla: `bill`, cuentas y
 * precuentas; `reservation`, reservas y plan separé. Sin regla propia ni equipo en
 * «Todo» siguen a los tickets, como antes de poder elegirlas.
 */
export const SHEET_ROUTE_FORMATS = ['bill', 'reservation'] as const;
export type SheetRouteFormat = (typeof SHEET_ROUTE_FORMATS)[number];
export type RouteFormat = DirectPrintFormat | SheetRouteFormat;
export const ALL_ROUTE_FORMATS = [...ROUTE_FORMATS, ...SHEET_ROUTE_FORMATS] as const;
export const isSheetRoute = (format: string): format is SheetRouteFormat =>
  (SHEET_ROUTE_FORMATS as readonly string[]).includes(format);

/** Con qué regla se busca una hoja que arma la pantalla. */
export const localRouteFormat = (document: LocalPrintDocument): RouteFormat => {
  if (isCertificate(document)) return document;
  if (document === 'pre_bill' || document === 'split_ticket') return 'bill';
  return document === 'refund_ticket' ? LOCAL_DOCUMENT_FORMAT : 'reservation';
};

/** Cambió qué imprime algún equipo de la tienda: `{ store_id }`. */
export const PRINT_CHOICES_EVENT = 'vendix_print.choices_changed';

/** Clase de equipo: la app instalada, o Vendix abierto en su navegador. */
export const APP_AGENT = 'app';
export const BROWSER_AGENT = 'browser';
/** Las dos impresoras de un equipo con navegador: Chrome no dice cuáles tiene. */
export const BROWSER_PRINTERS = [
  { printer_key: 'rollo', name: 'Tickets', paper_width_mm: 80 },
  { printer_key: 'hojas', name: 'Hojas', paper_width_mm: 216 },
] as const;

export const isCertificate = (document: string | null): document is CertificateFormat =>
  (CERTIFICATE_FORMATS as readonly (string | null)[]).includes(document);

/** Rótulos del tiquete: cuenta sin pagar y factura electrónica que aún no sale. */
export const PRINT_NOTICES = ['pre_bill', 'fe_pending'] as const;
export type PrintNotice = (typeof PRINT_NOTICES)[number];

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Vida del código de vinculación. */
export const PAIRING_CODE_TTL_SECONDS = 10 * 60;
/** Cada cuánto debe reportarse la app, y desde cuándo se da por desconectada. */
export const AGENT_HEARTBEAT_SECONDS = 45;
export const AGENT_OFFLINE_AFTER_MS = 2 * MINUTE;
/** No escribir `last_seen_at` en cada petición. */
export const AGENT_SEEN_THROTTLE_MS = 20 * SECOND;
/** Reserva desde que la app recibe el trabajo hasta que avisa que empieza. */
export const CLAIM_LEASE_MS = 60 * SECOND;
/** Reserva mientras imprime. Vencida sin respuesta: «por verificar». */
export const PRINTING_LEASE_MS = 3 * MINUTE;
/** Una impresora de hojas saca el documento página por página. */
export const SHEET_PRINTING_LEASE_MS = 10 * MINUTE;
/** Un trabajo más viejo que esto no sale solo: pide confirmación. */
export const JOB_TTL_MS = 30 * MINUTE;
export const CLAIM_MAX_JOBS = 10;
/**
 * Las imágenes van con enlaces que duran al menos 12 h (se firman por 24 y se
 * reutilizan hasta 12). Al reintentar algo más viejo se vuelve a armar.
 */
export const JOB_IMAGES_FRESH_MS = 11 * 60 * MINUTE;

/** Una falla sin resolver se cierra (y se borra el documento) a los 7 días. */
export const UNRESOLVED_JOB_RETENTION_DAYS = 7;
export const FINISHED_JOB_RETENTION_DAYS = 30;
/** Una hoja entregada al navegador se guarda este tiempo por si se perdió la respuesta. */
export const BROWSER_SHEET_RETENTION_DAYS = 1;

/** Por qué un trabajo falló o pide decisión (`print_jobs.error_code`). */
export const PRINT_JOB_REASONS = {
  UNCONFIRMED: 'unconfirmed',
  STALE: 'stale',
  AGENT_REVOKED: 'agent_revoked',
  PRINTER_DISABLED: 'printer_disabled',
  PAPER_CHANGED: 'paper_changed',
  PRINTER_ERROR: 'printer_error',
  ABANDONED: 'abandoned',
} as const;

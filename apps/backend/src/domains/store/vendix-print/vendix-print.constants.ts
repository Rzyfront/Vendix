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
export const DIRECT_PRINT_FORMATS = [KITCHEN_FORMAT, ...POS_FORMATS] as const;
export type DirectPrintFormat = (typeof DIRECT_PRINT_FORMATS)[number];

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
/** Un trabajo más viejo que esto no sale solo: pide confirmación. */
export const JOB_TTL_MS = 30 * MINUTE;
export const CLAIM_MAX_JOBS = 10;

/** Una falla sin resolver se cierra (y se borra el documento) a los 7 días. */
export const UNRESOLVED_JOB_RETENTION_DAYS = 7;
export const FINISHED_JOB_RETENTION_DAYS = 30;

/** Por qué un trabajo falló o pide decisión (`print_jobs.error_code`). */
export const PRINT_JOB_REASONS = {
  UNCONFIRMED: 'unconfirmed',
  STALE: 'stale',
  AGENT_REVOKED: 'agent_revoked',
  PRINTER_DISABLED: 'printer_disabled',
  PRINTER_ERROR: 'printer_error',
  ABANDONED: 'abandoned',
} as const;

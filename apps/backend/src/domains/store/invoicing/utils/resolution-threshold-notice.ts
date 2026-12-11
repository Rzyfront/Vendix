/**
 * R4a · Contrato del aviso de umbral de una resolución (rango bajo o
 * vencimiento). Archivo sin dependencias para que el listener de
 * notificaciones no cargue el generador.
 */
/** Evento que escucha `OperationalNoticesListener`. */
export const RESOLUTION_THRESHOLD_EVENT = 'invoice_resolution.threshold_crossed';

export interface ResolutionThresholdNotice {
  kind: 'low_range' | 'expiring';
  /** Llave de deduplicación: un aviso por (resolución, umbral). */
  threshold_key: string;
  store_id: number | null;
  resolution_id: number;
  document_type: string;
  prefix: string | null;
  resolution_number: string | null;
  range_from: number;
  range_to: number;
  remaining: number;
  percent_remaining: number;
  valid_to: string;
  days_left: number;
  next: { resolution_id: number; prefix: string | null; resolution_number: string | null } | null;
}

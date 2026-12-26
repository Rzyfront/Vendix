import { FiscalDocumentFinding } from '../validators/fiscal-document.validator';
import type { EmitReadinessFinding } from '../invoice-flow/emit-readiness.contract';

/**
 * Estado fiscal de una venta de mostrador, tal como lo pinta el POS.
 *
 * Es un estado DERIVADO: no hay columna que lo guarde. Se recompone leyendo la
 * factura, su `transmission_status` y la cola de reintentos, porque cada uno de
 * esos tres ya es la verdad de su propia parte y copiarlos a un cuarto sitio
 * sólo crearía una versión que se desincroniza.
 *
 * Los cinco valores son los cinco desenlaces que el cajero necesita distinguir,
 * y ni uno más:
 *
 * - `not_applicable` — esta tienda no emite electrónicamente (área fiscal
 *   inactiva o habilitación DIAN sin terminar). No hay nada que esperar.
 * - `pending`  — el documento está en camino: se está armando, se está
 *   transmitiendo, o la cola lo reintentará. NO exige nada del cajero.
 * - `issued`   — la DIAN lo aceptó. Hay CUFE.
 * - `contingency` — la DIAN no estaba disponible; el documento se expidió bajo
 *   contingencia (Anexo §12.2, tipo 04), es entregable al cliente, y el emisor
 *   debe transmitirlo dentro de 48 h. Tampoco exige nada del cajero.
 * - `failed`   — el documento NO se emitió y NO se va a arreglar solo: le falta
 *   un dato o lo rechazó la DIAN. Es el único estado que pide intervención.
 */
export type PosFiscalState =
  | 'not_applicable'
  | 'pending'
  | 'issued'
  | 'contingency'
  | 'failed';

export interface PosFiscalStatus {
  order_id: number;
  state: PosFiscalState;
  /** Por qué está en ese estado, en español y ya redactado para mostrarse. */
  message: string;
  invoice_id: number | null;
  invoice_number: string | null;
  /** Estado del documento en la máquina de estados fiscal (`draft`, `sent`…). */
  invoice_status: string | null;
  cufe: string | null;
  pdf_url: string | null;
  /**
   * Qué le falta al documento cuando `state === 'failed'` por prevalidación.
   * Sale del validador único (`fiscal-document.validator.ts` /
   * `customer-fiscal-identity.validator.ts`), así que trae `problem` y `fix`:
   * qué está mal y dónde se corrige. Vacío en cualquier otro estado.
   */
  blockers: FiscalDocumentFinding[];
  /**
   * Mismos hallazgos que la factura manual (`emit-readiness`), sólo los
   * blockers, con `target`/`cta` cuando el veredicto los trae. Ausente si no
   * hay nada que corregir.
   */
  requirements?: EmitReadinessFinding[];
  /** Intento actual de la cola de reintentos, cuando hay uno vivo. */
  retry: {
    attempts: number;
    max_attempts: number;
    next_retry_at: Date;
    last_error: string | null;
  } | null;
  /** Fecha límite de transmisión cuando el documento salió bajo contingencia. */
  contingency_deadline: Date | null;
  /**
   * Token de la solicitud de datos de facturación pendiente para este pedido.
   *
   * Es el carril de «factura nominativa pedida después»: la venta se cerró a
   * Consumidor Final y el cliente puede mandar sus datos más tarde por el
   * formulario público. El POS lo usa para imprimir/compartir el enlace.
   */
  invoice_data_token: string | null;
  /**
   * Motivo tipado de un `not_applicable` que el POS SÍ debe mostrarle al
   * cajero. `nothing_to_invoice`: todas las líneas de la venta valen $0 sin
   * impuesto, así que no hay factura electrónica que emitir ni consecutivo
   * que gastar (QUI-1161). Ausente en cualquier otro caso: un campo opcional
   * para que un cliente anterior (web o móvil) siga leyendo el estado igual.
   * `not_emitted`: la venta es facturable pero nadie está emitiendo su
   * documento (emisión automática apagada o vencida); se emite con «Factura».
   */
  reason?: 'nothing_to_invoice' | 'not_emitted';
  /**
   * Sólo con `state === 'failed'`: la factura de la orden que nació en ESTE
   * intento. Quien descarta el borrador de un intento fallido cancela ésta y
   * ninguna otra; ausente si el intento no creó ninguna.
   */
  created_invoice_id?: number;
}

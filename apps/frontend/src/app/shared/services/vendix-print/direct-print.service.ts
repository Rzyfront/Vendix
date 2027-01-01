import { Injectable, inject } from '@angular/core';
import { MonoTypeOperatorFunction, firstValueFrom, pipe, retry, throwError, timeout, timer } from 'rxjs';

import { DialogService } from '../../components/dialog/dialog.service';
import { printDestinationPreference } from './print-device';
import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';
import {
  DirectPrintFormat,
  LocalPrintDocument,
  PrintJob,
  PrintNotice,
  isCertificate,
  localRouteFormat,
} from './vendix-print.models';

const SEND_TIMEOUT_MS = 12_000;
const SEND_RETRY_DELAY_MS = 1_000;
/** Tras un envío sin respuesta, volver a tocar «Imprimir» repite el mismo envío. */
const UNRESOLVED_MS = 2 * 60_000;
/** En una masiva: tantas seguidas sin respuesta y el resto ya no se intenta. */
export const MAX_UNANSWERED_IN_A_ROW = 2;
/** Dos toques seguidos al mismo botón son la misma impresión. */
const DOUBLE_TAP_MS = 3_000;
/** En una masiva se pregunta dónde imprimir una sola vez. */
const SAME_BATCH_MS = 60_000;

const DIRECT_FORMATS: readonly string[] = [
  'kitchen_ticket',
  'pos_sale_ticket',
  'pos_electronic_invoice',
  'dispatch_ticket',
  'dispatch_note',
  'cash_session_close',
  'quotation',
  'purchase_order',
  'fiscal_electronic_invoice',
  'dispatch_route',
] satisfies DirectPrintFormat[];

export interface DirectPrintRequest {
  formatType: string;
  documentId: number | string;
  automatic: boolean;
  notices?: PrintNotice[];
  /** Calla si todo va bien; un equipo desconectado se avisa siempre. */
  quiet?: boolean;
  /**
   * Una de varias: no avisa nada, quien las manda avisa al final (`announce`). Si el
   * servidor rechaza esta, vuelve sin trabajos en vez de `null`: las demás sí van.
   */
  silent?: boolean;
  /**
   * Qué hecho pide el papel (p. ej. `dispatch:55`): dos hechos distintos del mismo
   * documento son dos hojas, aunque lleguen seguidos.
   */
  occasion?: string;
  /**
   * Identificador fijo de una salida automática: con el mismo entra una sola vez en
   * la cola, aunque la pidan otro equipo o una pantalla recargada.
   */
  onceId?: string;
}

/** Un documento que arma la pantalla, ya listo y con las medidas de su papel. */
export interface LocalPrintRequest {
  document: LocalPrintDocument;
  documentId: number | string;
  orderId?: number;
  title: string;
  html: string;
  copies: number;
  widthMm: number;
  printableWidthMm: number;
  contentWidthMm: number;
  /** Sale solo: no pregunta dónde imprimir. */
  automatic?: boolean;
}

export interface DirectPrintResult {
  jobs: PrintJob[];
  /** Hojas de áreas sin impresora: las imprime el navegador. Sin ninguna hoja, la persona cerró la pregunta. */
  browserDocuments: string[];
  /** Ya se le dijo a la persona cómo quedó el envío. */
  announced: boolean;
}

/** Nadie contestó: la hoja pudo salir. No se imprime por otro lado. */
export class PrintUnansweredError extends Error {
  constructor() {
    super('No sabemos si la impresora recibió el documento. Mira la impresora antes de volver a imprimir.');
    this.name = 'PrintUnansweredError';
  }
}

/** Lo que se le dice a la persona: si nadie contestó, que mire la impresora antes de repetir. */
export const printFailureMessage = (error: unknown, fallback: string): string =>
  error instanceof PrintUnansweredError ? error.message : fallback;

/** Sin respuesta clara: la hoja pudo quedar en la cola o no. */
export function isUnanswered(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 0 || status === 502 || status === 504;
}

/**
 * Corta si nadie contesta y repite una vez; un rechazo del servidor no se repite.
 * `retryError`: con qué error queda si también falla el segundo intento.
 */
export const patient = <T>(
  retryError: (error: unknown) => unknown = (error) => error,
): MonoTypeOperatorFunction<T> =>
  pipe(
    timeout<T>(SEND_TIMEOUT_MS),
    retry<T>({
      delay: (error: unknown, attempt: number) => {
        if (attempt > 1) return throwError(() => retryError(error));
        return isUnanswered(error) ? timer(SEND_RETRY_DELAY_MS) : throwError(() => error);
      },
    }),
  );

/**
 * Para mandar una hoja: el primer envío quedó sin respuesta y pudo entrar a la cola,
 * así que un rechazo del segundo no prueba que no vaya a salir.
 */
const patientSend = <T>(): MonoTypeOperatorFunction<T> =>
  patient<T>(() => new PrintUnansweredError());

/** Manda un documento a Vendix Print, si la tienda le puso impresora. */
@Injectable({ providedIn: 'root' })
export class DirectPrintService {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly dialog = inject(DialogService);
  private batchAnswer: { here: boolean; until: number } | null = null;
  /** Impresiones recientes: `until` = hasta cuándo volver a tocar repite la misma. */
  private readonly recent = new Map<string, { id: string; until: number }>();

  /**
   * `null` = imprimir como siempre, con el cuadro del navegador: la tienda no usa
   * Vendix Print, el documento no tiene impresora, la persona no tiene permiso o el
   * servidor rechazó el envío (nada quedó en la cola).
   *
   * Rechaza con `PrintUnansweredError` si nadie contestó, ni al repetirlo: ahí no se
   * pasa al navegador, porque la hoja pudo quedar en la cola y saldría dos veces.
   */
  async send(request: DirectPrintRequest): Promise<DirectPrintResult | null> {
    const format = request.formatType as DirectPrintFormat;
    const isBill = format === 'pos_sale_ticket' && request.notices?.includes('pre_bill');
    if (
      !DIRECT_FORMATS.includes(format) ||
      !(await this.live.printsDirect(format, ...(isBill ? (['bill'] as const) : [])))
    ) {
      return null;
    }
    // La comanda automática y la corrección salen donde está la cocina, no donde está
    // quien las causa: nadie tocó «Imprimir».
    const correction = String(request.documentId).includes(':correction:');
    if (!(format === 'kitchen_ticket' && (request.automatic || correction))) {
      const where = await this.whereToPrint(request);
      if (where !== 'point') return this.notSent(where);
    }

    const trigger = request.automatic ? 'auto' : 'manual';
    const document_id = String(request.documentId);
    const notices = request.notices ?? [];
    const key = [trigger, format, document_id, ...notices, request.occasion]
      .filter(Boolean)
      .join('|');
    // La comanda automática va sin identificador: entra una sola vez aunque la
    // pidan varias pantallas. Cada envío a cocina es un ticket nuevo.
    // Igual el tiquete automático de una remisión: sale una vez, también entre equipos.
    const once =
      request.automatic &&
      (format === 'kitchen_ticket' ||
        (format === 'dispatch_ticket' && document_id.includes(':note:')));
    const request_id = once
      ? undefined
      : ((request.automatic && request.onceId) || this.requestId(key));
    const sent = await this.deliver(key, () =>
      firstValueFrom(
        this.api
          .send({
            format_type: format,
            document_id,
            trigger,
            ...(request_id && { request_id }),
            ...(notices.length && { notices }),
          })
          .pipe(patientSend()),
      ),
    );
    if (!sent) {
      return request.silent
        ? { jobs: [], browserDocuments: [document_id], announced: false }
        : null;
    }
    const { jobs, browser_documents } = sent;
    if (format === 'kitchen_ticket' && browser_documents.length > 0) {
      this.live.announceMissingPrinter();
    }
    if (jobs.length === 0) {
      this.recent.delete(key);
      return null;
    }
    const announced =
      !request.silent &&
      (await this.announce(jobs, request.quiet ? null : undefined));
    return { jobs, browserDocuments: browser_documents, announced };
  }

  /**
   * Lo mismo para un documento que arma la pantalla: sale por la impresora de tickets
   * o, si es un certificado de retención, por la suya.
   * `null` = la imprime el navegador; rechaza si nadie contestó.
   */
  async sendLocal(request: LocalPrintRequest): Promise<DirectPrintResult | null> {
    const certificate = isCertificate(request.document) ? request.document : null;
    if (!(await this.live.printsDirect(localRouteFormat(request.document)))) return null;
    const where = await this.whereToPrint({ automatic: request.automatic === true });
    if (where !== 'point') return this.notSent(where);
    // La hora impresa cambia entre dos toques; lo demás del papel, no.
    const paper = request.html.replace(/\d{1,2}:\d{2}(:\d{2})?/g, '');
    const key = [request.document, request.documentId, paper].join('|');
    const request_id = this.requestId(key);
    const job = await this.deliver(key, () =>
      firstValueFrom(
        this.api
          .sendLocal({
            document: request.document,
            document_id: String(request.documentId),
            title: request.title.slice(0, 160),
            html: request.html,
            copies: request.copies,
            width_mm: request.widthMm,
            printable_width_mm: request.printableWidthMm,
            content_width_mm: request.contentWidthMm,
            request_id,
            ...(request.orderId && { order_id: request.orderId }),
          })
          .pipe(patientSend()),
      ),
    );
    if (job === undefined) return null;
    if (!job) {
      this.recent.delete(key);
      if (!certificate) this.live.announceMissingRegister();
      return null;
    }
    return { jobs: [job], browserDocuments: [], announced: await this.announce([job]) };
  }

  /**
   * Lo que este dispositivo eligió en «Mi perfil»: el equipo de la tienda (de fábrica),
   * aquí o preguntar. Lo que sale solo nunca pregunta: nadie está mirando.
   */
  private async whereToPrint({
    automatic,
    silent,
  }: Pick<DirectPrintRequest, 'automatic' | 'silent'>): Promise<'point' | 'here' | 'nowhere'> {
    const preference = printDestinationPreference();
    if (preference === 'here') return 'here';
    if (preference === 'point' || automatic) return 'point';
    const now = Date.now();
    if (!silent || !this.batchAnswer || this.batchAnswer.until < now) {
      const answer = await this.dialog.confirmChoice({
        title: '¿Dónde lo imprimimos?',
        message: 'En el equipo que eligió la tienda, o aquí con la ventana de impresión.',
        confirmText: 'En la tienda',
        cancelText: 'Aquí',
      });
      // De varias no se puede anular una sola: cerrar abre la ventana, que sí se cancela.
      if (answer === 'dismiss' && !silent) return 'nowhere';
      if (!silent) return answer === 'confirm' ? 'point' : 'here';
      this.batchAnswer = { here: answer !== 'confirm', until: 0 };
    }
    this.batchAnswer!.until = Date.now() + SAME_BATCH_MS;
    return this.batchAnswer!.here ? 'here' : 'point';
  }

  /** `null` la imprime el navegador; cerrar la pregunta no imprime en ninguna parte. */
  private notSent(where: 'here' | 'nowhere'): DirectPrintResult | null {
    return where === 'here' ? null : { jobs: [], browserDocuments: [], announced: true };
  }

  /** Dice cómo quedaron los envíos. Con `null` calla si todo va bien. */
  announce(jobs: PrintJob[], message?: string | null): Promise<boolean> {
    return this.live.announceSent(jobs, message);
  }

  /** `undefined` si el servidor lo rechazó: nada quedó en la cola. */
  private async deliver<T>(key: string, request: () => Promise<T>): Promise<T | undefined> {
    try {
      const answer = await request();
      const entry = this.recent.get(key);
      if (entry) entry.until = Date.now() + DOUBLE_TAP_MS;
      return answer;
    } catch (error) {
      // Conserva el identificador dos minutos: volver a tocar repite el mismo envío.
      if (isUnanswered(error)) {
        throw error instanceof PrintUnansweredError ? error : new PrintUnansweredError();
      }
      this.recent.delete(key);
      console.error('[DirectPrintService] Vendix Print rechazó el envío:', error);
      // 403: la persona no puede imprimir directo; para ella todo sigue como siempre.
      if ((error as { status?: unknown }).status !== 403) this.live.announceRejected();
      return undefined;
    }
  }

  private requestId(key: string): string {
    const now = Date.now();
    for (const [k, { until }] of this.recent) {
      if (now > until) this.recent.delete(k);
    }
    const id = this.recent.get(key)?.id ?? crypto.randomUUID();
    this.recent.set(key, { id, until: now + UNRESOLVED_MS });
    return id;
  }
}

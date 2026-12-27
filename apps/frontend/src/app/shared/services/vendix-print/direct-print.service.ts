import { Injectable, inject } from '@angular/core';
import { firstValueFrom, retry, throwError, timeout, timer } from 'rxjs';

import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';
import { DirectPrintFormat, PrintJob, PrintNotice } from './vendix-print.models';

const SEND_TIMEOUT_MS = 12_000;
const SEND_RETRY_DELAY_MS = 1_000;
/** Tras un envío sin respuesta, volver a tocar «Imprimir» repite el mismo envío. */
const UNRESOLVED_MS = 2 * 60_000;

const DIRECT_FORMATS: readonly string[] = [
  'kitchen_ticket',
  'pos_sale_ticket',
  'pos_electronic_invoice',
] satisfies DirectPrintFormat[];

export interface DirectPrintRequest {
  formatType: string;
  documentId: number | string;
  automatic: boolean;
  notices?: PrintNotice[];
  /** Calla si todo va bien; un equipo desconectado se avisa siempre. */
  quiet?: boolean;
}

export interface DirectPrintResult {
  jobs: PrintJob[];
  /** Hojas de áreas sin impresora: las imprime el navegador. */
  browserDocuments: string[];
  /** Ya se le dijo a la persona cómo quedó el envío. */
  announced: boolean;
}

/** Sin respuesta clara: la hoja pudo quedar en la cola o no. */
function isUnanswered(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 0 || status === 502 || status === 504;
}

/** Manda un documento a Vendix Print, si la tienda le puso impresora. */
@Injectable({ providedIn: 'root' })
export class DirectPrintService {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly unresolved = new Map<string, { id: string; at: number }>();

  /**
   * `null` = imprimir como siempre, con el cuadro del navegador: la tienda no usa
   * Vendix Print, el documento no tiene impresora, la persona no tiene permiso o el
   * servidor rechazó el envío (nada quedó en la cola).
   *
   * Rechaza si nadie contestó, ni al repetirlo: ahí no se pasa al navegador, porque
   * la hoja pudo quedar en la cola y saldría dos veces.
   */
  async send(request: DirectPrintRequest): Promise<DirectPrintResult | null> {
    const format = request.formatType as DirectPrintFormat;
    if (!DIRECT_FORMATS.includes(format) || !(await this.live.printsDirect(format))) return null;

    const trigger = request.automatic ? 'auto' : 'manual';
    const document_id = String(request.documentId);
    const key = `${trigger}|${format}|${document_id}`;
    // La comanda automática va sin identificador: entra una sola vez aunque la
    // pidan varias pantallas. Cada envío a cocina es un ticket nuevo.
    const request_id =
      request.automatic && format === 'kitchen_ticket' ? undefined : this.requestId(key);
    try {
      const { jobs, browser_documents } = await firstValueFrom(
        this.api
          .send({
            format_type: format,
            document_id,
            trigger,
            ...(request_id && { request_id }),
            ...(request.notices?.length && { notices: request.notices }),
          })
          .pipe(
            timeout(SEND_TIMEOUT_MS),
            retry({
              count: 1,
              delay: (error: unknown) =>
                isUnanswered(error) ? timer(SEND_RETRY_DELAY_MS) : throwError(() => error),
            }),
          ),
      );
      this.unresolved.delete(key);
      if (format === 'kitchen_ticket' && browser_documents.length > 0) {
        this.live.announceMissingPrinter();
      }
      if (jobs.length === 0) return null;
      const announced = await this.live.announceSent(
        jobs,
        request.quiet ? null : 'Enviado a la impresora.',
      );
      return { jobs, browserDocuments: browser_documents, announced };
    } catch (error) {
      if (isUnanswered(error)) throw error;
      this.unresolved.delete(key);
      return null;
    }
  }

  private requestId(key: string): string {
    const now = Date.now();
    for (const [k, { at }] of this.unresolved) {
      if (now - at > UNRESOLVED_MS) this.unresolved.delete(k);
    }
    const id = this.unresolved.get(key)?.id ?? crypto.randomUUID();
    this.unresolved.set(key, { id, at: now });
    return id;
  }
}

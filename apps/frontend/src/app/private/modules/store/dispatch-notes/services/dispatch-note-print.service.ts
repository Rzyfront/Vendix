import { Injectable, inject } from '@angular/core';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  DispatchNote,
  DispatchNoteStatus,
} from '../interfaces/dispatch-note.interface';
import { PRINT_FORMATS_MENU_PATH } from '../../../../../shared/constants/templates-module.constant';

/**
 * Estados que se imprimen en lote. Un borrador aún no es documento y una
 * anulada no debe circular; las confirmadas sí, porque la ruta las lleva al
 * cliente antes de entregarlas.
 */
export const BULK_PRINTABLE_DISPATCH_NOTE_STATUSES: readonly DispatchNoteStatus[] = [
  'confirmed',
  'delivered',
  'received',
  'invoiced',
];

export function isBulkPrintableDispatchNote(note: Pick<DispatchNote, 'status'>): boolean {
  return BULK_PRINTABLE_DISPATCH_NOTE_STATUSES.includes(note.status);
}

/** Lo que sale de una impresión en lote, en números de remisión. */
export interface BulkDispatchNotePrintResult {
  printed: number;
  skipped: string[];
  failed: string[];
}

@Injectable({
  providedIn: 'root',
})
export class DispatchNotePrintService {
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);

  /**
   * C.5 (R-5) — sin `fallbackRequest`: el emisor local componía dinero
   * (Subtotal/IVA/Total) sin base declarada. Si el gateway falla, se dice.
   */
  async printDispatchNote(dispatch_note: DispatchNote): Promise<void> {
    let failure: unknown;
    const result = await this.documentPrint
      .printViaGateway({
        formatType: 'dispatch_note',
        documentId: dispatch_note.id,
        title: `Remisión ${dispatch_note.dispatch_number}`,
        throwIfUnanswered: true,
      })
      .catch((error: unknown) => {
        failure = error;
        return null;
      });
    if (!result) {
      this.toast.error(
        printFailureMessage(
          failure,
          `No se pudo imprimir la remisión: reintenta; si persiste, revisa ${PRINT_FORMATS_MENU_PATH}.`,
        ),
      );
      throw new Error('print-gateway-unavailable(dispatch_note)');
    }
  }

  /**
   * Solo por Vendix Print, sin abrir el cuadro del navegador. `false` = no se envió
   * nada (sin impresora de su papel o rechazada): quien llama la muestra
   * a su manera. Si nadie contestó devuelve `true` y avisa: la hoja pudo salir.
   */
  async printDirect(dispatch_note: DispatchNote): Promise<boolean> {
    try {
      return await this.documentPrint.printDirectOnly('dispatch_note', dispatch_note.id);
    } catch (error) {
      this.toast.error(
        printFailureMessage(error, 'No se pudo imprimir la remisión. Mira la impresora antes de repetir.'),
      );
      return true;
    }
  }

  /** La guía de ruta, igual: `false` = quien llama la muestra en su visor de PDF. */
  async printRouteDirect(routeId: number): Promise<boolean> {
    try {
      return await this.documentPrint.printDirectOnly('dispatch_route', routeId);
    } catch (error) {
      this.toast.error(
        printFailureMessage(error, 'No se pudo imprimir la guía de ruta. Mira la impresora antes de repetir.'),
      );
      return true;
    }
  }

  /**
   * Imprime varias remisiones en UN diálogo, cada una con el formato
   * `dispatch_note` configurado en Print Formats (S1/S3/S4). Omite los estados
   * no imprimibles y avisa por número de remisión lo omitido y lo fallido.
   */
  async printDispatchNotes(
    notes: readonly Pick<DispatchNote, 'id' | 'dispatch_number' | 'status'>[],
  ): Promise<BulkDispatchNotePrintResult> {
    const printable = notes.filter(isBulkPrintableDispatchNote);
    const skipped = notes
      .filter((note) => !isBulkPrintableDispatchNote(note))
      .map((note) => note.dispatch_number);

    if (printable.length === 0) {
      this.toast.warning(
        'Ninguna de las remisiones seleccionadas se puede imprimir (borradores o anuladas).',
      );
      return { printed: 0, skipped, failed: [] };
    }

    const result = await this.documentPrint.printGatewayBatch({
      formatType: 'dispatch_note',
      documentIds: printable.map((note) => note.id),
      title: 'Remisiones',
    });
    if (!result) {
      this.toast.error(
        `El formato de impresión de remisiones está inactivo: actívalo en ${PRINT_FORMATS_MENU_PATH}.`,
      );
      return { printed: 0, skipped, failed: printable.map((n) => n.dispatch_number) };
    }

    const numberById = new Map(printable.map((note) => [note.id, note.dispatch_number]));
    const numbers = (ids: readonly (number | string)[]) =>
      ids.map((id) => numberById.get(Number(id)) ?? String(id));
    const unanswered = result.unansweredIds ?? [];
    const failed = numbers(result.failedIds);
    const rejected = numbers(result.failedIds.filter((id) => !unanswered.includes(id)));
    if (rejected.length > 0) {
      this.toast.error(`No se pudieron imprimir: ${rejected.join(', ')}.`);
    }
    if (unanswered.length > 0) {
      this.toast.warning(
        `No sabemos si salieron: ${numbers(unanswered).join(', ')}. Mira la impresora antes de volver a imprimirlas.`,
      );
    }
    if (skipped.length > 0) {
      this.toast.warning(`Omitidas por estado (borrador o anulada): ${skipped.join(', ')}.`);
    }
    return { printed: result.printedIds.length, skipped, failed };
  }
}

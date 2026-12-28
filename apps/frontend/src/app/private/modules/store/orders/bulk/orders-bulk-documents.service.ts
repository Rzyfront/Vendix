import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { ToastService } from '../../../../../shared/components/index';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import type { DispatchNote } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import { DispatchNotePrintService } from '../../dispatch-notes/services/dispatch-note-print.service';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import type {
  BulkOrderDocument,
  BulkOrderDocuments,
} from './orders-bulk.interface';
import { OrdersBulkService } from './orders-bulk.service';

/** Números que caben en el aviso antes de resumir con «y N más». */
const LISTED = 5;

/** «3 sin imprimir: No tiene comandas (O-1, O-2, O-3)». Vacío si no hay. */
export function describeSkippedDocuments(
  skipped: BulkOrderDocuments['skipped'],
): string {
  const byReason = new Map<string, string[]>();
  for (const { message, order_number } of skipped) {
    byReason.set(message, [...(byReason.get(message) ?? []), order_number]);
  }
  return [...byReason]
    .map(([reason, numbers]) => {
      const more = numbers.length - LISTED;
      return `${numbers.length} sin imprimir: ${reason} (${numbers
        .slice(0, LISTED)
        .join(', ')}${more > 0 ? ` y ${more} más` : ''}).`;
    })
    .join(' ');
}

/**
 * QUI-1412 — imprime en lote documentos que las órdenes ya tienen, con los
 * mismos servicios que su impresión de una en una.
 */
@Injectable({ providedIn: 'root' })
export class OrdersBulkDocumentsService {
  private readonly bulk = inject(OrdersBulkService);
  private readonly toast = inject(ToastService);
  private readonly dispatchNotes = inject(DispatchNotePrintService);
  private readonly kitchenTickets = inject(KitchenTicketPrintService);
  private readonly documentPrint = inject(DocumentPrintService);

  async print(ids: number[], document: BulkOrderDocument): Promise<void> {
    const { documents, skipped } = await firstValueFrom(
      this.bulk.documents(ids, document),
    );
    const notice = describeSkippedDocuments(skipped);
    if (notice) this.toast.warning(notice);
    if (!documents.length) return;

    switch (document) {
      case 'dispatch_note':
        await this.dispatchNotes.printDispatchNotes(
          documents.map((doc) => ({
            id: doc.id,
            dispatch_number: doc.number,
            status: doc.status as DispatchNote['status'],
          })),
        );
        return;
      case 'kitchen_ticket':
        await this.printKitchenTickets(documents);
        return;
      case 'dispatch_ticket':
        await this.printDispatchTickets(documents);
    }
  }

  /**
   * Una llamada por orden: en cocina física `printTickets` saca una sola hoja
   * por llamada, porque esa hoja ya trae la orden completa.
   */
  private async printKitchenTickets(
    documents: BulkOrderDocuments['documents'],
  ): Promise<void> {
    const byOrder = new Map<number, number[]>();
    for (const { order_id, id } of documents) {
      byOrder.set(order_id, [...(byOrder.get(order_id) ?? []), id]);
    }
    for (const ticketIds of byOrder.values()) {
      await this.kitchenTickets.printTickets(ticketIds);
    }
  }

  private async printDispatchTickets(
    documents: BulkOrderDocuments['documents'],
  ): Promise<void> {
    const result = await this.documentPrint.printGatewayBatch({
      formatType: 'dispatch_ticket',
      documentIds: documents.map((doc) => doc.id),
      title: 'Tiquetes de despacho',
    });
    if (!result) {
      this.toast.error('El formato del tiquete de despacho está inactivo.');
      return;
    }
    if (!result.failedIds.length) return;
    const numberOf = new Map(documents.map((doc) => [doc.id, doc.number]));
    const numbers = result.failedIds.map((id) => numberOf.get(Number(id)) ?? id);
    this.toast.error(
      `No confirmamos la impresión de: ${numbers.join(', ')}. Mira la impresora antes de repetir.`,
    );
  }
}

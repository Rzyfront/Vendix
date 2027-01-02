import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../dispatch-notes/utils/return-replacement.util';
import { PrintFormatsService } from '../../print-formats/services/print-formats.service';
import { printsTicketOnDispatch } from '../../settings/utils/dispatch-kitchen-policy.util';
import { PrintJobsService } from './print-jobs.service';

export interface DispatchTicketsResult {
  /**
   * Órdenes cuyo tiquete no llegó a una impresora. Ausente: salieron todos o la
   * tienda no lo pide. Vacío: falló antes de saber cuáles.
   */
  unprinted_ticket_orders?: string[];
}

/**
 * El tiquete de despacho cuando se confirma una remisión sin una pantalla que lo
 * imprima: la app de Repartos y el asistente de IA. Va tras el commit y nunca
 * falla la acción.
 */
@Injectable()
export class DispatchTicketQueueService {
  private readonly logger = new Logger(DispatchTicketQueueService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly printJobs: PrintJobsService,
    private readonly printFormats: PrintFormatsService,
  ) {}

  /**
   * Un tiquete por cada remisión recién confirmada. Solo envíos, y solo si la
   * tienda lo pide al despachar. `waiting_order_ids`: órdenes que ya van en la
   * calle con la remisión sin confirmar; su tiquete se reporta como faltante.
   */
  async printConfirmed(
    notes: ReadonlyArray<{ id: number; order_id: number }> | null | undefined,
    waiting_order_ids: readonly number[] = [],
  ): Promise<DispatchTicketsResult> {
    return this.queue([
      ...(notes ?? []).map(({ id, order_id }) => ({
        order_id,
        document_id: `${order_id}:note:${id}`,
      })),
      ...waiting_order_ids.map((order_id) => ({ order_id, document_id: null })),
    ]);
  }

  /**
   * Orden enviada sin remisión: el tiquete de la orden, con las mismas reglas.
   * Su clave de una sola vez es la orden.
   */
  async printShipped(order_id: number): Promise<DispatchTicketsResult> {
    return this.queue([{ order_id, document_id: String(order_id) }]);
  }

  /** `document_id: null` = no hay qué encolar todavía, solo avisar. */
  private async queue(
    tickets: ReadonlyArray<{ order_id: number; document_id: string | null }>,
  ): Promise<DispatchTicketsResult> {
    if (tickets.length === 0) return {};
    const unprinted: string[] = [];
    try {
      const store_id = this.requireStoreId();
      if (!(await this.storePrints(store_id))) return {};
      const orders: Array<{ id: number; order_number: string }> =
        await this.prisma.orders.findMany({
          where: {
            id: { in: tickets.map((ticket) => ticket.order_id) },
            store_id,
            delivery_type: 'home_delivery',
          },
          select: { id: true, order_number: true },
        });
      const numbers = new Map<number, string>(
        orders.map((order) => [order.id, order.order_number]),
      );
      for (const { order_id, document_id } of tickets) {
        const order_number = numbers.get(order_id);
        if (order_number === undefined) continue;
        if (document_id === null || !(await this.enqueue(document_id))) {
          unprinted.push(order_number);
        }
      }
    } catch (error) {
      return this.failed(error);
    }
    return unprinted.length > 0 ? { unprinted_ticket_orders: [...new Set(unprinted)] } : {};
  }

  /**
   * Lo mismo para remisiones recién creadas, de las que no se sabe cómo quedaron:
   * un borrador, una entrada, un traslado o una reposición anexa no llevan tiquete.
   */
  async printCreated(note_ids: readonly number[]): Promise<DispatchTicketsResult> {
    if (note_ids.length === 0) return {};
    let notes: Array<{ id: number; order_id: number | null }>;
    try {
      notes = await this.prisma.dispatch_notes.findMany({
        where: {
          id: { in: [...note_ids] },
          store_id: this.requireStoreId(),
          status: 'confirmed',
          direction: 'outbound',
          subtype: 'customer_delivery',
          order_id: { not: null },
          ...NOT_ANNEXED_REPLACEMENT_WHERE,
        },
        select: { id: true, order_id: true },
        orderBy: { id: 'asc' },
      });
    } catch (error) {
      return this.failed(error);
    }
    return this.printConfirmed(
      notes.flatMap(({ id, order_id }) => (order_id === null ? [] : [{ id, order_id }])),
    );
  }

  private async storePrints(store_id: number): Promise<boolean> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    if (!printsTicketOnDispatch(row?.settings)) return false;
    return (await this.printFormats.getStoreFormatDetail(store_id, 'dispatch_ticket')).is_active;
  }

  /** `true`: quedó en cola. Sin impresora de Vendix Print no hay por dónde sacarlo. */
  private async enqueue(document_id: string): Promise<boolean> {
    try {
      const { browser_documents } = await this.printJobs.enqueue({
        format_type: 'dispatch_ticket',
        document_id,
        trigger: 'auto',
      });
      return browser_documents.length === 0;
    } catch (error) {
      this.logger.warn(
        `Tiquete ${document_id} sin imprimir: ${(error as Error).message}`,
      );
      return false;
    }
  }

  private failed(error: unknown): DispatchTicketsResult {
    this.logger.error(
      `No se pudieron imprimir los tiquetes de despacho: ${(error as Error).message}`,
    );
    return { unprinted_ticket_orders: [] };
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }
}

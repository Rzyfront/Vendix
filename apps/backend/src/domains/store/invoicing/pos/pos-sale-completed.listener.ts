import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isValuelessOrder } from '../../orders/order-flow/order-action-policy.util';
import { PosFiscalEmissionService } from './pos-fiscal-emission.service';
import {
  POS_SALE_COMPLETED_EVENT,
  PosSaleCompletedEvent,
} from './pos-sale-completed.event';

/**
 * Dispara la emisión fiscal de una venta de mostrador YA COBRADA.
 *
 * ## Por qué un listener y no una llamada directa
 *
 * Porque el punto exacto en que la venta se desacopla de la transmisión tiene
 * que ser visible. `processPosPayment` emite el evento después del commit y
 * sigue su camino; a partir de ahí la DIAN es problema de este archivo. Nada de
 * lo que pase aquí puede volver a la respuesta del cobro, y `@OnEvent` lo
 * garantiza por construcción: el emisor no espera al oyente.
 *
 * ## Contexto de tenant explícito
 *
 * El evento trae organización, tienda y usuario, y aquí se abre un contexto
 * AISLADO con ellos (`runIsolated`, no `run`: nunca se escribe el estático que
 * otro ejecutor fuera del ALS podría adoptar). No se confía en el contexto del
 * request porque esta continuación puede sobrevivir a la respuesta HTTP, y un
 * `store_id` que se evapora a mitad de camino produce un `Forbidden` de Prisma
 * imposible de rastrear.
 *
 * Se conserva el `user_id` —a diferencia de `StoreContextRunner`, que no lo
 * tiene— porque el documento debe quedar atribuido al cajero que cerró la venta
 * (`invoices.created_by_user_id`), igual que si lo hubiera emitido a mano.
 *
 * ## Nunca lanza
 *
 * `@OnEvent` descarta los errores del oyente por defecto, pero eso no es una
 * estrategia: aquí se capturan y se registran, porque un fallo silencioso en la
 * emisión de una venta real es exactamente lo que nadie se entera hasta la
 * declaración del mes siguiente.
 */
@Injectable()
export class PosSaleCompletedListener {
  private readonly logger = new Logger(PosSaleCompletedListener.name);

  /**
   * Pedidos con una emisión EN CURSO en este proceso. Desde que el flujo de
   * orden (`flow/pay`, `confirmPayment`) también emite este evento, un doble
   * clic o un reintento puede entregar dos eventos del mismo pedido casi a la
   * vez. `PosFiscalEmissionService` reusa la factura existente, pero ese
   * chequeo (`findLatestSalesInvoice` → `createFromOrder`) no es atómico:
   * dos corridas simultáneas verían «sin factura» y crearían dos documentos.
   * Se colapsan aquí; una vez terminada la primera, un evento posterior pasa y
   * el servicio reusa el documento ya creado.
   */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly emission: PosFiscalEmissionService,
    // QUI-1160: lee los montos para no facturar una venta sin valor. Opcional para
    // los specs que solo prueban la emisión.
    @Optional() private readonly prisma?: StorePrismaService,
  ) {}

  @OnEvent(POS_SALE_COMPLETED_EVENT)
  async handlePosSaleCompleted(event: PosSaleCompletedEvent): Promise<void> {
    // La tienda decide si el documento sale solo. Con `auto_emit` apagado la
    // venta queda igualmente disponible para emitir bajo demanda desde el POS:
    // no se pierde nada, sólo no se hace automáticamente.
    if (!event.auto_emit) return;

    const key = `${event.store_id}:${event.order_id}`;
    if (this.inFlight.has(key)) {
      this.logger.log(
        `POS: emisión del pedido #${event.order_id} ya en curso; se descarta el evento duplicado.`,
      );
      return;
    }
    this.inFlight.add(key);

    try {
      const status = await RequestContextService.runIsolated(
        {
          user_id: event.user_id,
          organization_id: event.organization_id,
          store_id: event.store_id,
          is_super_admin: false,
          is_owner: false,
        },
        async () => {
          // QUI-1160: una venta sin valor (servicio «Sin costo») no genera
          // factura electrónica. El cupón del 100 % no se descarta aquí (trae subtotal y
          // descuento), pero QUI-1161 rechaza la factura si todo queda en $0.
          if (await this.isValuelessSale(event.order_id)) return null;
          let result: Awaited<
            ReturnType<PosFiscalEmissionService['emitForOrder']>
          >;
          try {
            result = await this.emission.emitForOrder(event.order_id);
          } catch (error) {
            // Igual que `autoSendOrderInvoice`: cualquier error del envío
            // automático deja el banner. Dentro del contexto aislado: la
            // escritura necesita la tienda del evento.
            await this.emission.markAutoSendFailedAlert(event.order_id);
            throw error;
          }
          // Sólo la emisión AUTOMÁTICA marca el banner; `emitForOrder` ya lo
          // limpió si el documento quedó aceptado.
          await this.emission.markAutoSendFailedAlert(event.order_id, result);
          return result;
        },
      );

      if (status === null) {
        this.logger.log(
          `POS: la venta ${event.order_number ?? `#${event.order_id}`} es sin costo ($0); no genera factura electrónica.`,
        );
        return;
      }

      if (status.state === 'failed') {
        this.logger.error(
          `POS: la venta ${event.order_number ?? `#${event.order_id}`} quedó sin documento fiscal. Pedido: /admin/orders/${event.order_id}. Motivo: ${status.message}`,
        );
        return;
      }

      this.logger.log(
        `POS: venta ${event.order_number ?? `#${event.order_id}`} → estado fiscal '${status.state}'` +
          (status.invoice_number ? ` (${status.invoice_number})` : ''),
      );
    } catch (error) {
      // Última línea de defensa. La venta ya está cobrada y confirmada: nada de
      // lo que ocurra acá puede tumbar el proceso ni revertir el cobro.
      this.logger.error(
        `POS: la emisión fiscal del pedido #${event.order_id} falló de forma inesperada: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Fail-open: si no se puede leer el total, se emite como siempre. */
  private async isValuelessSale(order_id: number): Promise<boolean> {
    if (!this.prisma) return false;
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: {
          grand_total: true,
          subtotal_amount: true,
          discount_amount: true,
        },
      });
      return !!order && isValuelessOrder(order);
    } catch {
      return false;
    }
  }
}

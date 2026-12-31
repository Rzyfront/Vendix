import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, switchMap } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../shared/components/index';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { RepartosService } from '../../../store-delivery/services/repartos.service';
import type { DispatchMethod } from '../components/dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import type { Order } from '../interfaces/order.interface';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import {
  deliverDishesPolicy,
  dispatchBlockFromError,
  dispatchBlockFromOrder,
  dispatchDishesNotice,
  type DispatchBlock,
} from '../utils/dispatch-dishes.util';
import {
  deliverWholeOrder,
  DRAFT_NOTE_SAVED,
  injectOrderDispatchMethods,
  noDispatchMethodMessage,
  presetDispatchMethod,
} from '../utils/order-dispatch.util';
import type { DispatchNote } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import {
  StoreOrdersService,
  type CreateAddressPayload,
  type UpdateAddressPayload,
} from './store-orders.service';

/** Lo que pone cada pantalla que despacha: el POS o el listado de órdenes. */
export interface OrderDispatchFlowHost {
  orderId: () => string | null;
  /** El despacho terminó bien. */
  completed: () => void;
  /** Remisión creada; sin este gancho el flujo avisa y termina. */
  noteGenerated?: (note: Pick<DispatchNote, 'id' | 'status'>) => void;
  /** Falló la entrega completa; sin este gancho se avisa el mensaje. */
  deliveryFailed?: (error: unknown) => void;
  /** La orden acaba de recibir su dirección de entrega. */
  addressAssigned?: () => void;
}

/**
 * Flujo de despacho de una orden (QUI-844, QUI-1460): elegir la forma, pedir
 * domiciliario o dirección y ejecutarla. Las ventanas las pinta la pantalla.
 * Se provee por componente: cada uno tiene su propio flujo.
 */
@Injectable()
export class OrderDispatchFlowService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly toastService = inject(ToastService);
  private readonly repartosService = inject(RepartosService);
  private readonly dispatchNotesService = inject(DispatchNotesService);
  private readonly storeOrdersService = inject(StoreOrdersService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);

  /** La pantalla ya se cerró: el despacho y su tiquete terminan igual, sin avisarle a ella. */
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  private host: OrderDispatchFlowHost = { orderId: () => null, completed: () => undefined };

  connect(host: OrderDispatchFlowHost): this {
    this.host = host;
    return this;
  }

  private get orderId(): string | null {
    return this.host.orderId();
  }

  /** Hay un despacho en curso: bloquea el doble toque. */
  readonly dispatching = signal(false);
  /** Ventana para elegir la forma de despacho (QUI-844). */
  readonly showDispatchSelector = signal(false);
  /**
   * El flujo está abierto o ejecutándose (vía directa sin modal:
   * pool/entrega).
   */
  readonly isDispatchFlowOpen = computed(
    () =>
      this.showDispatchSelector() ||
      this.showCourierNameModal() ||
      this.showDispatchModal() ||
      this.showShippingAddressModal() ||
      this.dispatchBlock() !== null ||
      this.dispatching(),
  );
  /** «Aún no se puede despachar»: qué platos faltan en cocina. */
  readonly dispatchBlock = signal<DispatchBlock | null>(null);
  /** La orden de «Entrega completa»: para el número, el aviso de platos y el tiquete. */
  private readonly deliveryOrder = signal<Order | null>(null);
  readonly deliveryOrderNumber = computed(() => this.deliveryOrder()?.order_number ?? '');
  /** Qué pasará con los platos y el tiquete al confirmar. */
  readonly deliveryNotice = computed(() => {
    const order = this.deliveryOrder();
    return dispatchDishesNotice(
      order,
      this.dishesPolicy(),
      this.dispatchTicketPrint.printsOnDispatch(order),
    );
  });
  private readonly dishesPolicy = computed(() =>
    deliverDishesPolicy(this.settingsFacade.settings()),
  );
  /** Nombre del domiciliario para "Entrega completa". */
  readonly showCourierNameModal = signal(false);
  /** Wizard de remisión con ruta ("Crear remisión con ruta de despacho"). */
  readonly showDispatchModal = signal(false);
  /** Formas de despacho activas en la tienda que además puede usar esta persona. */
  readonly enabledDispatchMethods = injectOrderDispatchMethods();

  /**
   * "Despachar" (solo ventas con envío): abre el selector con los métodos
   * habilitados (QUI-844). Con uno solo activo, o con el predeterminado de la
   * tienda, se ejecuta directo sin modal.
   */
  dispatchOrder(enabled: DispatchMethod[] = this.enabledDispatchMethods()): void {
    if (!this.orderId || this.dispatching()) return;
    const preset = presetDispatchMethod(enabled, this.settingsFacade.dispatch());
    if (preset) {
      this.onDispatchMethodSelected(preset);
      return;
    }
    if (enabled.length === 0) {
      this.toastService.warning(noDispatchMethodMessage(this.settingsFacade.dispatch()));
      return;
    }
    this.showDispatchSelector.set(true);
  }

  /**
   * Orden completa con relaciones (`order_items`, dirección de envío) para el
   * wizard: sin ellas la rechazaría como "sin dirección / sin items
   * despachables".
   */
  readonly fullDispatchOrder = signal<any>(null);
  /** Modal de dirección de envío (crear/editar) dentro del flujo. */
  readonly showShippingAddressModal = signal(false);
  readonly savingShippingAddress = signal(false);
  readonly editingAddressId = signal<number | null>(null);
  readonly editingInitialAddress = signal<any>(null);

  /** Enruta el método elegido a su flujo (misma matriz que order-details). */
  onDispatchMethodSelected(method: DispatchMethod): void {
    this.showDispatchSelector.set(false);
    switch (method) {
      case 'with-note':
        this.openDispatchWizard();
        break;
      case 'direct':
        this.loadDeliveryOrder();
        this.showCourierNameModal.set(true);
        break;
      case 'to-dispatch':
        this.publishOrderToPool();
        break;
      default: {
        const _exhaustive: never = method;
        return _exhaustive;
      }
    }
  }

  /** "Enviar a despacho": publica al pool (idempotente). */
  private publishOrderToPool(): void {
    const orderId = this.orderId;
    if (!orderId || this.dispatching()) return;
    const known = this.fullDispatchOrder() as Order | null;
    this.dispatching.set(true);
    // Sin `takeUntilDestroyed`: salir de la pantalla no debe dejarla sin tiquete.
    this.repartosService
      .publishToPool(Number(orderId))
      .subscribe({
        next: (res) => {
          this.dispatching.set(false);
          // Idempotente: si ya estaba publicada se dice así, no "enviada".
          if (res?.already_pooled) {
            this.toastService.info(
              'La orden ya estaba en el pool de despacho, esperando repartidor',
            );
          } else {
            this.toastService.success('Orden enviada a despacho');
          }
          if (res?.dispatch_note_id) {
            void this.dispatchTicketPrint.printOnDispatch({
              orderId,
              noteId: res.dispatch_note_id,
              order:
                known && String(known.id) === orderId ? known : () => this.fetchOrder(orderId),
            });
          }
          if (!this.destroyed) this.host.completed();
        },
        error: (err: any) => {
          this.dispatching.set(false);
          if (!this.destroyed && this.showKitchenBlock(err)) return;
          this.toastService.error(
            err?.message || 'No se pudo enviar la orden a despacho',
          );
        },
      });
  }

  /** Confirm del modal de domiciliario: corre la entrega completa. */
  onCourierNameConfirmed(name: string): void {
    this.showCourierNameModal.set(false);
    void this.directFullDelivery(name);
  }

  /** Cancel del modal de domiciliario: aborta sin crear nada. */
  onCourierNameClosed(): void {
    this.showCourierNameModal.set(false);
  }

  private fetchOrder(orderId: string): Promise<Order> {
    return firstValueFrom(this.storeOrdersService.getOrderById(orderId));
  }

  /** En segundo plano: la ventana abre de una vez y el aviso llega con la orden. */
  private loadDeliveryOrder(): void {
    const orderId = this.orderId;
    const known = this.fullDispatchOrder() as Order | null;
    this.deliveryOrder.set(known && String(known.id) === orderId ? known : null);
    if (!orderId || this.deliveryOrder()) return;
    this.fetchOrder(orderId).then(
      (order) => {
        if (this.orderId === orderId) this.deliveryOrder.set(order);
      },
      // Sin la orden solo falta el aviso: el servidor decide si se despacha.
      () => undefined,
    );
  }

  /** La orden ya cargada dice que la cocina no deja: muestra qué plato falta. */
  showOrderKitchenBlock(order: Order, isRestaurant: boolean): boolean {
    const block = dispatchBlockFromOrder(order, this.dishesPolicy(), isRestaurant);
    if (block) this.dispatchBlock.set(block);
    return block !== null;
  }

  /** `true`: la cocina no deja despachar y ya se está mostrando qué falta. */
  private showKitchenBlock(error: unknown): boolean {
    const order = this.deliveryOrder() ?? (this.fullDispatchOrder() as Order | null);
    const block = dispatchBlockFromError(
      error,
      order && String(order.id) === this.orderId ? order : null,
      this.dishesPolicy(),
    );
    if (block) this.dispatchBlock.set(block);
    return block !== null;
  }

  /** "Entrega completa". Ante un fallo no queda nada a medias: se avisa y se aborta. */
  private async directFullDelivery(courierName: string): Promise<void> {
    const orderId = this.orderId;
    if (!orderId || this.dispatching()) return;
    this.dispatching.set(true);
    const loaded = this.deliveryOrder();
    const order = loaded && String(loaded.id) === orderId ? loaded : null;
    try {
      const note = await deliverWholeOrder(
        this.dispatchNotesService,
        Number(orderId),
        courierName,
      );
      this.toastService.success(
        order?.order_number ? `Orden #${order.order_number} entregada` : 'Orden entregada',
      );
      // Reintento de una entrega cuya respuesta se perdió: su tiquete aún no salió.
      if (!note.already_dispatched || !this.dispatchTicketPrint.dispatchTicketPrinted(orderId)) {
        // Sin esperar: la impresora no detiene ni deshace el despacho.
        void this.dispatchTicketPrint.printOnDispatch({
          orderId,
          noteId: note.id,
          courierName,
          order: order ?? (() => this.fetchOrder(orderId)),
        });
      }
      if (!this.destroyed) this.host.completed();
    } catch (err: any) {
      if (!this.destroyed && this.showKitchenBlock(err)) return;
      if (this.host.deliveryFailed) {
        this.host.deliveryFailed(err);
        return;
      }
      this.toastService.error(
        err?.error?.message ||
          err?.message ||
          'No se pudo completar la entrega directa',
      );
    } finally {
      this.dispatching.set(false);
    }
  }

  /**
   * Remisión generada desde el wizard: avisa y termina, o sigue el anfitrión.
   * Un borrador todavía no despacha nada: su tiquete sale al confirmarlo.
   */
  onDispatchGenerated(note: Pick<DispatchNote, 'id' | 'status'>): void {
    this.showDispatchModal.set(false);
    const order = this.fullDispatchOrder() as Order | null;
    const draft = note.status === 'draft';
    if (order && !draft) {
      void this.dispatchTicketPrint.printOnDispatch({
        orderId: order.id,
        noteId: note.id,
        order,
      });
    }
    if (this.host.noteGenerated) {
      this.host.noteGenerated(note);
      return;
    }
    this.toastService.success(draft ? DRAFT_NOTE_SAVED : 'Remisión generada');
    this.host.completed();
  }

  /**
   * "Crear remisión": carga la orden completa y abre el wizard. Sin las
   * relaciones el wizard no puede validar dirección ni items.
   */
  private openDispatchWizard(): void {
    const orderId = this.orderId;
    if (!orderId || this.dispatching()) return;
    this.dispatching.set(true);
    this.storeOrdersService
      .getOrderById(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order: any) => {
          this.dispatching.set(false);
          const data = order && typeof order === 'object' && 'success' in order
            ? (order.data ?? order)
            : order;
          if (!data) {
            this.toastService.error('No se pudo cargar la orden para despachar');
            return;
          }
          this.fullDispatchOrder.set(data);
          this.showDispatchModal.set(true);
        },
        error: (err: any) => {
          this.dispatching.set(false);
          this.toastService.error(
            err?.message || 'No se pudo cargar la orden para despachar',
          );
        },
      });
  }

  /** El wizard pidió dirección: abre el modal de captura en modo crear. */
  onDispatchNeedsAddress(): void {
    if (!this.fullDispatchOrder()) return;
    this.editingAddressId.set(null);
    this.editingInitialAddress.set(null);
    this.showShippingAddressModal.set(true);
  }

  /** Guarda la edición de la dirección y refresca la orden del wizard. */
  onDispatchAddressEdit(event: { addressId: number; payload: UpdateAddressPayload }): void {
    if (this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.storeOrdersService
      .updateAddress(event.addressId, event.payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.refreshDispatchOrder();
          this.toastService.success('Dirección de entrega actualizada');
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          this.toastService.error(
            err instanceof Error ? err.message : 'No se pudo actualizar la dirección',
          );
        },
      });
  }

  /** Crea la dirección, la asigna a la orden y refresca el wizard. */
  onDispatchAddressSubmit(payload: CreateAddressPayload): void {
    const order = this.fullDispatchOrder();
    if (!order || this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.storeOrdersService
      .createCustomerAddress(payload)
      .pipe(
        switchMap((address: any) =>
          this.storeOrdersService.updateOrderShippingAddress(
            String(order.id),
            Number(address.id),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (updated: any) => {
          const data = updated?.data ?? updated;
          if (data) this.fullDispatchOrder.set(data);
          else this.refreshDispatchOrder();
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.toastService.success('Dirección de entrega asignada a la orden');
          this.host.addressAssigned?.();
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          this.toastService.error(
            err instanceof Error ? err.message : 'No se pudo asignar la dirección',
          );
        },
      });
  }

  /**
   * «Usar esta ubicación»: asigna una ubicación guardada del cliente como
   * destino de la orden (sin crear dirección nueva) y deja seguir con la
   * remisión.
   */
  onDispatchLocationSelected(addressId: number): void {
    const order = this.fullDispatchOrder();
    if (!order || this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.storeOrdersService
      .updateOrderShippingAddress(String(order.id), Number(addressId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated: any) => {
          const data = updated?.data ?? updated;
          if (data) this.fullDispatchOrder.set(data);
          else this.refreshDispatchOrder();
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.toastService.success('Ubicación asignada a la orden');
          this.host.addressAssigned?.();
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          this.toastService.error(
            parseApiError(err).userMessage || 'No se pudo asignar la ubicación',
          );
        },
      });
  }

  /** Recarga la orden completa del wizard (tras guardar dirección). */
  private refreshDispatchOrder(): void {
    const order = this.fullDispatchOrder();
    if (!order?.id) return;
    this.storeOrdersService
      .getOrderById(String(order.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (fresh: any) => {
          const data = fresh && typeof fresh === 'object' && 'success' in fresh
            ? (fresh.data ?? fresh)
            : fresh;
          if (data) this.fullDispatchOrder.set(data);
        },
        error: () => {
          // La dirección ya quedó guardada; el wizard revalida con lo que tiene.
        },
      });
  }
}

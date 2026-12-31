import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/index';
import type { DispatchNote } from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import type { Order } from '../../interfaces/order.interface';
import { OrderDispatchFlowService } from '../../services/order-dispatch-flow.service';
import { StoreOrdersService } from '../../services/store-orders.service';
import {
  DRAFT_NOTE_SAVED,
  canSendOrder,
  isMissingShippingAddress,
  presetDispatchMethod,
  shipAfterDispatchNote,
  showDispatchError,
} from '../../utils/order-dispatch.util';
import { CourierNameModalComponent } from '../courier-name-modal/courier-name-modal.component';
import { DispatchBlockedModalComponent } from '../dispatch-blocked-modal/dispatch-blocked-modal.component';
import {
  DispatchMethod,
  DispatchMethodSelectorModalComponent,
} from '../dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import { GenerateDispatchWizardComponent } from '../generate-dispatch-wizard/generate-dispatch-wizard.component';
import { ShippingAddressModalComponent } from '../shipping-address-modal/shipping-address-modal.component';

/**
 * QUI-1460 — «Enviar» desde el listado: despacha una orden sin salir de la
 * pantalla, con las mismas ventanas, reglas y avisos del detalle. El listado lo
 * carga y lo crea al tocar el botón, y lo destruye al recibir `finished`.
 */
@Component({
  selector: 'app-order-dispatch-flow',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CourierNameModalComponent,
    DispatchBlockedModalComponent,
    DispatchMethodSelectorModalComponent,
    GenerateDispatchWizardComponent,
    ShippingAddressModalComponent,
  ],
  providers: [OrderDispatchFlowService],
  host: { class: 'contents' },
  template: `
    <app-dispatch-method-selector-modal
      [isOpen]="flow.showDispatchSelector()"
      [enabledMethods]="methods()"
      (selected)="chooseMethod($event)"
      (closed)="flow.showDispatchSelector.set(false)"
    ></app-dispatch-method-selector-modal>

    <app-courier-name-modal
      [isOpen]="flow.showCourierNameModal()"
      (isOpenChange)="flow.showCourierNameModal.set($event)"
      [orderNumber]="order().order_number"
      [notice]="flow.deliveryNotice()"
      [hint]="deliveryHint()"
      (confirmed)="flow.onCourierNameConfirmed($event)"
      (closed)="flow.onCourierNameClosed()"
    ></app-courier-name-modal>

    <app-generate-dispatch-wizard
      [isOpen]="flow.showDispatchModal()"
      [order]="flow.fullDispatchOrder()"
      (generated)="flow.onDispatchGenerated($event)"
      (requestAddress)="flow.onDispatchNeedsAddress()"
      (closed)="flow.showDispatchModal.set(false)"
    ></app-generate-dispatch-wizard>

    <app-dispatch-blocked-modal
      [block]="flow.dispatchBlock()"
      (closed)="flow.dispatchBlock.set(null)"
    ></app-dispatch-blocked-modal>

    @if (flow.showShippingAddressModal()) {
      <app-shipping-address-modal
        [customerId]="flow.fullDispatchOrder()?.customer_id ?? null"
        [customerName]="customerName()"
        [saving]="flow.savingShippingAddress()"
        (close)="flow.showShippingAddressModal.set(false)"
        (submitForm)="flow.onDispatchAddressSubmit($event)"
        (submitEdit)="flow.onDispatchAddressEdit($event)"
        (locationSelected)="flow.onDispatchLocationSelected($event)"
      ></app-shipping-address-modal>
    }
  `,
})
export class OrderDispatchFlowComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly orders = inject(StoreOrdersService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly auth = inject(AuthFacade);

  /** Fila que se tocó en el listado. */
  readonly order = input.required<Order>();
  /** Formas de despacho activas que puede usar esta persona. */
  readonly methods = input.required<DispatchMethod[]>();
  /** El despacho terminó o se cerró sin enviar. Se emite una sola vez. */
  readonly finished = output<void>();

  protected readonly flow = inject(OrderDispatchFlowService).connect({
    orderId: () => String(this.order().id),
    completed: () => undefined,
    noteGenerated: (note) => this.shipWithNote(note),
    deliveryFailed: (error) =>
      showDispatchError(
        { toast: this.toast, router: this.router },
        error,
        'No se pudo completar la entrega directa',
      ),
    addressAssigned: () => this.continueWithAddress(),
  });

  /** Leyendo la orden o marcándola enviada: aún no hay que cerrar. */
  private readonly working = signal(true);
  private readonly busy = computed(() => this.working() || this.flow.isDispatchFlowOpen());
  private chosenMethod: DispatchMethod | null = null;

  /** Nombre que ya muestra la fila del listado. */
  readonly customerName = computed(
    () => (this.order() as Order & { customer_name?: string }).customer_name ?? '',
  );

  /** La entrega completa cierra la orden: se avisa en su única confirmación. */
  readonly deliveryHint = computed(
    () =>
      `Se entrega todo lo pendiente de la orden ${this.order().order_number} y queda finalizada. Si aún debe, queda entregada con su saldo por cobrar.`,
  );

  constructor() {
    let ended = false;
    effect(() => {
      if (this.busy() || ended) return;
      ended = true;
      // Fuera del ciclo de render: al recibirlo, el listado destruye este flujo.
      untracked(() => queueMicrotask(() => this.finished.emit()));
    });
    this.destroyRef.onDestroy(() => (ended = true));
  }

  /** Relee la orden: la fila pudo quedar vieja mientras otra persona la enviaba. */
  ngOnInit(): void {
    this.orders
      .getOrderById(String(this.order().id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => {
          this.start(order);
          this.working.set(false);
        },
        error: (error: Error) => {
          this.toast.error(error?.message || 'No se pudo cargar la orden para despachar');
          this.working.set(false);
        },
      });
  }

  chooseMethod(method: DispatchMethod): void {
    this.chosenMethod = method;
    this.flow.onDispatchMethodSelected(method);
  }

  private start(order: Order): void {
    const blockedByKitchen = order.available_actions?.some(
      ({ code, enabled, reason }) =>
        code === 'dispatch_order' && !enabled && reason === 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    );
    if (blockedByKitchen) {
      if (this.flow.showOrderKitchenBlock(order, this.auth.isRestaurant())) return;
      this.toast.warning(
        'Entrega o cancela los platos pendientes de cocina antes de despachar toda la orden.',
      );
      return;
    }
    if (!canSendOrder(order)) {
      this.toast.warning(
        `La orden ${order.order_number} ya no se puede enviar. Actualizamos el listado.`,
      );
      return;
    }
    this.flow.fullDispatchOrder.set(order);
    if (isMissingShippingAddress(order)) {
      this.toast.warning('Esta orden no tiene dirección de entrega. Agrégala para enviarla.');
      this.flow.onDispatchNeedsAddress();
      return;
    }
    this.dispatch();
  }

  private dispatch(): void {
    const methods = this.methods();
    const preset = presetDispatchMethod(methods, this.settings.dispatch());
    if (preset) this.chooseMethod(preset);
    else this.flow.dispatchOrder(methods);
  }

  /** Con la dirección guardada se sigue donde se había quedado. */
  private continueWithAddress(): void {
    if (this.chosenMethod) this.flow.onDispatchMethodSelected(this.chosenMethod);
    else this.dispatch();
  }

  /** Igual que el detalle: con la remisión confirmada, la orden queda enviada. */
  private shipWithNote({ id: noteId, status }: Pick<DispatchNote, 'id' | 'status'>): void {
    if (status === 'draft') {
      this.announceNote(DRAFT_NOTE_SAVED, noteId);
      return;
    }
    const order = this.flow.fullDispatchOrder() as Order;
    const ship$ = shipAfterDispatchNote(this.orders, String(order.id), order.state);
    if (!ship$) {
      this.announceNote('Remisión generada', noteId);
      return;
    }
    this.working.set(true);
    // Sin `takeUntilDestroyed`: salir del listado no debe cortar el cambio de estado.
    ship$.subscribe({
      next: () => {
        this.announceNote('Orden despachada y marcada como enviada', noteId);
        this.working.set(false);
      },
      error: (error: Error) => {
        this.announceNote(
          error?.message ||
            'Remisión creada. No se pudo marcar la orden como enviada automáticamente.',
          noteId,
          'warning',
        );
        this.working.set(false);
      },
    });
  }

  private announceNote(
    description: string,
    noteId: number,
    variant: 'success' | 'warning' = 'success',
  ): void {
    this.toast.show({
      description,
      variant,
      duration: 8000,
      action: {
        label: 'Ver remisión',
        onClick: () => void this.router.navigate(['/admin/orders/dispatch-notes', noteId]),
      },
    });
  }
}

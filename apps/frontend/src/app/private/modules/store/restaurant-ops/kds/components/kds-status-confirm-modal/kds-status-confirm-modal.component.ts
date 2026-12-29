import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  OnInit,
  output,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';
import { kitchenStatusVariant } from '../../../../../../../shared/utils/status-tone.util';
import type { KitchenTicket, KitchenTicketItem, KitchenTicketStatus } from '../../interfaces';
import { KdsClockService } from '../../services/kds-clock.service';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import { isDishDone } from '../../utils/kds-item-progress.util';
import {
  addonLabels,
  awaitsStatusChange,
  KdsConfirmAction,
  KdsStatusConfirmation,
  recipeLines,
  ticketDestination,
  VerifiedItem,
} from '../../utils/kds-status-confirm.util';
import { formatDuration, secondsBetween } from '../../utils/kds-ticket-times.util';

/** El mismo margen que usa el tablero. */
const DOUBLE_TAP_MS = 700;

const STATUS_LABELS: Record<KitchenTicketStatus, string> = {
  pending: 'Pendiente',
  in_preparation: 'En preparación',
  ready: 'Listo',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
  expired: 'Vencido',
};

/**
 * QUI-1457 — la cocina revisa el ticket antes de «Iniciar» o «Listo».
 *
 * Solo sirve para verificar: no quita ingredientes. No guarda nada: avisa al
 * tablero lo confirmado. Se crea al abrir y se destruye al cerrar, así que lo
 * marcado nunca pasa de un ticket a otro. El ticket llega en vivo.
 */
@Component({
  selector: 'app-kds-status-confirm-modal',
  standalone: true,
  imports: [NgTemplateOutlet, ModalComponent, BadgeComponent, IconComponent, AppImageDirective],
  templateUrl: './kds-status-confirm-modal.component.html',
  styleUrl: './kds-status-confirm-modal.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KdsStatusConfirmModalComponent implements OnInit {
  private readonly ticketsService = inject(KitchenTicketsService);
  private readonly clock = inject(KdsClockService);
  private readonly destroyRef = inject(DestroyRef);

  readonly ticket = input.required<KitchenTicket>();
  readonly action = input.required<KdsConfirmAction>();
  readonly saving = input(false);
  /** Por qué no se guardó; lo marcado sigue en pantalla. */
  readonly problem = input<string | null>(null);

  readonly confirmed = output<KdsStatusConfirmation>();
  /** Cambió una marca con un envío sin confirmar. */
  readonly edited = output<void>();
  readonly dismissed = output<void>();

  readonly isReady = computed(() => this.action() === 'ready');
  readonly target = computed<KitchenTicketStatus>(() =>
    this.isReady() ? 'ready' : 'in_preparation',
  );
  /** Otra pantalla ya movió el ticket: no se cambia dos veces. */
  readonly moved = computed(
    () =>
      !this.saving() &&
      !awaitsStatusChange(this.ticket(), this.action()) &&
      !this.hasPendingCorrection(),
  );
  readonly canClose = computed(() => {
    const free = !this.saving();
    return () => free;
  });

  readonly destination = computed(() => ticketDestination(this.ticket()));
  readonly details = computed(() => {
    const ticket = this.ticket();
    const waiter = fullName(ticket.order?.users_orders_created_by);
    const customer = ticket.order?.customer_alias?.trim() || fullName(ticket.order?.users);
    const command = `Comanda #${ticket.daily_number ?? ticket.id}`;
    return [
      command === this.destination() ? null : command,
      customer,
      waiter && `Mesero: ${waiter}`,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  readonly elapsed = computed(() =>
    formatDuration(secondsBetween(this.ticket().fired_at, this.clock.now())),
  );
  readonly notes = computed(() => {
    const order = this.ticket().order;
    return [
      { label: 'Nota de la orden', text: order?.notes?.trim() },
      { label: 'Nota de la mesa', text: order?.table_note?.trim() },
    ].filter((note) => !!note.text);
  });

  // ─── platos ─────────────────────────────────────────────────────────
  /** Lo que la persona tocó aquí; lo demás sigue al ticket en vivo. */
  private readonly marks = signal<ReadonlyMap<number, boolean>>(new Map());
  /** Lo que se tocó con un envío sin confirmar: vale aunque ese envío sí haya llegado. */
  private readonly corrected = signal<ReadonlySet<number>>(new Set());
  private lastMark: { id: number; at: number } | null = null;
  private readonly opened = signal<ReadonlyMap<number, string>>(new Map());
  private readonly openRecipes = signal<ReadonlySet<number>>(new Set());

  private readonly liveItems = computed(() =>
    (this.ticket().items ?? []).filter((item) => item.status !== 'cancelled'),
  );
  /** Platos que estaban al abrir la ventana y ya no: se avisan. */
  readonly cancelledNames = computed(() => {
    const live = new Set(this.liveItems().map((item) => item.id));
    return [...this.opened()].filter(([id]) => !live.has(id)).map(([, name]) => name);
  });

  readonly dishes = computed(() => {
    const marks = this.marks();
    const recipes = this.openRecipes();
    const verified = this.verified();
    const corrected = this.corrected();
    // Domicilio o para llevar completo: ya lo dice el título.
    const served = ['home_delivery', 'direct_delivery'].includes(
      this.ticket().order?.delivery_type ?? '',
    );
    const saidByTitle = served && this.ticket().table_id == null;
    return this.liveItems().map((item) => {
      const detail = verified?.get(item.order_item_id);
      const lines = recipeLines(detail, item.quantity);
      const named = detail?.excluded_components ?? [];
      const known = new Set(named.map((component) => component.component_product_id));
      return {
        id: item.id,
        name: dishName(item),
        quantity: item.quantity,
        cancelledUnits: item.cancelled_quantity ?? 0,
        photo: item.product?.product_images?.[0]?.image_url ?? null,
        variant: item.variant_label?.trim() || null,
        addons: addonLabels(item),
        note: item.notes?.trim() || null,
        isDeliveryOnly: item.is_delivery_only === true,
        isTakeaway: !saidByTitle && item.order_item?.is_takeaway === true,
        locked: item.status === 'delivered' && !corrected.has(item.id),
        checked:
          (item.status === 'delivered' && !corrected.has(item.id)) ||
          (marks.get(item.id) ?? isDishDone(item)),
        removed: named.map((component) => component.name),
        /** Le quitaron algo que no sabemos nombrar, aunque sea uno: hay que decirlo. */
        missesRemoved: (item.exclusions ?? []).some((e) => !known.has(e.component_product_id)),
        recipe: lines,
        recipeOpen: recipes.has(item.id),
      };
    });
  });

  readonly dishCount = computed(() =>
    this.dishes().reduce((sum, dish) => sum + Number(dish.quantity), 0),
  );
  readonly checkedCount = computed(() => this.dishes().filter((dish) => dish.checked).length);
  readonly allChecked = computed(() => this.checkedCount() === this.dishes().length);

  /** Primero los desmarcados: si no, el ticket pasaría por «Listo» y avisaría al mesero. */
  private readonly changes = computed(() => {
    const marks = this.marks();
    const corrected = this.corrected();
    return this.liveItems()
      .filter((item) => item.status !== 'delivered' || corrected.has(item.id))
      .map((item) => ({ itemId: item.id, ready: marks.get(item.id) ?? isDishDone(item), item }))
      // Uno desmarcado tras «Sin confirmar» se envía siempre: el envío anterior pudo
      // llegar sin que aquí se sepa. Si ya estaba sin marcar, el servidor no cambia nada.
      .filter(
        ({ ready, item }) => ready !== isDishDone(item) || (!ready && corrected.has(item.id)),
      )
      .map(({ itemId, ready }) => ({ itemId, ready }))
      .sort((a, b) => Number(a.ready) - Number(b.ready));
  });

  /**
   * El envío sin confirmar sí llegó y el ticket quedó listo (o se entregó solo), pero aquí
   * ya se había desmarcado un plato: falta guardar esa corrección.
   */
  private readonly hasPendingCorrection = computed(() => {
    const status = this.ticket().status;
    if (!this.isReady() || (status !== 'ready' && status !== 'delivered')) return false;
    const corrected = this.corrected();
    return this.changes().some(({ itemId, ready }) => !ready && corrected.has(itemId));
  });

  readonly canConfirm = computed(() => {
    if (this.saving() || this.moved() || this.dishes().length === 0) return false;
    return !this.isReady() || this.allChecked() || this.changes().length > 0;
  });
  readonly confirmLabel = computed(() => {
    if (!this.isReady()) return 'Empezar a preparar';
    const count = this.checkedCount();
    if (count === 0) return this.changes().length > 0 ? 'Guardar cambios' : 'Marcar listos';
    return count === 1 ? 'Marcar 1 listo' : `Marcar ${count} listos`;
  });

  // ─── recetas ────────────────────────────────────────────────────────
  private readonly verified = signal<ReadonlyMap<number, VerifiedItem> | null>(null);
  readonly recipesState = signal<'loading' | 'ready' | 'failed'>('loading');

  ngOnInit(): void {
    const items = this.liveItems();
    this.opened.set(new Map(items.map((item) => [item.id, `${item.quantity} × ${dishName(item)}`])));
    const first = items.find((item) => item.is_delivery_only !== true);
    if (!this.isReady() && first) this.openRecipes.set(new Set([first.id]));
    this.loadRecipes();
  }

  /** La ventana ya está en pantalla: las recetas llegan después, sin frenarla. */
  loadRecipes(): void {
    this.recipesState.set('loading');
    this.ticketsService
      .getTicketVerification(this.ticket().id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (verification) => {
          const items: VerifiedItem[] = verification.items;
          this.verified.set(new Map(items.map((item) => [item.order_item_id, item])));
          this.recipesState.set('ready');
        },
        error: () => this.recipesState.set('failed'),
      });
  }

  toggleRecipe(itemId: number): void {
    this.openRecipes.update((open) => {
      const next = new Set(open);
      if (!next.delete(itemId)) next.add(itemId);
      return next;
    });
  }

  toggleMark(dish: { id: number; checked: boolean; locked: boolean }): void {
    if (dish.locked || this.saving() || this.moved()) return;
    // El segundo toque de un doble toque no deshace el primero.
    const now = Date.now();
    if (this.lastMark?.id === dish.id && now - this.lastMark.at < DOUBLE_TAP_MS) return;
    this.lastMark = { id: dish.id, at: now };
    this.marks.update((marks) => new Map(marks).set(dish.id, !dish.checked));
    this.noteEdit([dish.id]);
  }

  markAll(): void {
    const ids = this.liveItems().map((item) => item.id);
    this.marks.set(new Map(ids.map((id) => [id, true])));
    this.noteEdit(ids);
  }

  private noteEdit(ids: readonly number[]): void {
    if (!this.problem()) return;
    this.corrected.update((prev) => new Set([...prev, ...ids]));
    this.edited.emit();
  }

  confirm(): void {
    if (!this.canConfirm()) return;
    this.confirmed.emit(
      !this.isReady() || this.allChecked()
        ? { kind: 'ticket' }
        : { kind: 'items', changes: this.changes() },
    );
  }

  statusLabel(status: KitchenTicketStatus): string {
    return STATUS_LABELS[status];
  }

  statusVariant(status: KitchenTicketStatus) {
    return kitchenStatusVariant(status);
  }
}

function dishName(item: KitchenTicketItem): string {
  return item.product?.name || `Producto #${item.product_id}`;
}

function fullName(
  person: { first_name: string | null; last_name: string | null } | null | undefined,
): string {
  return [person?.first_name, person?.last_name].filter(Boolean).join(' ').trim();
}

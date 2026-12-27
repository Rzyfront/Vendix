/**
 * QUI-1224 — ventanas del carrito (ítem personalizado, notas, cupón y agenda).
 * Las comparten el carrito gráfico y el documento en tabla: ambos usan la misma
 * lógica de `PosCartComponent`.
 */
export const POS_CART_MODALS = `
    <!--
      Ítem personalizado. El modal es el MISMO del carril fiscal
      (vendix-invoice-custom-item-modal, tamaño xxl con configuración
      avanzada); acá sólo se le pasa el catálogo de impuestos que el POS ya
      cargó y se recibe la línea traducida al contrato del cobro. Ver
      pos-custom-item-modal.component.ts para la traducción campo por campo.
    -->
    <app-pos-custom-item-modal
      [open]="customItemModalOpen()"
      [taxCategories]="taxCategories()"
      (added)="addCustomItem($event)"
      (closed)="customItemModalOpen.set(false)"
    ></app-pos-custom-item-modal>

    <!--
      Staff-only order note modal. Internal instruction for the team, set at
      creation and never shown to the customer. Bound directly to
      cartState().notes via onStaffNoteChange -> PosCartService.updateNotes.
    -->
    <app-modal
      [isOpen]="orderNoteModalOpen()"
      title="Nota de la orden"
      size="sm"
      (closed)="orderNoteModalOpen.set(false)"
      [dialog]="true"
    >
      <div class="space-y-2">
        <textarea
          [ngModel]="cartState().notes"
          (ngModelChange)="onStaffNoteChange($event)"
          maxlength="500"
          rows="4"
          placeholder="Instrucción para el equipo y la cocina (ej. alergias, servir todo junto)"
          class="w-full px-3 py-2 text-sm border border-border bg-surface rounded-md text-text-primary placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-none"
        ></textarea>
        <div class="flex items-center justify-between">
          <span class="text-[11px] text-neutral-600">
            Llega a cocina (KDS, comanda y producción) y puede salir en la orden impresa.
          </span>
          <span class="text-[11px] text-neutral-600">
            {{ (cartState().notes || '').length }}/500
          </span>
        </div>
      </div>

      <div
        slot="footer"
        class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
      >
        <app-button
          class="w-full sm:w-auto"
          variant="primary"
          size="md"
          customClasses="min-w-[120px]"
          (clicked)="orderNoteModalOpen.set(false)"
        >
          Aceptar
        </app-button>
      </div>
    </app-modal>

    <!--
      QUI-787 · editor de nota POR LÍNEA. Mismo patrón que el staff-note
      modal del header, pero: scoped a un CartItem, maxlength 200 (paridad
      con add-items-modal y FireOrderItemsDto.item_notes), y persiste via
      PosCartService.updateCartItem para que el campo viaje por el mismo
      camino que cantidad/precio (signal store → mapCartItemForPos).
    -->
    <app-modal
      [isOpen]="itemNoteModalOpen()"
      [title]="'Nota para cocina: ' + (itemNoteTarget()?.product?.name ?? '')"
      size="sm"
      (closed)="closeItemNote()"
      [dialog]="true"
    >
      <div class="space-y-2">
        <textarea
          [ngModel]="itemNoteDraft()"
          (ngModelChange)="itemNoteDraft.set($event)"
          maxlength="200"
          rows="2"
          placeholder="Notas para cocina (ej. sin cebolla, término medio). Opcional."
          class="w-full px-3 py-2 text-sm border border-border bg-surface rounded-md text-text-primary placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-none"
        ></textarea>
        <div class="flex items-center justify-between">
          <span class="text-[11px] text-neutral-600">
            Opcional — se envía a cocina y a la comanda del KDS.
          </span>
          <span class="text-[11px] text-neutral-600">
            {{ (itemNoteDraft() || '').length }}/200
          </span>
        </div>
      </div>

      <div
        slot="footer"
        class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
      >
        @if (itemNoteTarget()?.notes) {
          <app-button
            class="w-full sm:w-auto"
            variant="outline"
            size="md"
            customClasses="min-w-[120px]"
            (clicked)="clearItemNote()"
          >
            Quitar nota
          </app-button>
        }
        <app-button
          class="w-full sm:w-auto"
          variant="primary"
          size="md"
          customClasses="min-w-[120px]"
          (clicked)="closeItemNote()"
        >
          Aceptar
        </app-button>
      </div>
    </app-modal>

    <!--
      Modal de cupón o código de promoción.
      Permite al cajero ingresar y validar un cupón de descuento,
      o ver y eliminar el cupón actualmente aplicado.
    -->
    <app-modal
      [isOpen]="isCouponModalOpen()"
      title="Cupón o código promocional"
      subtitle="Aplica un descuento a la orden actual"
      size="sm"
      [centered]="true"
      (closed)="closeCouponModal()"
      [dialog]="true"
    >
      <div class="space-y-4">
        @if (getAppliedCoupon(); as coupon) {
          <!-- Cupón actualmente aplicado -->
          <div class="p-3.5 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 min-w-0">
              <div class="w-9 h-9 rounded-lg bg-primary/20 text-primary flex items-center justify-center shrink-0">
                <app-icon name="ticket" [size]="18"></app-icon>
              </div>
              <div class="min-w-0">
                <span class="block text-xs font-bold text-primary truncate uppercase tracking-wider">
                  {{ coupon.coupon_code }}
                </span>
                <span class="block text-xs font-semibold text-primary/80">
                  Descuento: -{{ formatCurrency(getCouponDiscountAmount()) }}
                </span>
              </div>
            </div>
            <app-badge variant="success" size="sm" badgeStyle="solid">Aplicado</app-badge>
          </div>

          <div class="pt-2 border-t border-border">
            <span class="block text-xs font-medium text-neutral-600 mb-1.5">
              O ingresa otro código para reemplazarlo:
            </span>
            <div class="flex gap-2">
              <input
                type="text"
                [(ngModel)]="couponCode"
                placeholder="Nuevo código"
                aria-label="Nuevo código de cupón"
                class="flex-1 px-3 py-2 text-xs font-semibold uppercase tracking-wider rounded-lg border border-border bg-surface text-text-primary focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary placeholder:text-neutral-400 placeholder:normal-case transition-colors"
                (keydown.enter)="applyCoupon()"
                [disabled]="couponLoading"
              />
              <app-button
                variant="primary"
                size="sm"
                [disabled]="!couponCode.trim() || couponLoading"
                [loading]="couponLoading"
                (clicked)="applyCoupon()"
              >
                Aplicar
              </app-button>
            </div>
          </div>
        } @else {
          <!-- Sin cupón aplicado -->
          <p class="text-xs text-neutral-600">
            Ingresa el código del cupón o promoción para aplicar el descuento correspondiente sobre la orden actual.
          </p>
          <div>
            <label class="block text-xs font-medium text-neutral-700 mb-1.5">
              Código del cupón
            </label>
            <input
              type="text"
              [(ngModel)]="couponCode"
              placeholder="Ej: PROMO10"
              aria-label="Código de cupón o promoción"
              class="w-full px-3 py-2.5 text-sm font-semibold uppercase tracking-wider rounded-xl border border-border bg-surface text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary placeholder:text-neutral-400 placeholder:normal-case transition-all"
              (keydown.enter)="applyCoupon()"
              [disabled]="couponLoading"
            />
          </div>
        }
      </div>

      <div
        slot="footer"
        class="flex items-center justify-between w-full"
      >
        @if (getAppliedCoupon()) {
          <app-button
            variant="outline-danger"
            size="md"
            [disabled]="couponLoading"
            (clicked)="removeCoupon()"
          >
            <app-icon name="trash-2" [size]="14" slot="icon"></app-icon>
            Eliminar Cupón
          </app-button>
        } @else {
          <div></div>
        }
        <div class="flex items-center gap-2">
          <app-button
            variant="outline"
            size="md"
            [disabled]="couponLoading"
            (clicked)="closeCouponModal()"
          >
            {{ getAppliedCoupon() ? 'Cerrar' : 'Cancelar' }}
          </app-button>
          @if (!getAppliedCoupon()) {
            <app-button
              variant="primary"
              size="md"
              [disabled]="!couponCode.trim() || couponLoading"
              [loading]="couponLoading"
              (clicked)="applyCoupon()"
            >
              {{ couponLoading ? 'Aplicando...' : 'Aplicar Cupón' }}
            </app-button>
          }
        </div>
      </div>
    </app-modal>

    <!--
      CP-POS-SVC-PERF-001 / C.2 + C.3 — service scheduler modal. Mounted
      at the cart root so the calendar icon on a service item
      can toggle the schedulerOpen signal with the target cartItem and
      optional existing booking for re-agendamiento.
    -->
    @if (schedulerOpen()) {
      <app-booking-scheduler-modal
        [cartItem]="schedulerTarget()"
        [existingBooking]="schedulerExisting()"
        [posCustomer]="cartState().customer"
        [confirmBusy]="stationPersistBusy()"
        (customerSelected)="onCustomerSelected($event)"
        (scheduled)="onScheduled($event)"
        (cancelled)="closeScheduler()"
      ></app-booking-scheduler-modal>
    }
`;

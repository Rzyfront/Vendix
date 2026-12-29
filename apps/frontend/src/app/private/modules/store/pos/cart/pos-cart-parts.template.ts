/**
 * QUI-1224 — piezas de la plantilla del carrito que comparten la vista gráfica y
 * el documento en tabla. Las dos vistas usan la misma lógica (`PosCartComponent`):
 * cambiar algo aquí lo cambia en ambas.
 */

/** Adiciones y destino de la línea. */
export const POS_CART_LINE_EXTRAS = `                    @if (optionLines(item).length) {
                      <ul class="mt-0.5 flex flex-col gap-0.5" aria-label="Adiciones de la línea">
                        @for (opt of optionLines(item); track $index) {
                          <li class="text-[10px] leading-tight text-text-secondary">
                            <span class="font-semibold text-text-primary">+ {{ opt.label }}</span>
                            @if (opt.note) {
                              <span class="italic"> — {{ opt.note }}</span>
                            }
                          </li>
                        }
                      </ul>
                    }
                    @if (fulfillmentMode(item); as mode) {
                      <div class="mt-1 flex items-center gap-1">
                        @if (mode === 'choose') {
                          <div
                            role="group"
                            aria-label="Destino de la línea"
                            class="inline-flex overflow-hidden rounded-md border border-border text-[10px] font-semibold"
                          >
                            <button
                              type="button"
                              class="px-2 py-0.5"
                              [class.bg-primary]="lineDestination(item) === 'stock'"
                              [class.text-white]="lineDestination(item) === 'stock'"
                              [attr.aria-pressed]="lineDestination(item) === 'stock'"
                              (click)="setFulfillment(item, 'stock')"
                            >
                              Del stock
                            </button>
                            <button
                              type="button"
                              class="px-2 py-0.5 border-l border-border"
                              [class.bg-primary]="lineDestination(item) === 'production'"
                              [class.text-white]="lineDestination(item) === 'production'"
                              [attr.aria-pressed]="lineDestination(item) === 'production'"
                              (click)="setFulfillment(item, 'production')"
                            >
                              A producción
                            </button>
                          </div>
                        } @else {
                          <app-badge variant="neutral" size="xsm" badgeStyle="outline">A producción</app-badge>
                        }
                      </div>
                    }
`;

/** Agenda de la línea. */
export const POS_CART_LINE_BOOKING = `                <!-- CP-POS-SVC-BOOKING-001: Booking summary badge for service line items -->
                @if (schedulerFor(item.id) || item.booking; as b) {
                  <div class="flex items-center justify-between gap-1.5 px-2 py-1 rounded-md bg-violet-50 border border-violet-200 text-[10px] text-violet-900 mt-0.5">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <app-icon name="calendar-check" [size]="12" class="text-violet-600 shrink-0"></app-icon>
                      <div class="truncate">
                        <span class="font-bold">{{ b.date }}</span>
                        <span class="mx-1 opacity-70">|</span>
                        <span>{{ bookingTimeLabel(item, b) }}</span>
                        @if (b.provider_name) {
                          <span class="ml-1 text-violet-700 font-semibold truncate">({{ b.provider_name }})</span>
                        }
                      </div>
                    </div>
                    <button
                      type="button"
                      (click)="openScheduler(item)"
                      class="px-1.5 py-0.2 rounded text-[9px] font-bold text-violet-700 hover:bg-violet-200/50 border border-violet-300 transition-colors shrink-0"
                    >
                      Re-agendar
                    </button>
                  </div>
                  @if (stationChargeLegend(item); as legend) {
                    <app-station-deposit-legend class="mt-1" [legend]="legend" />
                  }
                } @else if (needsSchedule(item.product)) {
                  <div class="flex items-center justify-between gap-1.5 px-2 py-1 rounded-md bg-amber-50 border border-amber-200 text-[10px] text-amber-900 mt-0.5">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <app-icon name="alert-circle" [size]="12" class="text-amber-600 shrink-0"></app-icon>
                      <span class="font-medium truncate">Servicio sin horario asignado</span>
                    </div>
                    <button
                      type="button"
                      (click)="openScheduler(item)"
                      class="px-1.5 py-0.2 rounded bg-amber-200 hover:bg-amber-300 text-amber-900 text-[9px] font-bold shrink-0 transition-colors"
                    >
                      Agendar
                    </button>
                  </div>
                }

`;

/** Cantidad de la línea según su tipo (peso, medida, docena, reserva, unidad). */
export const POS_CART_LINE_QUANTITY = `                    <!-- Weight products: show clickable weight badge instead of quantity control -->
                    @if (item.is_weight_product) {
                      <button
                        (click)="editWeight(item)"
                        class="flex items-center gap-1.5 px-2 py-1 bg-blue-50 rounded-lg border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors cursor-pointer"
                        title="Editar peso"
                      >
                        <app-icon
                          name="scale"
                          [size]="14"
                          class="text-blue-600"
                        ></app-icon>
                        <span class="text-xs font-bold text-blue-700"
                          >{{ item.weight }} {{ item.weight_unit || 'kg' }}</span
                        >
                        <app-icon
                          name="edit"
                          [size]="10"
                          class="text-blue-400"
                        ></app-icon>
                      </button>
                    } @else if (isMeasurableLine(item)) {
                      <!-- QUI-648: la línea se muestra en la unidad que el
                           cajero capturó ("3 m"), nunca en milímetros. -->
                      <button
                        (click)="editSaleQuantity(item)"
                        class="flex items-center gap-1.5 px-2 py-1 bg-blue-50 rounded-lg border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors cursor-pointer"
                        [title]="
                          item.captured_by_scale
                            ? 'Volver a pesar'
                            : 'Editar cantidad'
                        "
                      >
                        <app-icon
                          [name]="item.captured_by_scale ? 'scale' : 'edit'"
                          [size]="14"
                          class="text-blue-600"
                        ></app-icon>
                        <span class="text-xs font-bold text-blue-700">{{
                          saleQuantityLabel(item)
                        }}</span>
                      </button>
                    } @else if (isCountSaleUnitLine(item)) {
                      <!-- QUI-1080 r3 (28A): caja/docena SIEMPRE en su unidad de venta.
                           El +/- suma o resta UNA (una docena = 12 piezas); la línea
                           dice "2 docena" como el cobro, la pre-cuenta y el tiquete. -->
                      <div class="flex flex-col gap-0.5">
                        <!-- QUI-1080 r4 (29A): al lado del +/- vuelve el botón que reedita la
                             línea (cantidad exacta o cambio de unidad, docena → und). -->
                        <div class="flex items-center gap-1.5">
                          <div class="cart-stepper-sm">
                            @if (isWholeSaleUnitCount(item)) {
                              <app-quantity-control
                                [value]="saleUnitCount(item)"
                                [min]="1"
                                [max]="getSaleUnitMax(item)"
                                [editable]="true"
                                [size]="'sm'"
                                (valueChange)="updateSaleUnitCount(item, $event)"
                                (valueClamped)="onSaleUnitClamped(item, $event)"
                              ></app-quantity-control>
                            } @else {
                              <!-- QUI-1080 r4 (P2.1): 30 piezas no son docenas enteras; el
                                   stepper va en piezas, de a 1, sin decimales ni fracción
                                   arrastrada. Al llegar a 36 vuelve a contar docenas. -->
                              <app-quantity-control
                                [value]="item.quantity"
                                [min]="1"
                                [max]="getQuantityMax(item)"
                                [editable]="true"
                                [size]="'sm'"
                                (valueChange)="updateQuantity(item.id, $event)"
                                (valueClamped)="onQuantityClamped(item, $event)"
                              ></app-quantity-control>
                            }
                          </div>
                          <button
                            type="button"
                            (click)="editSaleQuantity(item)"
                            class="flex h-7 w-7 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 transition-colors hover:border-blue-300 hover:bg-blue-100 cursor-pointer"
                            title="Cambiar cantidad o unidad"
                            aria-label="Cambiar cantidad o unidad"
                            data-testid="cart-sale-unit-edit"
                          >
                            <app-icon name="edit" [size]="14" class="text-blue-600"></app-icon>
                          </button>
                        </div>
                        <span
                          class="text-[10px] font-medium text-blue-700 leading-none"
                          data-testid="cart-sale-unit-quantity"
                          >{{ saleQuantityLabel(item) }}</span
                        >
                      </div>
                    } @else if (isBookedLine(item)) {
                      @if (isPerPersonPlan(item)) {
                        <!-- QUI-1164: a per-person package shows its people; + / − change the adults -->
                        <app-pos-plan-pax-stepper [item]="item"></app-pos-plan-pax-stepper>
                      } @else {
                        <!-- A booked service is one reservation: fixed quantity, no +/- -->
                        <span
                          class="text-xs font-bold text-slate-600 px-2 py-1 rounded-lg bg-slate-100"
                          data-testid="cart-booked-quantity"
                          >Cant. {{ item.quantity }}</span
                        >
                      }
                    } @else {
                      <div class="flex flex-col gap-0.5">
                        <!--
                          PSVERSION0001 paso 5 — stepper Stitch: se reutiliza
                          app-quantity-control con size 'sm' (ya existía en el
                          componente compartido; default 'sm' intacto, cero
                          cambios para otros consumidores). El fondo blanco va
                          por .cart-stepper-sm (ver styles). RESIDUAL a11y: 'sm'
                          mide 28px, bajo los 44px de vendix-ui-ux — el paso 7
                          decide el ajuste AA sin romper fidelidad Stitch.
                        -->
                        <div class="cart-stepper-sm">
                          <app-quantity-control
                            [value]="item.quantity"
                            [min]="1"
                            [max]="
                              getQuantityMax(item)
                            "
                            [unitsPerPackage]="getRequiredStockPerUnit(item)"
                            [editable]="true"
                            [size]="'sm'"
                            (valueChange)="updateQuantity(item.id, $event)"
                            (valueClamped)="onQuantityClamped(item, $event)"
                          ></app-quantity-control>
                        </div>
                        @if (isPackageLine(item)) {
                          <span class="text-[10px] font-medium text-blue-700 leading-none">
                            {{ item.quantity }} {{ item.quantity === 1 ? 'paquete' : 'paquetes' }}
                          </span>
                        }
                        @if (isPerPersonPackage(item)) {
                          <!-- QUI-1164 r1: a per-person package without a schedule counts people -->
                          <span
                            class="text-[10px] font-medium text-blue-700 leading-none"
                            title="Paquete con cobro por persona: el + / − suma o resta una persona."
                            data-testid="cart-package-pax"
                            >{{ paxText(item.quantity) }}</span
                          >
                        }
                      </div>
                    }
`;

/** Promociones aplicadas y siguiente escala. */
export const POS_CART_PROMOTIONS = `            <!-- Promotions Applied & Tier Progress (hidden in quotation mode) -->
            @if (!isQuotationMode() && !isLayawayMode()) {
              <!-- Promotions Applied -->
              @if (getPromotionDiscounts().length > 0) {
                <div class="pt-1 border-t border-border/30">
                  <div class="flex items-center gap-1.5 mb-0.5">
                    <app-icon
                      name="tag"
                      [size]="11"
                      class="text-green-600"
                    ></app-icon>
                    <span class="text-[11px] font-semibold text-green-700"
                      >Promociones aplicadas</span
                    >
                    <span
                      class="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-green-100 text-green-700 text-[8px] font-bold"
                    >
                      {{ getPromotionDiscounts().length }}
                    </span>
                  </div>
                  @for (disc of getPromotionDiscounts(); track disc.id) {
                    <div class="flex items-start justify-between gap-2 py-0.5">
                      <div class="min-w-0 flex-1">
                        <div class="flex items-baseline gap-1 min-w-0 flex-wrap">
                          <span class="text-[10px] text-green-700 truncate">{{
                            disc.description
                          }}</span>
                          @if (formatAffectedProducts(disc.affected_products); as
                            affectedLabel) {
                            @if (affectedLabel) {
                              <span
                                class="text-[9px] text-green-600/80"
                                [title]="'Aplicada a: ' + affectedLabel"
                                >[{{ affectedLabel }}]</span
                              >
                            }
                          }
                          @if (disc.is_auto_applied) {
                            <span
                              class="inline-flex items-center px-1 rounded text-[8px] font-medium bg-green-100 text-green-600 shrink-0"
                              >auto</span
                            >
                          }
                        </div>
                        <div class="mt-0.5 flex flex-wrap items-center gap-1">
                          <app-badge
                            [variant]="promotionTypeBadge(disc).variant"
                            size="xsm"
                            badgeStyle="outline"
                          >
                            {{ promotionTypeBadge(disc).label }}
                          </app-badge>
                          @if (disc.badge_label) {
                            <app-badge
                              variant="warning"
                              size="xsm"
                              badgeStyle="outline"
                            >
                              {{ disc.badge_label }}
                            </app-badge>
                          }
                          <app-badge
                            variant="success"
                            size="xsm"
                            badgeStyle="solid"
                            title="Promoción activa aplicada."
                          >
                            Aplicada
                          </app-badge>
                        </div>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <span class="text-[10px] font-medium text-green-700"
                          >-{{ formatCurrency(getDiscountAmount(disc)) }}</span
                        >
                        @if (!disc.is_auto_applied) {
                          <button
                            type="button"
                            (click)="removePromoDiscount(disc.id)"
                            class="p-0.5 rounded text-neutral-600 hover:text-destructive hover:bg-destructive/10 transition-colors"
                            title="Eliminar promoción"
                            aria-label="Eliminar promoción"
                          >
                            <app-icon name="x" [size]="10"></app-icon>
                          </button>
                        }
                      </div>
                    </div>
                  }
                </div>
              }

              <!--
                Tier progress nudge (best-effort). Shown when a scaled promo
                (quantity_tiered) already has in-scope items and a higher tier
                is reachable. Data comes from the active-promotions payload
                (promotion_quantity_tiers) — no extra backend call.
              -->
              @if (promotionTierProgress().length > 0) {
                <div class="pt-1 border-t border-border/30 space-y-0.5">
                  @for (
                    progress of promotionTierProgress();
                    track progress.promotion_id
                  ) {
                    <div
                      class="flex items-start gap-1 text-[9px] leading-tight text-primary"
                    >
                      <app-icon
                        name="trending-up"
                        [size]="10"
                        class="mt-0.5 shrink-0 text-primary"
                      ></app-icon>
                      <span>
                        Agrega
                        <span class="font-semibold"
                          >{{ progress.remaining_quantity }} und</span
                        >
                        más y obtén
                        <span class="font-semibold">{{
                          progress.next_benefit_label
                        }}</span>
                        en “{{ progress.name }}”.
                      </span>
                    </div>
                  }
                </div>
              }
            }

`;

/** Cupón o código promocional. */
export const POS_CART_COUPON = `                @if (!isQuotationMode() && !isLayawayMode()) {
                  @if (getAppliedCoupon(); as coupon) {
                    <button
                      type="button"
                      (click)="openCouponModal()"
                      class="text-[11px] font-semibold text-primary hover:underline inline-flex items-center gap-1 cursor-pointer transition-colors leading-tight mt-0.5 text-left"
                      title="Ver o modificar cupón aplicado"
                    >
                      <app-icon name="ticket" [size]="11" class="text-primary shrink-0"></app-icon>
                      <span class="truncate">{{ couponChecking() ? 'Recalculando cupón…' : (couponOutdated() ? 'Cupón sin recalcular: ' : 'Cupón: ') + coupon.coupon_code }}</span>
                      @if (!couponChecking() && !couponOutdated() && getCouponDiscountAmount() > 0) {
                        <span class="shrink-0" data-testid="cart-coupon-amount">-{{ formatCurrency(getCouponDiscountAmount()) }}</span>
                      }
                    </button>
                  } @else {
                    <button
                      type="button"
                      (click)="openCouponModal()"
                      class="vx-primary-strong text-[11px] font-medium text-primary hover:underline inline-flex items-center gap-1 cursor-pointer transition-colors leading-tight mt-0.5 text-left"
                      title="Ingresar cupón o código de promoción"
                    >
                      <span>¿Tienes código promo? Ingrésalo aquí</span>
                    </button>
                  }
                } @else {
                  <span class="text-[11px] font-medium text-neutral-500 leading-tight">
                    {{ isQuotationMode() ? 'Cotización' : 'Plan Separé' }}
                  </span>
                }
`;

/** Botones: guardar, cliente, estación y cobrar. */
export const POS_CART_ACTIONS = `          <div class="cart-actions">
            @if (isQuotationMode()) {
              <!-- Quotation mode: only quote button, styled as primary -->
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="requestQuote()"
                [disabled]="isEmpty()"
              >
                <app-icon name="file-text" [size]="18"></app-icon>
                <span>Crear Cotización</span>
              </button>
            } @else if (isLayawayMode()) {
              <!-- Layaway mode: only layaway button -->
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="requestLayaway()"
                [disabled]="isEmpty()"
              >
                <app-icon name="calendar" [size]="18"></app-icon>
                <span>Crear Plan Separé</span>
              </button>
            } @else {
              <!--
                PSVERSION0001 — acciones secundarias Stitch (grid 2 col):
                "Guardar / Espera" pide saveDraft;
                "Cliente" abre el selector de cliente del ticket / shell.
              -->
              <div class="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  class="cart-btn save-btn"
                  (click)="requestSaveDraft()"
                  [disabled]="isEmpty()"
                  title="Guardar orden en espera"
                >
                  <app-icon name="clipboard-list" [size]="16"></app-icon>
                  <span>Guardar / Espera</span>
                </button>
                <button
                  type="button"
                  class="cart-btn customer-action-btn"
                  (click)="openCustomerModal.emit()"
                  title="Asignar o cambiar cliente"
                  [attr.aria-label]="
                    cartState().customer
                      ? 'Cliente: ' + (cartState().customer?.name ?? '')
                      : 'Asignar cliente'
                  "
                >
                  <app-icon
                    [name]="cartState().customer ? 'user-check' : 'user-plus'"
                    [size]="16"
                  ></app-icon>
                  <span class="truncate">{{
                    customerButtonLabel(cartState().customer)
                  }}</span>
                </button>
              </div>

              <!--
                Estaciones de servicio — "Cargar a estación": suma el carrito a
                la cuenta abierta de una estación ocupada (gemelo de mesas).
                Solo visible cuando la tienda usa estaciones; no aplica a una
                orden adoptada en edición.
              -->
              @if (showChargeToStation() && !isEditMode()) {
                <button
                  type="button"
                  class="cart-btn save-btn w-full"
                  (click)="chargeToStation.emit()"
                  [title]="isEmpty() ? 'Abrir una estación libre' : 'Cargar el carrito a la cuenta de una estación ocupada'"
                >
                  <app-icon name="warehouse" [size]="16"></app-icon>
                  <span>{{ isEmpty() ? 'Abrir estación' : 'Cargar a estación' }}</span>
                </button>
              }


              <!--
                CP-POS-CREAR-EDITAR-COBRAR-001 — main checkout CTA.
                proceedToPayment() delegates to checkout.emit() which the
                parent wires to onCheckout():
                  - create mode → opens the checkout shell stepper (customer
                    + shipping + payment) — the full payment flow.
                  - edit mode   → calls updateExistingOrder() first, then
                    surfaces readyToPayOrder so the secondary Cobrar
                    button below opens the payment modal.
                The label was previously mistyped as "Guardar Orden (no cobra)"
                in this slot — fixed back to Cobrar per D.2: only the
                secondary save button above renames to "Guardar Orden (no
                cobra)" because it saves a draft without payment.
                Stitch paso 3 — el CTA muestra el total neto a cobrar
                (netTotal() ya calculado), como en el diseño.
                PSVERSION0001 paso 6 — copy Stitch "Cobrar $X" sin badge kbd
                (decisión "sin shortcuts" del paso 1); el handler sigue
                abriendo el checkout-shell actual sin cambios.
              -->
              @if (hasFinancialSplit()) {
                <button
                  type="button"
                  class="cart-btn checkout-btn"
                  (click)="requestChargeAccounts()"
                  aria-label="Cobrar cuentas"
                >
                  <app-icon name="credit-card" [size]="20"></app-icon>
                  <span>Cobrar cuentas</span>
                </button>
              } @else {
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="proceedToPayment()"
                [disabled]="isEmpty() || isCharging()"
                [attr.aria-busy]="isCharging() ? 'true' : null"
                [attr.aria-label]="'Cobrar ' + formatCurrency(netTotal())"
              >
                <app-icon name="credit-card" [size]="20"></app-icon>
                <span>Cobrar {{ formatCurrency(netTotal()) }}</span>
              </button>
              <!--
                Phase D.3 — Cobrar only when an updated order is sitting in
                readyToPayOrder. Visible in BOTH create-draft and edit modes,
                but realistically only ever non-null after an edit update.
                Separate button so the label matches the action: the primary
                CTA never silently opens payment.
              -->
              @if (readyToPayOrder() !== null && !isEditMode()) {
                <button
                  type="button"
                  class="cart-btn cobrar-btn"
                  (click)="charge.emit()"
                  [disabled]="isEmpty() || isCharging()"
                  [attr.aria-busy]="isCharging() ? 'true' : null"
                  [attr.aria-label]="cobrarAriaLabel()"
                >
                  <app-icon name="credit-card" [size]="18"></app-icon>
                  <span>Cobrar</span>
                </button>
              }
              }
            }
          </div>
`;

/** Estilos del carrito. */
export const POS_CART_STYLES = `
      :host {
        display: block;
        height: 100%;
      }

      /* Stitch paso 3 — foco visible por teclado en todo control nativo
         del carrito (mismo lenguaje del paso 2: 3px primary). */
      :host button:focus-visible,
      :host input:focus-visible,
      :host textarea:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .cart-line-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }

      .coupon-input,
      .coupon-apply-btn {
        min-height: 44px;
      }

      /*
       * PSVERSION0001 paso 5 — stepper Stitch blanco: el quantity-control
       * 'sm' rinde bg-muted/50; se pinta blanco solo dentro de este
       * carrito, sin tocar el componente compartido (::ng-deep con
       * precedente en el POS: pos-ai-summary-modal,
       * pos-session-detail-modal). Reemplaza la regla min-height 44px del
       * paso 3, que era para 'lg' y recortaría el 'sm' (h-7) — ver el
       * residual a11y anotado junto al stepper en el template.
       */
      :host ::ng-deep .cart-stepper-sm app-quantity-control .qc-wrapper > div {
        background-color: var(--vx-paper, #fff);
        border-color: var(--color-border);
      }

      .cart-actions {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .cart-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 12px 8px;
        border-radius: 12px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s ease;
        border: none;
      }

      .cart-btn:active:not(:disabled) {
        transform: scale(0.97);
      }

      .cart-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      /* Stitch paso 11 — CTA sobre success-700 (~5:1 con blanco, AA);
         blanco sobre primary #2ecc71 daba 2.10:1 y fallaba AA.
         PSVERSION0001 paso 6 — CTA gigante Stitch (py-4, text-base,
         extrabold, rounded-2xl); fondo success-700 intacto (AA). */
      .checkout-btn {
        width: 100%;
        padding: 16px;
        border-radius: 16px;
        background: var(--color-primary);
        color: var(--color-text-on-primary, #ffffff);
        font-size: 16px;
        font-weight: 800;
        box-shadow: 0 4px 14px rgba(var(--color-primary-rgb, 16, 185, 129), 0.3);
      }

      .checkout-btn:hover:not(:disabled) {
        filter: brightness(1.05);
        transform: translateY(-1px);
      }

      .cobrar-btn {
        width: 100%;
        padding: 14px;
        background: linear-gradient(
          135deg,
          var(--color-primary) 0%,
          var(--color-primary-dark, var(--color-primary)) 100%
        );
        color: var(--color-text-on-primary, #ffffff);
        font-size: 15px;
        font-weight: 700;
        box-shadow: 0 4px 14px rgba(var(--color-primary-rgb, 16, 185, 129), 0.32);
      }

      .cobrar-btn:hover:not(:disabled) {
        filter: brightness(1.05);
        transform: translateY(-1px);
      }

      .cobrar-btn:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .save-btn,
      .customer-action-btn {
        background: var(--vx-paper, #ffffff);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
        font-weight: 700;
      }

      .save-btn:hover:not(:disabled),
      .customer-action-btn:hover:not(:disabled) {
        background: var(--color-muted);
        border-color: var(--color-text-secondary);
      }



      .custom-item-btn {
        background: color-mix(in srgb, var(--color-primary) 10%, var(--color-surface));
        border: 1px solid color-mix(in srgb, var(--color-primary) 25%, var(--color-border));
        color: var(--vx-primary-text, var(--color-primary));
      }

      .custom-item-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--color-primary) 16%, var(--color-surface));
      }

      /* ── System AI tooltip (same pattern as ai-generate-btn) ── */
      .ai-tooltip {
        position: absolute;
        top: calc(100% + 8px);
        right: 0;
        padding: 6px 12px;
        border-radius: 8px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.85) 0%,
          rgba(var(--color-primary-rgb), 0.95) 50%,
          rgba(var(--color-primary-rgb), 0.85) 100%
        );
        background-size: 200% 200%;
        animation: ai-shimmer 3s ease-in-out infinite;
        color: white;
        font-size: 11px;
        white-space: nowrap;
        opacity: 0;
        pointer-events: none;
        transition:
          opacity 0.2s ease,
          transform 0.2s ease;
        transform: translateY(-4px);
        border: 1px solid rgba(255, 255, 255, 0.2);
        box-shadow:
          0 4px 12px rgba(0, 0, 0, 0.25),
          inset 0 1px 1px rgba(255, 255, 255, 0.15);
        z-index: 20;
      }

      .staff-note-btn:hover .ai-tooltip {
        opacity: 1;
        transform: translateY(0);
      }

      @keyframes ai-shimmer {
        0% {
          background-position: 0% 50%;
        }
        50% {
          background-position: 100% 50%;
        }
        100% {
          background-position: 0% 50%;
        }
      }
    `;

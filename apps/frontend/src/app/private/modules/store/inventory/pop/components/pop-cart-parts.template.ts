/**
 * QUI-1224 — piezas de la plantilla de la orden de compra que comparten la vista
 * gráfica y la de tabla. Las dos usan la misma lógica (`PopCartComponent`).
 */

/** IVA de la compra y factura escaneada adjunta. */
export const POP_CART_HEADER_NOTICES = `        <!-- IVA master toggle — "¿Esta compra tiene IVA?" -->
        <div
          class="px-5 py-2.5 bg-primary/5 border-b border-border/50 flex items-center justify-between gap-3"
        >
          <div class="flex items-center gap-2 min-w-0">
            <app-icon name="receipt" [size]="14" class="text-primary"></app-icon>
            <span class="text-xs font-medium text-text-primary truncate">
              ¿Esta compra tiene IVA?
            </span>
          </div>
          <app-toggle
            [checked]="hasVat()"
            (changed)="onHasVatToggle($event)"
            ariaLabel="¿Esta compra tiene IVA?"
          ></app-toggle>
        </div>

        <!-- QUI-855: factura escaneada adjunta a la OC (una por orden). -->
        @if (cartState()?.scan_attachment; as attachment) {
          <div
            class="px-5 py-2 border-b border-border/50 flex items-center justify-between gap-3 text-xs"
          >
            <div class="flex items-center gap-2 min-w-0">
              <app-icon name="paperclip" [size]="14" class="text-primary"></app-icon>
              <span class="truncate text-text-primary">
                Factura adjunta: {{ attachment.file_name }}
              </span>
            </div>
            <button
              type="button"
              class="shrink-0 text-text-secondary hover:text-destructive"
              (click)="removeScanAttachment()"
              aria-label="Quitar factura adjunta"
            >
              <app-icon name="trash" [size]="14"></app-icon>
            </button>
          </div>
        }

`;

/** Subtotal, descuento general, impuestos y total. */
export const POP_CART_TOTALS = `          <div class="space-y-1.5 mb-4">
            <div class="flex justify-between text-xs text-text-secondary">
              <span>{{ hasVat() ? 'Subtotal (neto)' : 'Subtotal' }}</span>
              <span class="font-medium">{{
                formatCurrency(summary()?.subtotal || 0)
              }}</span>
            </div>
            <!--
              QUI-661 — Descuento comercial GENERAL de la factura. Se muestra
              ANTES del IVA porque ese es el orden real del cálculo: el
              descuento baja la base gravable, y el IVA de abajo ya sale de la
              base rebajada. El backend lo prorratea por línea para que llegue
              también al costo capitalizado del inventario.
            -->
            <div class="flex justify-between items-center text-xs text-text-secondary">
              <span>Descuento general</span>
              <div class="flex items-center gap-2">
                <input
                  type="number"
                  data-scan-guard
                  class="w-20 px-2 py-0.5 text-right border border-border rounded bg-surface focus:outline-none focus:ring-1 focus:ring-primary"
                  [ngModel]="discountAmount()"
                  (ngModelChange)="updateGeneralDiscount($event)"
                  min="0"
                  step="0.01"
                />
                @if ((summary()?.discount_amount || 0) > 0) {
                  <span class="font-medium text-amber-600">
                    -{{ formatCurrency(summary()!.discount_amount) }}
                  </span>
                }
              </div>
            </div>
            @if (hasVat()) {
              <div class="flex justify-between text-xs text-text-secondary">
                <!-- Suma TODAS las filas (IVA + INC/ICUI/IBUA), no sólo el IVA. -->
                <span>Impuestos</span>
                <span class="font-medium">{{
                  formatCurrency(summary()?.tax_amount || 0)
                }}</span>
              </div>
            }
            <div
              class="pt-2 border-t border-border/50 flex justify-between items-center"
            >
              <span class="font-bold text-text-primary text-base"
                >Total Estimado</span
              >
              <span class="font-extrabold text-2xl text-primary tracking-tight">
                {{ formatCurrency(summary()?.total || 0) }}
              </span>
            </div>
          </div>
`;

/** Avisos y botones: borrador, crear, crear y recibir. */
export const POP_CART_ACTIONS = `          <!-- Checkout Actions -->
          @if (
            {
              loading: loading(),
              isEmpty: isEmpty(),
            };
            as actionState
          ) {
            <div
              class="relative mt-4"
              (mouseenter)="
                (actionState.loading || actionState.isEmpty) &&
                  onDisabledActionsHover(
                    actionState.loading,
                    actionState.isEmpty
                  )
              "
              (mouseleave)="hideDisabledActionsTooltip()"
            >
              <app-tooltip
                position="top"
                color="ai"
                size="sm"
                [content]="getDisabledActionsMessage(actionState.loading, actionState.isEmpty)"
                [visible]="
                  disabledActionsTooltipVisible &&
                  (actionState.loading || actionState.isEmpty)
                "
                class="!absolute left-1/2 -translate-x-1/2 top-0 z-10"
              ></app-tooltip>
              @if (!submitBlock() && receiveBlock(); as receiveMsg) {
                <p
                  class="mb-2 text-xs font-medium text-warning"
                  role="alert"
                  data-testid="pop-receive-uom-block"
                >
                  {{ receiveMsg }}
                </p>
              }
              @if (submitBlock(); as blockMsg) {
                <p
                  class="mb-2 text-xs font-medium text-warning"
                  role="alert"
                  data-testid="pop-submit-block"
                >
                  {{ blockMsg }}
                </p>
              }
              <div class="grid grid-cols-2 gap-2">
                <!-- Secondary CTAs (top row) -->
                <app-button
                  variant="outline"
                  size="sm"
                  [fullWidth]="true"
                  (clicked)="onSaveDraft()"
                  [disabled]="actionState.loading || actionState.isEmpty || !!submitBlock() || readOnly()"
                  customClasses="!h-10 !font-semibold !border-border !text-text-primary !bg-surface hover:!bg-muted/30 hover:!text-text-primary"
                >
                  Borrador
                </app-button>
                <app-button
                  variant="primary"
                  size="sm"
                  [fullWidth]="true"
                  (clicked)="onSubmitOrder()"
                  [disabled]="actionState.loading || actionState.isEmpty || !!submitBlock() || readOnly()"
                  customClasses="!h-10 !font-semibold"
                >
                  <app-icon name="file-text" [size]="18" slot="icon" ></app-icon>
                  Crear orden
                </app-button>
                <!-- Primary CTA: Create and Receive (bottom, full width) -->
                <app-button
                  class="col-span-2"
                  variant="success"
                  size="md"
                  [fullWidth]="true"
                  (clicked)="onCreateAndReceive()"
                  [disabled]="actionState.loading || actionState.isEmpty || !!submitBlock() || !!receiveBlock() || readOnly()"
                  customClasses="!h-11 !font-semibold !shadow-sm"
                >
                  Crear + Recibir
                </app-button>
              </div>
            </div>
          }
`;

/** Existencias y mínimo de la línea. */
export const POP_CART_LINE_STOCK = `                    <!-- QUI-861: actual vs mínimo para guiar la reposición. -->
                    @if (hasLineStockData(item)) {
                      <div
                        class="text-[10px] mb-2 flex items-center gap-1 flex-wrap"
                        [class.text-amber-600]="isLineLowStock(item)"
                        [class.font-semibold]="isLineLowStock(item)"
                        [class.text-text-secondary]="!isLineLowStock(item)"
                      >
                        <app-icon name="package" [size]="10"></app-icon>
                        <span>
                          Stock: {{ lineStock(item) }} / Mín: {{ lineLowStockThreshold(item) }}
                          @if (isLineLowStock(item)) {
                            <span>· Stock bajo</span>
                          }
                        </span>
                      </div>
                    }
`;

/** Descuento de la línea en % o en $. */
export const POP_CART_LINE_DISCOUNT = `                        <div class="flex items-center gap-1 mb-1">
                          <span class="text-[10px] text-text-secondary uppercase"
                            >Desc.</span
                          >
                          <div
                            class="inline-flex rounded border border-border overflow-hidden text-[10px] leading-none"
                            role="group"
                            aria-label="Modo del descuento"
                          >
                            <button
                              type="button"
                              class="px-1.5 py-0.5"
                              [class]="discountMode(item) === 'pct' ? 'bg-primary text-white' : 'bg-surface text-text-secondary'"
                              [attr.aria-pressed]="discountMode(item) === 'pct'"
                              (click)="setDiscountMode(item, 'pct')"
                            >
                              %
                            </button>
                            <button
                              type="button"
                              class="px-1.5 py-0.5"
                              [class]="discountMode(item) === 'amount' ? 'bg-primary text-white' : 'bg-surface text-text-secondary'"
                              [attr.aria-pressed]="discountMode(item) === 'amount'"
                              (click)="setDiscountMode(item, 'amount')"
                            >
                              $
                            </button>
                          </div>
                        </div>
                        @if (discountMode(item) === 'amount') {
                          <app-input
                            type="number"
                            size="sm"
                            [ngModel]="item.discount_amount ?? 0"
                            (ngModelChange)="updateDiscountAmount(item.id, $event)"
                            customInputClass="text-right !h-7 !py-0"
                            customWrapperClass="!mt-0"
                            min="0"
                            step="0.01"
                          ></app-input>
                        } @else {
                          <app-input
                            type="number"
                            size="sm"
                            [ngModel]="item.discount"
                            (ngModelChange)="updateDiscount(item.id, $event)"
                            customInputClass="text-right !h-7 !py-0"
                            customWrapperClass="!mt-0"
                            min="0"
                            max="100"
                            step="0.01"
                          ></app-input>
                        }
`;

/** Precio neto y comparación con el costo actual. */
export const POP_CART_LINE_COSTS = `                    <!--
                      QUI-661 Fase 4 — visual del descuento comercial de la
                      línea. Se muestra SOLO cuando hay descuento > 0 para no
                      añadir ruido cuando la línea no tiene rebaje. El neto
                      sale del mismo deriveLineTax que usa el servicio: una
                      sola fuente, dos consumidores (servicio y template).
                      Mobile-first: flex-wrap para que el tachado + neto + (-%)
                      quepan en pantallas estrechas sin romper la fila.
                    -->
                    @if (item.discount > 0 || (item.discount_amount ?? 0) > 0) {
                      <div
                        class="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 mt-1 text-[10px]"
                      >
                        <span class="text-text-secondary">Precio neto:</span>
                        <span class="line-through text-text-muted">
                          {{ formatCurrency(item.unit_cost) }}
                        </span>
                        <app-icon
                          name="arrow-right"
                          [size]="10"
                          class="text-text-muted"
                        ></app-icon>
                        <span class="font-semibold text-text-primary">
                          {{ formatCurrency(lineNetUnit(item)) }}
                        </span>
                        <!--
                          El descuento que llega del escáner de facturas vive en
                          DINERO (discount_amount) y deja el porcentaje en 0, así
                          que pintar sólo el porcentaje mostraba "(-0%)" sobre
                          una línea que sí estaba rebajada. Se muestra la cifra
                          que MANDA por precedencia: monto si lo hay, si no el %.
                          Sin backticks: este comentario vive DENTRO del template
                          literal del componente y una comilla invertida lo corta.
                        -->
                        @if ((item.discount_amount ?? 0) > 0) {
                          <span class="text-text-secondary">
                            (-{{ formatCurrency(item.discount_amount ?? 0) }})
                          </span>
                        } @else {
                          <span class="text-text-secondary">
                            (-{{ item.discount | number: '1.0-2' }}%)
                          </span>
                        }
                      </div>
                    }
                    <!-- Cost comparison -->
                    @if (getCostDelta(item); as delta) {
                      <div class="flex items-center gap-1.5 mt-1 text-[10px]">
                        <span class="text-text-secondary">
                          Costo actual: {{ formatCurrency(delta.currentCost) }}
                        </span>
                        <app-icon
                          name="arrow-right"
                          [size]="10"
                          class="text-text-muted"
                        ></app-icon>
                        <span class="text-text-secondary">
                          Nuevo: {{ formatCurrency(item.unit_cost) }}
                        </span>
                        <span
                          class="font-bold px-1 py-0.5 rounded"
                          [class]="
                            delta.percentage < 0
                              ? 'text-success bg-success/10'
                              : delta.percentage > 0
                                ? 'text-destructive bg-destructive/10'
                                : 'text-text-muted'
                          "
                        >
                          {{ delta.percentage > 0 ? '+' : ''
                          }}{{ delta.percentage | number: '1.1-1' }}%
                        </span>
                      </div>
                    }
`;

/** Cantidad con su unidad de compra. */
export const POP_CART_LINE_QUANTITY = `                  <div class="flex items-center gap-1.5">
                    @if (item.product.pricing_type === 'weight') {
                      <app-input
                        type="number"
                        size="sm"
                        [ngModel]="item.quantity"
                        (ngModelChange)="updateQuantity(item.id, $event)"
                        customInputClass="text-right !h-7 !py-0 !w-24"
                        customWrapperClass="!mt-0"
                        min="0.001"
                        step="0.001"
                      ></app-input>
                    } @else {
                      <app-quantity-control
                        [value]="item.quantity"
                        [min]="1"
                        [editable]="true"
                        [disabled]="loading()"
                        [size]="'sm'"
                        (valueChange)="updateQuantity(item.id, $event)"
                        (valueClamped)="onQuantityClamped($event)"
                      ></app-quantity-control>
                    }
                    @if (purchaseUnitCode(item); as unit) {
                      <span
                        class="text-xs font-semibold text-text-secondary shrink-0"
                        >{{ unit }}</span
                      >
                    }
                  </div>
`;

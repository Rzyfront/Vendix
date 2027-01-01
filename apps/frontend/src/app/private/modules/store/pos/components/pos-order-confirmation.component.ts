import {
  Component,
  input,
  output,
  inject,
  effect,
  computed,
  signal,
  untracked,
  viewChild,
  DestroyRef } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Subscription, timeout } from 'rxjs';


import {
  BadgeComponent,
  ButtonComponent,
  ModalComponent,
  IconComponent,
  ToastService } from '../../../../../shared/components';
import { PosPaymentService } from '../services/pos-payment.service';
import { PosTicketService } from '../services/pos-ticket.service';
import { formatSaleAmount } from '../utils/line-units.util';
import { POS_DATE_TIME_FORMAT, formatPosDateTime } from '../utils/pos-date-time.util';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { Store } from '@ngrx/store';
import * as InvoicingActions from '../../invoicing/state/actions/invoicing.actions';
import {
  selectDianConfigStatus,
  selectDianConfigsError,
  selectDianConfigsErrorStatus,
  selectDianConfigsLoading,
  DianConfigGateStatus,
  DianGateReason,
} from '../../invoicing/state/selectors/invoicing.selectors';
import { InvoicingNotConfiguredComponent } from '../../invoicing/components/invoicing-not-configured/invoicing-not-configured.component';
import { PosFiscalStatusComponent } from './pos-fiscal-status.component';
import { PosFiscalStatus } from '../services/pos-fiscal.service';
import { SaveRequirementsModalComponent } from '../../../../../shared/components/save-requirements-modal/save-requirements-modal.component';
import { SaveRequirement } from '../../../../../shared/components/save-requirements-modal/save-requirements.interface';
import { toEmitRequirements } from '../../invoicing/utils/invoice-emit-requirements';
import {
  EmitReadinessVerdict,
  InvoiceEmitReadinessFinding,
} from '../../invoicing/services/invoice-emit-readiness.service';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import type { PrintTrigger } from '../../../../../shared/services/print';
import {
  FISCAL_PRINT_TIMEOUT_MESSAGE,
  FISCAL_PRINT_TIMEOUT_MS,
  emitsInvoiceAutomatically,
  invoiceFailedMessage,
  invoiceIssuedMessage,
} from '../utils/fiscal-print.util';
import { SaleTicketAutoPrintService } from '../services/sale-ticket-auto-print.service';
import type { PrintOptions } from '../models/ticket.model';
import { DispatchTicketData } from '../../dispatch-ticket/models/dispatch-ticket-data.model';
import { dispatchTicketLineTexts } from '../../dispatch-ticket/utils/dispatch-ticket-line.util';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  DispatchMethodSelectorModalComponent,
  DispatchMethod,
} from '../../orders/components/dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import { CourierNameModalComponent } from '../../orders/components/courier-name-modal/courier-name-modal.component';
import { DispatchBlockedModalComponent } from '../../orders/components/dispatch-blocked-modal/dispatch-blocked-modal.component';
import { GenerateDispatchWizardComponent } from '../../orders/components/generate-dispatch-wizard/generate-dispatch-wizard.component';
import type { DispatchNote } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import { OrderDispatchFlowService } from '../../orders/services/order-dispatch-flow.service';
import {
  StoreOrdersService,
  CreateAddressPayload,
  UpdateAddressPayload,
} from '../../orders/services/store-orders.service';
import { ShippingAddressModalComponent } from '../../orders/components/shipping-address-modal/shipping-address-modal.component';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { saleKitchenTicketIds } from '../utils/sale-kitchen-tickets.util';
import { cartOptionLines } from '../models/cart.model';
import { orderDiscountRows, OrderDiscountRows } from '../../orders/utils/order-discount-rows.util';
import type { CartDiscountRows } from '../utils/pos-discount-tax.util';
import { panelHour } from '../../../../../shared/utils/panel-reading.util';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import { LoyaltySaleResultComponent } from '../../loyalty-counter/loyalty-sale-result.component';

@Component({
  selector: 'app-pos-order-confirmation',
  standalone: true,
  imports: [
    BadgeComponent,
    ButtonComponent,
    ModalComponent,
    IconComponent,
    InvoicingNotConfiguredComponent,
    PosFiscalStatusComponent,
    SaveRequirementsModalComponent,
    DispatchMethodSelectorModalComponent,
    CourierNameModalComponent,
    DispatchBlockedModalComponent,
    GenerateDispatchWizardComponent,
    ShippingAddressModalComponent,
    LoyaltySaleResultComponent,
],
  providers: [OrderDispatchFlowService],
  template: `
    <app-modal
      [isOpen]="isOpen() && !isDispatchFlowOpen()"
      [size]="'md'"
      [showCloseButton]="true"
      [title]="derivedModalTitle()"
      [subtitle]="derivedModalSubtitle()"
      (closed)="onModalClosed()"
      [dialog]="true"
      >
      <div slot="header"
        class="confirm-header-icon">
        <app-icon name="check-circle" [size]="24"></app-icon>
      </div>
    
      <!-- Ticket Visual Representation -->
      <div class="confirm-wrap print:max-w-none">
        <div class="confirm-receipt">
          <!-- Stitch paso 6 — acento superior sólido success. -->
          <div class="confirm-receipt-accent"></div>
    
          <div class="confirm-store">
            <h3 class="confirm-store-name">
              Vendix POS
            </h3>
            <p class="confirm-store-sub">
              Sistema de Punto de Venta
            </p>
          </div>
    
          <div class="confirm-meta">
            <div class="confirm-row">
              <span class="confirm-label">Fecha:</span>
              <span class="confirm-value">{{ derivedCurrentDate() }}</span>
            </div>
            <div class="confirm-row">
              <span class="confirm-label">Cajero:</span>
              <span class="confirm-value">{{ cashierName }}</span>
            </div>
            @if (derivedCustomerName()) {
              <div class="confirm-row">
                <span class="confirm-label">Cliente:</span>
                <span class="confirm-value">{{ derivedCustomerName() }}</span>
              </div>
            }
          </div>
    
          <!-- Items Table -->
          <div class="confirm-items">
            <div class="confirm-items-head">
              <span>Producto</span>
              <span>Total</span>
            </div>
            <div class="confirm-items-body">
              @for (item of derivedOrderItems(); track item) {
                <div class="confirm-item">
                  <div class="confirm-item-main">
                    <span class="confirm-item-name">{{ item.name }}</span>
	                    <span class="confirm-item-detail">
	                      @if (item.is_weight_product) {
	                        {{ item.weight }} {{ item.weight_unit }} x {{ formatCurrency(item.unitPrice) }}/{{ item.weight_unit }}
	                      } @else if (item.saleUnitCode && item.saleQuantity != null) {
	                        <!-- QUI-648: la misma escala que capturó el cajero. -->
	                        {{ formatSaleAmount(item.saleQuantity) }} {{ item.saleUnitCode }} x {{ formatCurrency(item.unitPrice) }}@if (item.priceUnitCode) {/{{ item.priceUnitCode }}}
	                      } @else {
	                        {{ item.quantity }}x {{ formatCurrency(item.unitPrice) }}
	                      }
	                    </span>
	                    <!-- QUI-994: adiciones con su nota, mismo formato del carrito. -->
	                    @if (item.optionLines.length) {
	                      <ul class="mt-0.5 flex flex-col gap-0.5" aria-label="Adiciones de la línea">
	                        @for (opt of item.optionLines; track $index) {
	                          <li class="text-xs leading-tight text-text-secondary">
	                            <span class="font-semibold text-text-primary">+ {{ opt.label }}</span>
	                            @if (opt.note) {
	                              <span class="italic"> — {{ opt.note }}</span>
	                            }
	                          </li>
	                        }
	                      </ul>
	                    }
	                    @if (item.appliedPriceTierName) {
	                      <app-badge variant="warning" size="xs" class="confirm-item-badge">
	                        Tarifa: {{ item.appliedPriceTierName }}
	                      </app-badge>
	                    }
	                    @if (item.isPackageUnit && item.unitsPerPackage > 1) {
	                      <app-badge variant="info" size="xs" class="confirm-item-badge">
	                        {{ item.quantity }} {{ item.quantity === 1 ? 'paquete' : 'paquetes' }}
	                        = {{ item.quantity * item.unitsPerPackage }} unid (Caja ×{{ item.unitsPerPackage }})
	                      </app-badge>
	                    }
	                  </div>
                  <span class="confirm-item-total">{{ formatCurrency(item.totalPrice) }}</span>
                </div>
              }
            </div>
          </div>
    
          <!-- Summary -->
          <!-- F-134 (C.9, major — revisión 2026-09-14) -->
          <div class="confirm-summary" aria-live="polite" aria-atomic="true">
            @if (showSubtotal) {
              <div class="confirm-sum-row">
                <span>Subtotal:</span>
                <span>{{ formatCurrency(orderSubtotal) }}</span>
              </div>
            }
            @for (promo of derivedAppliedPromotions(); track promo.promotion_id || promo.id || promo.name) {
              <div class="confirm-sum-row confirm-sum-promo">
                <span class="confirm-sum-promo-name">
                  <app-icon name="tag" [size]="12"></app-icon>
                  {{ promo.name }}
                  @if (promo.code) {
                    <span class="confirm-sum-promo-code">({{ promo.code }})</span>
                  }
                </span>
                <span class="confirm-sum-promo-amount">-{{ formatCurrency(discountRows().promotions[$index]) }}</span>
              </div>
            }
            @for (cp of derivedAppliedCoupons(); track cp.coupon_id || cp.id || cp.code) {
              <div class="confirm-sum-row confirm-sum-promo">
                <span class="confirm-sum-promo-name">
                  <app-icon name="ticket" [size]="12"></app-icon>
                  Cupón <strong>{{ cp.code }}</strong>
                </span>
                <span class="confirm-sum-promo-amount">-{{ formatCurrency(discountRows().coupons[$index]) }}</span>
              </div>
            }
            @if (discountRows().other > 0) {
              <div class="confirm-sum-row confirm-sum-discount">
                <span>{{ derivedAppliedPromotions().length || derivedAppliedCoupons().length ? 'Otro descuento:' : 'Descuento total:' }}</span>
                <span>-{{ formatCurrency(discountRows().other) }}</span>
              </div>
            }
            @if (printsVatBreakdown()) {
              <div class="confirm-sum-row">
                <span>Impuesto:</span>
                <span>{{ formatCurrency(orderTax) }}</span>
              </div>
            }
            @if (derivedOrderShipping() > 0) {
              <div class="confirm-sum-row" data-testid="confirm-shipping">
                <span>Envío:</span>
                <span>{{ formatCurrency(derivedOrderShipping()) }}</span>
              </div>
            }
            @if (derivedOrderTip() > 0) {
              <div class="confirm-sum-row" data-testid="confirm-tip">
                <span>Propina:</span>
                <span>{{ formatCurrency(derivedOrderTip()) }}</span>
              </div>
            }
            <div class="confirm-grand">
              <span class="confirm-grand-label">Total:</span>
              <span class="confirm-grand-amount">{{ formatCurrency(orderTotal) }}</span>
            </div>
            <!-- S7 — orden abonada: el abono y el saldo quedan a la vista. -->
            @if (isPartialOrder()) {
              <div class="confirm-sum-row confirm-partial-paid">
                <span>Abono:</span>
                <span>{{ formatCurrency(orderAmountPaid) }}</span>
              </div>
              <div class="confirm-sum-row confirm-partial-balance">
                <span><strong>Saldo pendiente:</strong></span>
                <span><strong>{{ formatCurrency(orderBalance) }}</strong></span>
              </div>
            }
            <!-- QUI-1436 — venta a crédito: lo abonado y lo que queda debiendo.
                 Sin «Cobrar saldo»: esa deuda se abona desde Cartera. -->
            @if (creditBalance(); as credit) {
              @if (credit.interest > 0) {
                <div class="confirm-sum-row" data-testid="confirm-credit-interest">
                  <span>Intereses:</span>
                  <span>{{ formatCurrency(credit.interest) }}</span>
                </div>
              }
              @if (credit.paid > 0) {
                <div class="confirm-sum-row" data-testid="confirm-credit-paid">
                  <span>Abono:</span>
                  <span>{{ formatCurrency(credit.paid) }}</span>
                </div>
              }
              <div class="confirm-sum-row" data-testid="confirm-credit-balance">
                <span><strong>Saldo pendiente:</strong></span>
                <span><strong>{{ formatCurrency(credit.balance) }}</strong></span>
              </div>
            }
            <!-- QUI-576 — el cliente agente retenedor retuvo parte del total:
                 se cobró el neto. Esta fila explica la diferencia entre el
                 Total y lo cobrado que aparece abajo. -->
            @if (withholdingTotal() > 0) {
              <div class="confirm-sum-row">
                <span>Retención del cliente:</span>
                <span>-{{ formatCurrency(withholdingTotal()) }}</span>
              </div>
            }
          </div>
    
          <app-loyalty-sale-result [orderId]="paidOrderId()" />

          <!-- Payment Info -->
          <!-- B15(3) — cobro multimétodo: antes solo se mostraba paymentInfo
               (el primer tramo, data.payment); con 2+ tramos se muestra el
               desglose completo (paymentBreakdown, ya calculado en
               resetStaleInvoiceState pero nunca renderizado) más el total
               pagado y, si hubo tramo en efectivo, recibido/vuelto reales. -->
          @if (paymentBreakdown && paymentBreakdown.length > 1) {
            <div class="confirm-payment">
              @for (leg of paymentBreakdown; track $index) {
                <div class="confirm-payment-row">
                  <div class="confirm-payment-method">
                    <app-icon name="credit-card" [size]="16"></app-icon>
                    <span class="confirm-payment-method-name">{{ leg.label }}:</span>
                  </div>
                  <span class="confirm-payment-amount">{{ formatCurrency(leg.amount) }}</span>
                </div>
              }
              <div class="confirm-payment-row confirm-payment-row--total">
                <span class="confirm-payment-method-name">Total pagado:</span>
                <span class="confirm-payment-amount">{{ formatCurrency(multiPaymentTotalPaid) }}</span>
              </div>
              @if (multiPaymentChange > 0) {
                <div class="confirm-payment-row">
                  <span class="confirm-payment-method-name">Efectivo recibido:</span>
                  <span class="confirm-payment-amount">{{ formatCurrency(multiPaymentReceived) }}</span>
                </div>
                <div class="confirm-payment-row">
                  <span class="confirm-payment-method-name">Vuelto:</span>
                  <span class="confirm-payment-amount">{{ formatCurrency(multiPaymentChange) }}</span>
                </div>
              }
            </div>
          } @else if (paymentInfo) {
            <div class="confirm-payment">
              <div class="confirm-payment-row">
                <div class="confirm-payment-method">
                  <app-icon name="credit-card" [size]="16"></app-icon>
                  <span class="confirm-payment-method-name">{{ paymentInfo.method }}:</span>
                </div>
                <span class="confirm-payment-amount">{{ formatCurrency(paymentInfo.amount) }}</span>
              </div>
              @if ((paymentInfo.change ?? 0) > 0) {
                <!-- T8 (demo 11-nov) — con vuelto, el cajero ve el billete que
                     recibió, no solo lo cobrado ($25.000 con $30.000 → 30.000). -->
                <div class="confirm-payment-row">
                  <span class="confirm-payment-method-name">Efectivo recibido:</span>
                  <span class="confirm-payment-amount">{{ formatCurrency(scalarCashReceived) }}</span>
                </div>
                <div class="confirm-payment-row">
                  <span class="confirm-payment-method-name">Vuelto:</span>
                  <span class="confirm-payment-amount">{{ formatCurrency(paymentInfo.change) }}</span>
                </div>
              }
            </div>
          }
        </div>
      </div>

      <!-- Estado fiscal de la venta. Va FUERA del recibo (print:hidden) porque
           es información de operación, no parte del documento que se entrega, y
           porque el ticket ya declara por su cuenta si es copia informativa.
           Nunca abre nada: informa mientras el cajero sigue trabajando. -->
      <div class="confirm-wrap confirm-fiscal print:hidden">
        @if (fiscalFallbackNotice()) {
          <div class="confirm-contingency" role="alert">
            <div class="confirm-contingency-body">
              <app-icon name="alert-triangle" [size]="16" class="confirm-contingency-icon"></app-icon>
              <div>
                <span class="confirm-contingency-title">Comprobante de contingencia</span>
                <span>{{ fiscalFallbackNotice() }}</span>
              </div>
            </div>
          </div>
        }

        <!-- SIN ACENTOS GRAVES ACÁ: este comentario vive DENTRO del literal
             del template, y un acento grave lo CIERRA. La paridad del resto
             del archivo se descuadra y el compilador reporta una cascada
             (NG1002 sobre el decorador, TS1005, "Cannot find name 'styles'",
             aridad falsa en otros archivos) en sitios que no tienen nada mal.

             El isOpen() del binding de abajo no es decoración: el contenido
             proyectado en un modal se instancia aunque el modal esté cerrado,
             así que sin él el indicador seguiría sondeando en segundo plano
             después de que el cajero pasó a la siguiente venta. -->
        <app-pos-fiscal-status
          [orderId]="isOpen() && orderId ? +orderId : null"
          (statusChanged)="onFiscalStatus($event)"
        ></app-pos-fiscal-status>

        @if (fiscalRequirements().length > 0) {
          <div class="confirm-contingency" role="alert" data-testid="fiscal-requirements">
            <div class="confirm-contingency-body">
              <app-icon name="alert-triangle" [size]="16" class="confirm-contingency-icon"></app-icon>
              <div>
                <span class="confirm-contingency-title">Para emitir la factura falta:</span>
                <ul>
                  @for (req of fiscalRequirements(); track req.id) {
                    <li>
                      <strong>{{ req.label }}</strong>
                      <span> {{ req.reason }}</span>
                      @if (req.action?.kind === 'navigate') {
                        <app-button variant="ghost" size="sm" (clicked)="onRequirementAction(req)">
                          {{ req.action?.label }}
                        </app-button>
                      }
                    </li>
                  }
                </ul>
                <app-button variant="outline" size="sm" (clicked)="showRequirementsModal.set(true)">
                  Ver qué falta
                </app-button>
              </div>
            </div>
          </div>
        }
      </div>

      @if (showRequirementsModal()) {
        <app-save-requirements-modal
          [(isOpen)]="showRequirementsModal"
          [requirements]="fiscalRequirements()"
          (action)="onRequirementAction($event)"
        ></app-save-requirements-modal>
      }

      <div slot="footer" class="confirm-footer">
        <!-- CTA Primario: full-width, prominente -->
        <app-button
          variant="primary"
          size="lg"
          [fullWidth]="true"
          (clicked)="startNewSale()"
          >
          <app-icon name="plus" [size]="20" slot="icon" ></app-icon>
          Nueva compra
        </app-button>
    
        <!-- QUI-1358 — comanda de la venta (restaurante con cocina física o
             híbrida). Fila propia y con texto también en móvil: en la fila de
             abajo solo se ven iconos y se confundiría con «Imprimir». -->
        @if (showKitchenPrint()) {
          <app-button
            variant="outline"
            size="md"
            [fullWidth]="true"
            data-testid="confirm-kitchen-print"
            (clicked)="printKitchenTickets()"
            [loading]="kitchenPrintBusy()"
            [showTextWhileLoading]="true"
            title="Imprimir la comanda de cocina de esta venta"
          >
            <app-icon name="chef-hat" [size]="16" slot="icon"></app-icon>
            Imprimir comanda
          </app-button>
        }

        <!-- Acciones secundarias: ghost, compactos, en fila -->
        <div class="confirm-footer-row">
          @if (isPartialOrder() && orderId) {
            <app-button variant="ghost" [size]="footerRowSize()" (clicked)="onCollectBalance()" title="Cobrar el saldo pendiente">
              <app-icon name="banknote" [size]="16" slot="icon" ></app-icon>
              <span class="hidden sm:inline">Cobrar saldo</span>
            </app-button>
          }
          <!-- R1: Imprimir, Factura y Ver detalle SIEMPRE visibles y habilitados.
               Ningún estado (pago, carga de la config DIAN, estado fiscal,
               espera de la auto-impresión) los apaga: si un clic no puede hacer
               su acción, responde con un toast. Sólo el loading de su propia
               acción en vuelo ignora el segundo clic, y toda espera tiene salida. -->
          <app-button
            variant="ghost"
            [size]="footerRowSize()"
            data-testid="confirm-print"
            (clicked)="printReceipt()"
            [loading]="printing()"
            title="Imprimir el ticket de esta venta"
          >
            <app-icon name="printer" [size]="16" slot="icon" ></app-icon>
            <span class="hidden sm:inline">Imprimir</span>
          </app-button>
    
          <!-- Emite el documento de verdad (no sólo crea el borrador). Sobre una
               factura ya aceptada NO reemite (sería un hecho económico
               distinto): la reimprime. Con un envío en curso consulta. -->
          <app-button variant="ghost" [size]="footerRowSize()" data-testid="confirm-invoice" (clicked)="createInvoice()" [loading]="creatingInvoice()" [title]="invoiceButtonTitle()">
            <app-icon name="file-text" [size]="16" slot="icon" ></app-icon>
            <span class="hidden sm:inline">Factura</span>
          </app-button>
    
          <!-- Separador visual entre categorías -->
          <div class="confirm-footer-sep"></div>
    
          @if (derivedIsShippingSale() && orderId) {
            <app-button variant="ghost" [size]="footerRowSize()" (clicked)="dispatchOrder()" [loading]="dispatching()" title="Enviar la orden a despacho">
              <app-icon name="send" [size]="16" slot="icon" ></app-icon>
              <span class="hidden sm:inline">Despachar</span>
            </app-button>
          }

          <app-button variant="ghost" [size]="footerRowSize()" data-testid="confirm-detail" (clicked)="goToOrderDetail()" title="Ver detalle de la orden">
            <app-icon name="external-link" [size]="16" slot="icon" ></app-icon>
            <span class="hidden sm:inline">Ver detalle</span>
          </app-button>
        </div>

      </div>
    </app-modal>

    @defer (when isNotConfiguredModalOpen()) {
      <app-invoicing-not-configured
        [(isOpen)]="isNotConfiguredModalOpen"
        [reason]="notConfiguredReason()"
      ></app-invoicing-not-configured>
    }

    <!-- QUI-844 — selector del método de despacho (solo opciones habilitadas) -->
    <app-dispatch-method-selector-modal
      [isOpen]="showDispatchSelector()"
      [enabledMethods]="enabledDispatchMethods()"
      (selected)="onDispatchMethodSelected($event)"
      (closed)="showDispatchSelector.set(false)"
    ></app-dispatch-method-selector-modal>

    <!-- Nombre del domiciliario para "Entrega completa" -->
    <app-courier-name-modal
      [isOpen]="showCourierNameModal()"
      (isOpenChange)="showCourierNameModal.set($event)"
      [orderNumber]="deliveryOrderNumber()"
      [notice]="deliveryNotice()"
      (confirmed)="onCourierNameConfirmed($event)"
      (closed)="onCourierNameClosed()"
    ></app-courier-name-modal>

    <app-dispatch-blocked-modal
      [block]="dispatchBlock()"
      (closed)="dispatchBlock.set(null)"
    ></app-dispatch-blocked-modal>

    <!-- Wizard de remisión con ruta (orden completa con relaciones) -->
    <app-generate-dispatch-wizard
      [isOpen]="showDispatchModal()"
      [order]="fullDispatchOrder()"
      (generated)="onDispatchGenerated($event)"
      (requestAddress)="onDispatchNeedsAddress()"
      (closed)="showDispatchModal.set(false)"
    ></app-generate-dispatch-wizard>

    <!-- Dirección de envío dentro del flujo POS -->
    @if (showShippingAddressModal()) {
      <app-shipping-address-modal
        [customerId]="fullDispatchOrder()?.customer_id ?? null"
        [customerName]="derivedCustomerName()"
        [saving]="savingShippingAddress()"
        [addressId]="editingAddressId()"
        [initialAddress]="editingInitialAddress()"
        (close)="showShippingAddressModal.set(false)"
        (submitForm)="onDispatchAddressSubmit($event)"
        (submitEdit)="onDispatchAddressEdit($event)"
        (locationSelected)="onDispatchLocationSelected($event)"
      ></app-shipping-address-modal>
    }

    <!-- Aquí NO hay modal de requisitos fiscales ligado al singleton, y es
         deliberado. El modal local de «Ver qué falta» sólo se monta a pedido
         del cajero (showRequirementsModal). Ver la nota "SIN MODAL DE REQUISITOS FISCALES" en la clase. -->
    `,
  styles: [
    `
      :host {
        display: block;
      }

      /* Stitch paso 6 — confirmación post-venta estilo panel: card sólida
         radius 16 con acento success, jerarquía de totales como la pantalla
         Stitch (etiqueta + monto grande a la derecha). Textos informativos
         en neutral-600 (text-secondary falla AA); montos en text-primary. */
      .confirm-wrap {
        max-width: 28rem;
        margin-left: auto;
        margin-right: auto;
      }

      .confirm-fiscal {
        margin-top: 16px;
      }

      .confirm-header-icon {
        width: 40px;
        height: 40px;
        border-radius: 999px;
        background: var(--color-success-50);
        color: var(--color-success-700);
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }

      .confirm-receipt {
        position: relative;
        overflow: hidden;
        background: var(--color-surface);
        border: 1.5px solid var(--color-border);
        border-radius: 16px;
        padding: 24px;
      }

      .confirm-receipt-accent {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: 4px;
        background: var(--color-success);
      }

      .confirm-store {
        text-align: center;
        border-bottom: 1px solid var(--color-border);
        padding-bottom: 24px;
        margin-bottom: 24px;
      }

      .confirm-store-name {
        font-size: 20px;
        font-weight: 700;
        letter-spacing: -0.01em;
        color: var(--color-text-primary);
        margin: 0;
      }

      .confirm-store-sub {
        font-size: 14px;
        font-weight: 500;
        color: var(--color-neutral-600);
        margin: 4px 0 0;
      }

      .confirm-meta {
        display: flex;
        flex-direction: column;
        gap: 12px;
        margin-bottom: 24px;
        font-size: 14px;
      }

      .confirm-row {
        display: flex;
        justify-content: space-between;
        gap: 12px;
      }

      .confirm-label {
        color: var(--color-neutral-600);
      }

      .confirm-value {
        font-weight: 500;
        color: var(--color-text-primary);
        text-align: right;
      }

      .confirm-items {
        display: flex;
        flex-direction: column;
        gap: 16px;
        margin-bottom: 24px;
      }

      .confirm-items-head {
        display: flex;
        justify-content: space-between;
        font-size: 12px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--color-neutral-600);
        padding-bottom: 8px;
        border-bottom: 1px solid var(--color-border);
      }

      .confirm-items-body {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .confirm-item {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        font-size: 14px;
      }

      .confirm-item-main {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        min-width: 0;
      }

      .confirm-item-name {
        font-weight: 500;
        color: var(--color-text-primary);
      }

      .confirm-item-detail {
        font-size: 12px;
        color: var(--color-neutral-600);
      }

      .confirm-item-badge {
        margin-top: 4px;
      }

      .confirm-item-total {
        font-weight: 700;
        color: var(--color-text-primary);
        white-space: nowrap;
      }

      .confirm-summary {
        padding-top: 16px;
        border-top: 1px solid var(--color-border);
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .confirm-sum-row {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        font-size: 14px;
        color: var(--color-neutral-600);
      }

      .confirm-sum-row > span:last-child {
        flex-shrink: 0;
        white-space: nowrap;
      }

      .confirm-sum-promo {
        font-size: 12px;
        color: var(--color-success-700);
      }

      .confirm-sum-promo-name {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        flex-wrap: wrap;
        overflow-wrap: anywhere;
      }

      .confirm-sum-promo-code {
        opacity: 0.75;
      }

      .confirm-sum-promo-amount {
        font-weight: 500;
        white-space: nowrap;
      }

      .confirm-sum-discount {
        font-weight: 500;
        color: var(--color-error-700);
      }

      .confirm-grand {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        padding-top: 12px;
        margin-top: 8px;
        border-top: 1px solid var(--color-border);
      }

      .confirm-grand-label {
        font-size: 18px;
        font-weight: 700;
        color: var(--color-text-primary);
      }

      .confirm-grand-amount {
        font-size: 24px;
        font-weight: 800;
        color: var(--color-text-primary);
      }

      .confirm-payment {
        margin-top: 24px;
        padding-top: 16px;
        border-top: 1px solid var(--color-border);
      }

      .confirm-payment-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        font-size: 14px;
        background: var(--color-surface-secondary);
        border-radius: 12px;
        padding: 12px 16px;
      }

      .confirm-payment-method {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--color-neutral-600);
      }

      .confirm-payment-method-name {
        font-weight: 500;
      }

      .confirm-payment-amount {
        font-weight: 700;
        color: var(--color-text-primary);
      }

      .confirm-contingency {
        margin-bottom: 12px;
        border-radius: 12px;
        border: 1px solid var(--color-warning-200);
        background: var(--color-warning-50);
        padding: 12px;
        font-size: 12px;
        line-height: 1.4;
        color: var(--color-warning-800);
      }

      .confirm-contingency-body {
        display: flex;
        align-items: flex-start;
        gap: 8px;
      }

      .confirm-contingency-icon {
        margin-top: 2px;
        flex-shrink: 0;
        color: var(--color-warning-700);
      }

      .confirm-contingency-title {
        font-weight: 600;
        display: block;
        margin-bottom: 2px;
      }

      .confirm-footer {
        display: flex;
        flex-direction: column;
        gap: 12px;
        width: 100%;
      }

      .confirm-footer-row {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
      }

      .confirm-footer-sep {
        width: 1px;
        height: 20px;
        background: var(--color-border);
        margin-left: 4px;
        margin-right: 4px;
      }

      @media print {
        .confirm-wrap {
          max-width: none;
        }
      }
    `,
  ] })
/**
 * SIN MODAL DE REQUISITOS FISCALES — Y ES DELIBERADO.
 *
 * Aquí vivía un `<app-save-requirements-modal>` enlazado con `[(isOpen)]` al
 * SINGLETON de raíz `FiscalRequirementsService`. Ningún camino del POS lo abría
 * a propósito: lo abría `invoicing.effects.ts` (`report()` →
 * `fiscalReq.presentFiscalError(error)`) ante CUALQUIER 4xx fiscal de CUALQUIER
 * efecto de facturación, viniera o no de esta pantalla.
 *
 * Y esta pantalla se monta con el POS —no está diferida; sólo su `app-modal`
 * interno se abre con `isOpen()`—, así que ese modal quedaba armado durante
 * toda la sesión de caja. Un fallo fiscal de fondo le tapaba la pantalla al
 * cajero con la venta YA COBRADA: exactamente lo que el carril del POS no puede
 * hacer.
 *
 * En el POS el estado fiscal lo cuenta el indicador NO MODAL
 * `app-pos-fiscal-status`, que ya imprime el problema y su corrección sin
 * interrumpir la caja. El modal de requisitos sigue montado donde corresponde
 * —`fiscal-operations.component.ts` y las pantallas de facturación—, que es el
 * carril donde bloquear ANTES de gastar numeración es el comportamiento
 * correcto.
 */
export class PosOrderConfirmationComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input<boolean>(false);
  readonly orderData = input<any>(null);
  readonly closed = output<void>();
  readonly newSale = output<void>();
  /**
   * «Cobrar saldo» of an abonada order. The host opens the existing
   * pay-existing-order path (`flow/pay`) with this order and balance.
   */
  readonly collectBalance = output<{ orderId: string; balance: number }>();
  private readonly router = inject(Router);
  readonly showRequirementsModal = signal(false);
  readonly viewDetail = output<string>();

  /** Loading del botón «Imprimir»: señal porque el template la lee (zoneless). */
  readonly printing = signal(false);
  /**
   * Loading del botón «Factura». Es señal —y no un campo plano como sus dos
   * vecinos— porque ahora lo apaga la respuesta del indicador fiscal, que llega
   * por un `output()` y no por el `await` que lo encendía.
   */
  readonly creatingInvoice = signal(false);
  private readonly dispatchFlow = inject(OrderDispatchFlowService).connect({
    orderId: () => this.orderId,
    completed: () => this.startNewSale(),
  });
  /** Loading del botón "Despachar" (envío al pool de reparto). */
  readonly dispatching = this.dispatchFlow.dispatching;

  /**
   * Señal que indica si la auto-impresión está en espera de que la DIAN
   * emita la Factura Electrónica para no imprimir un tiquete borrador prematuro.
   */
  readonly awaitingFiscalPrint = signal<boolean>(false);

  /**
   * Mensaje explicativo cuando la emisión falló o excedió el tiempo límite y
   * se degradó a imprimir un tiquete de venta de contingencia.
   */
  readonly fiscalFallbackNotice = signal<string | null>(null);

  /** Temporizador de salvaguarda de 10s para no bloquear la caja ante caídas de la DIAN. */
  private fiscalPrintTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Tope del loading de «Factura». Mayor que `PosFiscalService.EMIT_TIMEOUT_MS`
   * (45 s) para que normalmente lo apague la respuesta (o su timeout, que
   * responde `pending`); éste es el seguro de que el botón NUNCA queda pegado.
   */
  static readonly INVOICE_ACTION_TIMEOUT_MS = 50_000;
  /** Tope de la espera a que termine de cargar la configuración DIAN. */
  static readonly INVOICE_CONFIG_WAIT_MS = 15_000;
  /** Tope del loading de «Imprimir» si el servicio de impresión no contesta. */
  static readonly PRINT_ACTION_TIMEOUT_MS = 30_000;
  private invoiceWatchdog: ReturnType<typeof setTimeout> | null = null;
  private printWatchdog: ReturnType<typeof setTimeout> | null = null;
  /** El clic en «Factura» espera a que termine la carga de la config DIAN. */
  private readonly invoiceAwaitingConfig = signal(false);
  /** El clic en «Factura» espera la consulta del indicador que ya estaba en vuelo. */
  private invoiceAwaitingStatus = false;

  // CP-POS-MODAL-SCOPE-001 / Phase F.8 v3 — derived `computed()` signals from
  // `orderData()` instead of an `effect()` side-effect that writes to plain
  // signal fields. Two failed prior fixes:
  //   - setTimeout(0): still tripped NG0100 because the effect ran during
  //     CD and the deferred write reached the next cycle's stale check.
  //   - signal<any>('') with set() in the effect: same problem — the signal
  //     value at first render was '' and then became the populated value,
  //     and Angular's expression-change guard fired before the new value
  //     could be picked up.
  // `computed()` re-evaluates inside the SAME CD cycle as the template read,
  // so Angular always sees the latest `orderData()` value when it
  // re-checks the binding. No stale value, no NG0100. The plain field
  // mirrors stay as a single-shot convenience for legacy callers.
  readonly derivedOrderNumber = computed(() => {
    const d = this.orderData();
    return d?.order_number || d?.number || 'N/A';
  });
  // CP-POS-MODAL-SCOPE-001 / Phase F.12 — distinguish draft vs sale in
  // the confirmation modal copy so the cashier doesn't read a draft save
  // as a fiscal sale. Draft = state in ['draft', 'created'] with no
  // payment row; anything else with a payment row is a sale.
  readonly derivedIsShippingSale = computed(() => {
    const order = this.orderData();
    if (!order) return false;
    if (order.isShippingSale) return true;

    // El flujo estándar de cobro devuelve delivery_type desde la orden, pero
    // no siempre agrega la marca temporal `isShippingSale` que usa el flujo
    // del wizard. El tipo persistido es la fuente fiable para habilitar el
    // despacho. Un borrador todavía no se puede despachar.
    const state = (order.state || order.status || '').toString().toLowerCase();
    return order.delivery_type === 'home_delivery' &&
      state !== 'draft' &&
      state !== 'created';
  });
  /** Recoger en la tienda pasa por el flujo de envío, pero no va a domicilio. */
  private readonly isPickupSale = computed(() => {
    const order = this.orderData();
    return order?.isPickupSale === true || order?.delivery_type === 'pickup';
  });
  /** Con las cinco acciones (abono con envío) el tamaño normal corta los textos. */
  readonly footerRowSize = computed<'sm' | 'md'>(() =>
    this.derivedIsShippingSale() && this.isPartialOrder() ? 'sm' : 'md',
  );
  /** QUI-1488 — la venta quedó pendiente hasta que la transferencia llegue al banco. */
  readonly awaitsTransfer = computed(() => this.orderData()?.awaiting_transfer === true);
  private readonly loyalty = inject(LoyaltyCounterService);
  /** QUI-1492 — la venta pagada cuyo resultado se le muestra al cliente con tarjeta. */
  readonly paidOrderId = computed(() =>
    this.isOpen() && this.derivedIsPaid() ? Number(this.orderData()?.id) || null : null,
  );

  readonly derivedIsPaid = computed(() => {
    const d = this.orderData();
    if (!d) return false;
    // Explicit draft flag from POS draft-saved flow (onCreateOrderConfirmed)
    if (d.isCreateOrder === true) return false;
    if (this.awaitsTransfer()) return false;

    const state = (d.state || d.status || '').toString().toLowerCase();
    const isTerminalPaidState =
      state === 'finished' || state === 'processing' || state === 'completed';
    const hasPaymentStatus =
      d.payment_status === 'succeeded' || d.payment_status === 'paid';
    const hasPaymentObject =
      !!d.payment && typeof d.payment === 'object';
    const hasPaymentsArray =
      Array.isArray(d.payments) && d.payments.length > 0;
    const isCredit = !!d.isCreditSale;
    const isShipping =
      !!d.isShippingSale || this.derivedIsShippingSale();

    return (
      isTerminalPaidState ||
      hasPaymentStatus ||
      hasPaymentObject ||
      hasPaymentsArray ||
      isCredit ||
      isShipping
    );
  });
  readonly derivedModalTitle = computed(() => {
    if (this.derivedIsShippingSale()) {
      return this.isPickupSale() ? '¡Pedido para Recoger!' : '¡Pedido con Envío!';
    }
    if (this.awaitsTransfer()) return 'Transferencia por verificar';
    return this.derivedIsPaid()
      ? '¡Venta Completada!'
      : '¡Orden Guardada!';
  });
  readonly derivedModalSubtitle = computed(() => {
    if (this.derivedIsShippingSale() && this.isPickupSale()) {
      return `Pedido #${this.derivedOrderNumber()} registrado para recoger en la tienda.`;
    }
    if (this.derivedIsShippingSale()) {
      return `Pedido #${this.derivedOrderNumber()} registrado con envío a domicilio. Listo para despacho.`;
    }
    if (this.awaitsTransfer()) {
      return `Orden #${this.derivedOrderNumber()} pendiente de pago. Queda pagada al verificar la transferencia en Pagos.`;
    }
    return (
      (this.derivedIsPaid() ? 'Orden #' : 'Borrador #') +
      this.derivedOrderNumber() +
      (this.derivedIsPaid()
        ? ' procesada exitosamente'
        : ' guardado. Puedes volver a modificarla antes de cobrar.')
    );
  });
  // QUI-1070: mismo formato que el tiquete impreso (a. m./p. m., sin
  // segundos) y en la zona horaria de la tienda, no la del navegador.
  readonly derivedCurrentDate = computed(() =>
    formatPosDateTime(
      this.orderData()?.created_at,
      this.settingsFacade.timezone(),
      panelHour(POS_DATE_TIME_FORMAT),
    ),
  );
  readonly derivedCustomerName = computed(() => {
    const d = this.orderData();
    if (!d) return 'Consumidor Final';
    if (d.customer_name) return d.customer_name;
    if (d.customer?.first_name) {
      return `${d.customer.first_name} ${d.customer.last_name || ''}`.trim();
    }
    if (d.customer?.name) return d.customer.name;
    if (d.customer?.business_name) return d.customer.business_name;
    // ADR-9: `customer_alias` es etiqueta de venta rápida (cliente no formal,
    // sin documento fiscal). Coexiste con `customer_id = null` por CHECK en
    // DB, así que las ramas de arriba no se dispararon. Va ANTES del
    // fallback «Consumidor Final» para que el tiquete de despacho diga
    // el nombre con el que el cliente reclama en el mostrador.
    if (d.customer_alias) return d.customer_alias;
    return 'Consumidor Final';
  });
  readonly derivedCustomerEmail = computed(() => this.orderData()?.customer_email || this.orderData()?.customer?.email || '');
  readonly derivedCustomerTaxId = computed(() => {
    const d = this.orderData();
    return d?.customer_tax_id || d?.customer?.tax_id || d?.customer?.document_number || '';
  });
  readonly derivedOrderItems = computed(() => {
    const d = this.orderData();
    // F-017: la factura trae `invoice_items`; leer solo `items`/`order_items`
    // dejaba la confirmación sin líneas (o con las de la orden) cuando el
    // snapshot fiscal ya existe. El snapshot manda primero.
    const items = d?.invoice_items || d?.items || d?.order_items || [];
    return items.map((item: any) => {
      const unitPrice = Number(item.unit_price ?? item.unitPrice ?? 0);
      const quantity = Number(item.quantity || 0);
      const totalPrice = Number(item.total_price ?? item.totalPrice ?? 0);
      // F-016/F-048: SIN fallback aritmético en floats. Derivar el impuesto
      // como `total − unit × qty` inventa un desglose (222.2199) que la
      // factura no va a persistir (222.22 sobre base 2777.78). Lo ausente es
      // 0, nunca una resta: el cajero acepta lo que la factura declara.
      const tax = Number(item.tax_amount ?? item.tax ?? 0);
      const weight = Number(item.weight || 0);
      const weight_unit = item.weight_unit || 'kg';
      const is_weight_product = weight > 0;
      const stockUnitsConsumed = Number(item.stock_units_consumed || 0);
      // En una línea de peso `stock_units_consumed` es la pesada en unidades
      // de stock (180 g), no un empaque: derivarlo mostraría "×180".
      const unitsPerPackage =
        item.units_per_package != null
          ? Number(item.units_per_package)
          : !is_weight_product &&
              stockUnitsConsumed > 0 &&
              quantity > 0 &&
              stockUnitsConsumed !== quantity
            ? stockUnitsConsumed / quantity
            : null;
      // QUI-978 — la orden persistida trae la unidad elegida como snapshot.
      const saleUnitCode =
        item.sale_unit_code ||
        item.saleUnitCode ||
        item.sale_unit_code_snapshot ||
        null;
      const rawSaleQuantity =
        item.sale_quantity ??
        item.saleQuantity ??
        item.sale_quantity_snapshot ??
        null;
      // Unidad del PRECIO ("/kg"). Con 1 lb de algo que vale $24.000 el kg,
      // poner "/lb" mentiría. QUI-1080 — una sola regla con el tiquete: sin
      // `price_unit_code` explícito no hay sufijo (nunca se cae a la unidad
      // de venta). El carrito siempre la anota junto a `sale_unit_code`.
      const priceUnitCode: string | null =
        item.price_unit_code || item.priceUnitCode || null;
      const saleQuantity =
        rawSaleQuantity != null && Number.isFinite(Number(rawSaleQuantity))
          ? Number(rawSaleQuantity)
          : null;
      return {
        id: item.id || item.product_id,
        product_id: item.product_id,
        name: item.product_name || item.name,
        sku: item.product_sku || item.sku || '',
        quantity,
        unitPrice,
        totalPrice,
        tax,
        weight,
        weight_unit,
        is_weight_product,
        appliedPriceTierName: item.applied_price_tier_name || item.appliedPriceTierName,
        isPackageUnit: !!item.is_package_unit || !!unitsPerPackage,
        unitsPerPackage,
        priceUnitCode,
        // QUI-1080 — se calculaban pero no salían del mapeo: el resumen de
        // cobro y el tiquete caían a "300x $25.000" sin unidad.
        saleUnitCode,
        saleQuantity,
        isTakeaway: !!item.is_takeaway,
        // QUI-994 — adiciones de la línea del carrito (nombre + nota). Las
        // líneas sin `option_labels` (orden del servidor) devuelven [].
        optionLines: cartOptionLines(item),
        serials: (() => {
          const raw = item.serial_numbers_snapshot ?? item.serials ?? item.serial_numbers ?? null;
          if (Array.isArray(raw)) return raw.map((s: any) => String(s).trim()).filter((s: string) => s.length > 0);
          if (typeof raw === 'string' && raw.trim().length > 0) return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
          return undefined;
        })() };
    });
  });
  /**
   * Suma del snapshot fiscal `invoice_taxes`, o `null` si no hay snapshot.
   * Es la paridad que exige F-048: el impuesto que el cajero acepta es la Σ
   * de las cuotas que la factura persiste, no un campo de la orden.
   */
  private invoiceTaxSnapshotTotal(d: any): number | null {
    const rows = d?.invoice_taxes;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    // En centavos: las cuotas son exactas a 2dp y el `+=` en float acumula
    // residuo binario entre filas.
    let cents = 0;
    for (const row of rows) {
      cents += Math.round(Number(row?.tax_amount ?? 0) * 100);
    }
    return cents / 100;
  }
  readonly derivedOrderTotal = computed(() => {
    const d = this.orderData();
    // El snapshot fiscal manda sobre los campos de la orden: cuando la venta
    // ya tiene factura, la confirmación enseña lo facturado, no lo cobrado.
    return Number(d?.invoice?.total_amount ?? d?.grand_total ?? d?.total_amount ?? d?.total ?? 0);
  });
  readonly derivedOrderSubtotal = computed(() => {
    const d = this.orderData();
    return Number(d?.invoice?.subtotal_amount ?? d?.subtotal ?? d?.subtotal_amount ?? 0);
  });
  readonly derivedOrderTax = computed(() => {
    const d = this.orderData();
    const snapshot = this.invoiceTaxSnapshotTotal(d);
    if (snapshot !== null) return snapshot;
    return Number(d?.invoice?.tax_amount ?? d?.tax_amount ?? d?.tax ?? 0);
  });
  readonly derivedOrderDiscount = computed(() => {
    const d = this.orderData();
    return Number(d?.invoice?.discount_amount ?? d?.discount_amount ?? d?.discount ?? 0);
  });
  /** Con factura, el subtotal ya incluye el envío: no se repite. */
  readonly derivedOrderShipping = computed(() => {
    const d = this.orderData();
    if (d?.invoice?.subtotal_amount != null) return 0;
    return Number(d?.shipping_cost ?? 0) || 0;
  });
  /** La propina no se factura: el total de la factura no la incluye. */
  readonly derivedOrderTip = computed(() => {
    const d = this.orderData();
    if (d?.invoice?.total_amount != null) return 0;
    return Number(d?.tip_amount ?? 0) || 0;
  });
  /**
   * Venta a crédito: nace sin `payment` y con su saldo guardado. La abonada de
   * contado (`is_partial`) y la contra entrega sí traen `payment`.
   */
  readonly creditBalance = computed(() => {
    const d = this.orderData();
    if (!d || d.is_partial === true || d.isCreateOrder === true) return null;
    if (d.payment || d.payments?.length) return null;
    const balance = Number(d.remaining_balance) || 0;
    if (balance <= 0) return null;
    const withInterest = Number(d.total_with_interest) || 0;
    const interest = Math.round((withInterest - this.derivedOrderTotal()) * 100) / 100;
    return {
      paid: Number(d.total_paid) || 0,
      interest: withInterest > 0 ? Math.max(0, interest) : 0,
      balance,
    };
  });
  readonly derivedInvoiceDataToken = computed(() => this.orderData()?.invoiceDataToken ?? this.orderData()?.invoice_data_token);
  readonly derivedInvoiceDataQrUrl = computed(() => {
    const d = this.orderData();
    const token = d?.invoiceDataToken ?? d?.invoice_data_token;
    // CP-POS-MODAL-SCOPE-001 / Phase F.8 v3 — storeDomainHostname was
    // a property that the legacy `loadOrderData` assigned; we removed
    // that path. Fall back to `window.location.hostname` so the QR URL
    // still works even if the store-specific hostname signal isn't wired
    // through this input anymore.
    const hostname =
      (this as any).storeDomainHostname ?? window.location.hostname;
    return token && hostname
      ? `${window.location.protocol}//${hostname}/factura/${token}`
      : undefined;
  });
  readonly derivedElectronicInvoice = computed(() => this.electronicInvoice() ?? undefined);
  readonly derivedAppliedPromotions = computed(() => {
    const d = this.orderData();
    return d?.applied_promotions || d?.appliedPromotions || this.appliedPromotions || [];
  });
  readonly derivedAppliedCoupons = computed(() => {
    const d = this.orderData();
    return d?.applied_coupons || d?.appliedCoupons || this.appliedCoupons || [];
  });

  /** V16 — cada descuento una sola vez, y entre todos suman lo que baja el total. */
  readonly discountRows = computed(() => {
    const d = this.orderData();
    const tax = this.derivedOrderTax();
    const withTax = !this.printsVatBreakdown() && tax > 0;
    const fromCart = withTax ? null : this.cartDiscountRows();
    if (fromCart) return fromCart;
    return orderDiscountRows(
      {
        // Los de la orden: el subtotal de la factura ya trae el envío.
        subtotal: Number(d?.subtotal ?? d?.subtotal_amount ?? this.derivedOrderSubtotal()),
        discount: this.derivedOrderDiscount(),
        tax: Number(d?.tax_amount ?? d?.tax ?? tax),
      },
      this.derivedAppliedPromotions().map((p: any) => Number(p.discount_amount) || 0),
      this.derivedAppliedCoupons().map((c: any) => Number(c.discount_applied) || 0),
      withTax,
    );
  });

  /**
   * QUI-1472 — las cifras que el cajero ya vio en el carrito, si son las mismas
   * promociones y cupón que guardó el servidor y suman el descuento guardado.
   */
  private cartDiscountRows(): OrderDiscountRows | null {
    const shown = this.orderData()?.cart_discount_rows as CartDiscountRows | undefined;
    if (!shown) return null;
    const promotions: Array<number | undefined> = this.derivedAppliedPromotions().map(
      (p: any) => shown.promotions[p.promotion_id],
    );
    const coupons = this.derivedAppliedCoupons().map(() => shown.coupon ?? undefined);
    const values = [...promotions, ...coupons];
    if (!values.length || values.some((value) => value === undefined)) return null;
    const total = values.reduce<number>((sum, value) => sum + Number(value), 0);
    if (Math.abs(total - this.derivedOrderDiscount()) >= 0.01) return null;
    return { promotions: promotions as number[], coupons: coupons as number[], other: 0 };
  }

  orderId: string | null = null;
  cashierName = '';
  orderSubtotal = 0;
  orderDiscount = 0;
  orderTax = 0;
  orderTotal = 0;
  /** S7 — abono: `order.is_partial` / `amount_paid` / remaining balance. */
  orderIsPartial = false;
  orderAmountPaid = 0;
  orderBalance = 0;
  /** An abonada order: opened with a payment below the total, balance still due. */
  readonly isPartialOrder = signal(false);

  onCollectBalance(): void {
    if (!this.orderId) return;
    this.collectBalance.emit({ orderId: this.orderId, balance: this.orderBalance });
  }
  /**
   * QUI-576 — retención sufrida del cobro (`PosSalePaymentResponse.withholding.total`).
   * `computed` sobre `orderData()` (zoneless): no un campo escrito en un effect.
   */
  readonly withholdingTotal = computed<number>(
    () => Number(this.orderData()?.withholding?.total ?? 0) || 0,
  );
  // Persisted discount snapshots — populated only when the POS payment
  // response includes them; never recalculated client-side.
  appliedPromotions: Array<{
    id?: number;
    promotion_id?: number;
    name: string;
    code?: string | null;
    discount_amount: number;
  }> = [];
  appliedCoupons: Array<{
    id?: number;
    coupon_id?: number;
    code: string;
    name?: string | null;
    discount_applied: number;
  }> = [];
  paymentInfo: any = null;
  /**
   * Cobro multimétodo: desglose por tramo para el tiquete local. Se deriva
   * de `data.payments` junto a `paymentInfo`; `null` = cobro escalar.
   * B15(3) — `change` viaja por tramo (0 en todos salvo el de efectivo,
   * `payments.service.ts` así lo construye); sumarlos da el vuelto real sin
   * tener que adivinar cuál tramo es el de efectivo.
   */
  paymentBreakdown: Array<{ label: string; amount: number; change: number }> | null = null;

  /** B15(3) — total pagado sumando los tramos del desglose. */
  get multiPaymentTotalPaid(): number {
    return (this.paymentBreakdown ?? []).reduce((sum, leg) => sum + leg.amount, 0);
  }

  /** B15(3) — vuelto real: solo el tramo en efectivo aporta un valor != 0. */
  get multiPaymentChange(): number {
    return (this.paymentBreakdown ?? []).reduce((sum, leg) => sum + (leg.change || 0), 0);
  }

  /** B15(3) — recibido = pagado + vuelto (identidad, sin adivinar el tramo). */
  get multiPaymentReceived(): number {
    return this.multiPaymentTotalPaid + this.multiPaymentChange;
  }

  /**
   * T8 (demo 11-nov) — cobro escalar: `paymentInfo.amount` es lo cobrado y
   * `paymentInfo.change` el vuelto, así que lo recibido es su suma (misma
   * identidad que `multiPaymentReceived`). Sin vuelto, lo recibido es lo
   * cobrado.
   */
  get scalarCashReceived(): number {
    const amount = Number(this.paymentInfo?.amount) || 0;
    const change = Number(this.paymentInfo?.change) || 0;
    return change > 0 ? amount + change : amount;
  }
private authFacade = inject(AuthFacade);
  private toastService = inject(ToastService);
  private ticketService = inject(PosTicketService);
  private readonly storeOrdersService = inject(StoreOrdersService);
  private currencyService = inject(CurrencyFormatService);
  private store = inject(Store);
  // CP-DTLP Phase E.1/E.2 — disparador POS del tiquete de despacho.
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);
  // CP-DTLP Phase E.1/E.2 — guard del disparador.
  private readonly settingsFacade = inject(StoreSettingsFacade);

  /**
   * Mismo predicado que el papel (`PosTicketService.shouldShowTaxes`): la
   * pantalla que el cajero muestra al cliente al cobrar no puede afirmar un IVA
   * que el tiquete no imprime. Requiere el área fiscal `invoicing` activa y que
   * el comercio no sea no responsable de IVA.
   */
  readonly printsVatBreakdown = this.authFacade.printsVatBreakdown;

  // ── CP-DTLP Phase E.1/E.2 — elegibilidad del tiquete de despacho POS ────
  /**
   * Decisión del usuario 2026-08-31: opt-in por admin para que el tiquete
   * de despacho funcione como tiquete de reclamo en ventas de mostrador,
   * incluido Para llevar (`direct_delivery`), y en recogida diferida (`pickup`). Enmienda al ADR-6;
   * default false. Pasado al predicado compartido en
   * `shouldAutoPrintDispatchTicket`.
   */
  readonly printDispatchTicketOnCounter = computed<boolean>(
    () => this.settingsFacade.receipts()?.print_dispatch_ticket_on_counter ?? false,
  );

  /**
   * Espejo de `showSubtotal` en `PosTicketService`: sin desglose de IVA un
   * subtotal que no suma al total deja la diferencia huérfana en pantalla.
   * Getter y no `computed` porque `orderTax` es una propiedad plana, no un
   * signal — un `computed` sobre ella no sería reactivo.
   */
  get showSubtotal(): boolean {
    return this.printsVatBreakdown() || !(this.orderTax > 0);
  }

  // ── QUI-1358 — «Imprimir comanda» ───────────────────────────────────────
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);

  /** Tickets de cocina de la venta, leídos de la orden guardada. */
  private readonly kitchenTickets = signal<{
    state: 'loading' | 'ready' | 'error';
    ids: number[];
  }>({ state: 'ready', ids: [] });
  /** Orden cuya comanda se está imprimiendo: bloquea el segundo toque. */
  private readonly kitchenPrintingOrderId = signal<number | null>(null);

  /** Id de la venta abierta si la tienda imprime comandas; si no, `null`. */
  private readonly kitchenOrderId = computed<number | null>(() => {
    if (!this.isOpen() || !this.authFacade.isRestaurant()) return null;
    if (!this.kitchenTicketPrint.canPrintTickets()) return null;
    const id = Number(this.orderData()?.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  });

  /**
   * Con tickets el botón siempre sale. Sin ellos solo mientras se esperan los
   * de una venta que sí lleva platos, o si no se pudieron leer (el toque
   * reintenta).
   */
  readonly showKitchenPrint = computed(() => {
    if (this.kitchenOrderId() === null) return false;
    const { state, ids } = this.kitchenTickets();
    return ids.length > 0 || (state !== 'ready' && !!this.orderData()?.kitchenExpected);
  });

  readonly kitchenPrintBusy = computed(
    () =>
      this.kitchenTickets().state === 'loading' ||
      (this.kitchenPrintingOrderId() !== null &&
        this.kitchenPrintingOrderId() === this.kitchenOrderId()),
  );

  /**
   * Lee la orden en vez de usar la respuesta del cobro: así cubre también lo
   * enviado a cocina antes de cobrar (mesa, mostrador). Solo lectura.
   */
  private loadKitchenTickets(orderId: number, printWhenReady = false): Subscription {
    this.kitchenTickets.set({ state: 'loading', ids: [] });
    return this.storeOrdersService
      .getOrderById(String(orderId))
      .pipe(
        // Sin respuesta a tiempo cuenta como fallo: el toque reintenta.
        timeout({ first: PosOrderConfirmationComponent.PRINT_ACTION_TIMEOUT_MS }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (order) => {
          if (this.kitchenOrderId() !== orderId) return;
          const dishes = saleKitchenTicketIds(
            order?.order_items,
            this.kitchenTicketPrint.isPhysicalKitchen(),
            this.kitchenTicketPrint.isHybridKitchen(),
          );
          // QUI-1507 — comandas con solo productos que no se preparan.
          const ids = [...new Set([...dishes, ...(order?.kitchen_paper_ticket_ids ?? [])])];
          this.kitchenTickets.set({ state: 'ready', ids });
          if (!printWhenReady) return;
          if (ids.length > 0) this.printKitchenTickets();
          else this.toastService.info('Esta venta no tiene comandas para imprimir.');
        },
        error: (err: unknown) => {
          if (this.kitchenOrderId() !== orderId) return;
          console.error('No se pudieron leer las comandas de la venta', err);
          this.kitchenTickets.set({ state: 'error', ids: [] });
          if (printWhenReady) {
            this.toastService.error('No se pudo cargar la comanda. Intenta de nuevo.');
          }
        },
      });
  }

  /** Solo imprime (o reimprime): no envía a cocina ni toca inventario. */
  printKitchenTickets(): void {
    const orderId = this.kitchenOrderId();
    if (orderId === null || this.kitchenPrintBusy()) return;
    const { state, ids } = this.kitchenTickets();
    if (state === 'error') {
      this.loadKitchenTickets(orderId, true);
      return;
    }
    if (ids.length === 0) return;
    this.kitchenPrintingOrderId.set(orderId);
    // El servicio avisa si la impresora falla; al terminar se puede reintentar.
    void this.kitchenTicketPrint.printTickets(ids).finally(() => {
      if (this.kitchenPrintingOrderId() === orderId) this.kitchenPrintingOrderId.set(null);
    });
  }

  // DIAN config gate (pre-invoice)
  readonly dianStatus = toSignal(this.store.select(selectDianConfigStatus), {
    initialValue: {
      configured: false,
      reason: null,
      default: null,
    } as DianConfigGateStatus,
  });
  readonly dianConfigsLoading = toSignal(
    this.store.select(selectDianConfigsLoading),
    { initialValue: false },
  );
  /**
   * Fallo al cargar la config DIAN (red, 5xx o 403). Sin esto la compuerta
   * veía `configured: false` y decía «No hay configuración DIAN activa».
   */
  readonly dianConfigsError = toSignal(
    this.store.select(selectDianConfigsError),
    { initialValue: null },
  );
  readonly dianConfigsErrorStatus = toSignal(
    this.store.select(selectDianConfigsErrorStatus),
    { initialValue: null },
  );
  readonly isNotConfiguredModalOpen = signal(false);
  readonly notConfiguredReason = signal<DianGateReason>('missing');

  /**
   * El indicador fiscal es el dueño del estado del documento: consulta, repite
   * la consulta mientras sigue en camino y pinta el desenlace. El botón
   * «Factura» del pie sólo le delega la emisión, para que no existan dos
   * fuentes de verdad sobre la misma venta.
   */
  private readonly fiscalIndicator = viewChild(PosFiscalStatusComponent);

  /** Último estado fiscal leído, para el pie y para el ticket. */
  readonly fiscalStatus = signal<PosFiscalStatus | null>(null);

  /** Sólo se avisa por toast la emisión que el cajero pidió a mano. */
  private awaitingManualEmit = false;

  /**
   * R6.1 — la impresión de la FE que el cajero pidió con «Factura», separada
   * del loading del botón. El loading se apaga con la primera respuesta (que
   * puede ser `pending` si la DIAN tarda); la impresión pedida sigue viva hasta
   * que esa venta llega a un estado terminal, para imprimir la FE cuando el
   * sondeo la vea aceptada (revisión H1). Se limpia al cambiar de orden, al
   * cerrar el cuadro o con el estado terminal.
   */
  private manualInvoicePrintFor: string | null = null;

  /**
   * La compuerta DIAN se carga PEREZOSAMENTE y una sola vez por montaje.
   *
   * Antes se despachaba `loadDianConfigs()` en el constructor. Este componente
   * se monta con el POS —no está diferido; sólo su modal interno se abre con
   * `isOpen()`—, así que la petición salía en CADA entrada a la caja, incluso
   * en tiendas sin facturación electrónica y con el cajón todavía cerrado. Un
   * cajero sin `invoicing:read` recibía un 403 al abrir el POS: ruido en una
   * pantalla donde el error fiscal no le pertenece.
   *
   * Ahora sale cuando la información se necesita —al cerrarse una venta— y sólo
   * si el usuario puede leerla. Si no puede, `dianStatus()` queda en su valor
   * inicial `configured: false` y el botón «Factura» abre el aviso de permiso
   * faltante (razón `no_permission`), no el de «no hay configuración DIAN».
   */
  private dianConfigsRequested = false;

  private ensureDianConfigsLoaded(): void {
    if (this.dianConfigsRequested) return;
    if (!this.authFacade.hasPermission('invoicing:read')) return;
    this.dianConfigsRequested = true;
    this.store.dispatch(InvoicingActions.loadDianConfigs());
  }

  constructor() {
    const user = this.authFacade.getCurrentUser();
    this.cashierName = user ? `${user.first_name} ${user.last_name}` : 'Cajero';
    this.currencyService.loadCurrency();
    effect(() => {
      if (this.isOpen()) {
        untracked(() => this.ensureDianConfigsLoaded());
      }
    });
    effect(() => {
      const isOpen = this.isOpen();
      const data = this.orderData();
      if (isOpen && data) {
        // CP-POS-MODAL-SCOPE-001 / Phase F.8 — resetea el estado fiscal de la
        // orden anterior y evalúa el auto-print dentro de `untracked()` para
        // que esas escrituras no creen dependencias del effect ni re-disparen
        // el ciclo de CD con valores a medio actualizar (NG0100
        // ExpressionChangedAfterItHasBeenCheckedError en el modal).
        untracked(() => {
          this.resetStaleInvoiceState(data);
          void this.maybeAutoPrint();
        });
      }
    });
    // QUI-1358: al abrir el resumen se buscan las comandas de esa venta.
    effect((onCleanup) => {
      const orderId = this.kitchenOrderId();
      if (orderId === null) return;
      const reading = untracked(() => this.loadKitchenTickets(orderId));
      onCleanup(() => reading.unsubscribe());
    });
    // R3: un clic en «Factura» con la config DIAN todavía cargando ya no se
    // traga: espera el resultado de la carga y sigue desde ahí.
    effect(() => {
      const loading = this.dianConfigsLoading();
      const waiting = this.invoiceAwaitingConfig();
      if (waiting && !loading) {
        untracked(() => {
          this.invoiceAwaitingConfig.set(false);
          this.restartInvoiceWatchdog(PosOrderConfirmationComponent.INVOICE_ACTION_TIMEOUT_MS);
          this.resolveInvoiceClick();
        });
      }
    });
    this.destroyRef.onDestroy(() => {
      this.handOverPendingPrint();
      this.cleanupFiscalPrintTimeout();
      this.clearInvoiceWatchdog();
      this.clearPrintWatchdog();
      this.releaseDispatchTicket(this.orderId);
    });
  }

  /**
   * Automatic printing is authorized by the shared print service for the
   * resolved POS document/format, not by the local settings snapshot.
   */
  private autoPrintedOrderId: string | null = null;
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  /** Prevents overlapping server preflights while the signal effect re-runs. */
  private autoPrintPreflightOrderId: string | null = null;

  /**
   * La FE ya auto-impresa para la orden (tras `issued`). Guard por orden:
   * el sondeo fiscal re-emite estados y cada `issued` no debe reimprimir.
   */
  private autoPrintedFeOrderId: string | null = null;

  /**
   * FE pedida con «Factura» que llegó mientras otra impresión estaba en curso:
   * sale en cuanto esa impresión libera el botón (no se marca como impresa
   * antes de imprimirla de verdad).
   */
  private queuedManualInvoicePrintFor: string | null = null;

  /**
   * El clic en curso en «Factura» sólo CONSULTÓ (había un `pending`, quizá
   * sintético por un fallo de red). Si el backend confirma que no hay
   * documento, ese mismo clic emite.
   */
  private invoiceClickWasQuery = false;

  /** Electronic invoice issued for this sale, once one exists. */
  readonly electronicInvoice = signal<{
    number: string;
    cufe?: string;
  } | null>(null);

  /**
   * Resets invoice/fiscal status signals when the order id changes between
   * renders of the modal. Pulled out of the previous side-effect-only
   * effect so the actual template reads happen via `computed()`. This is
   * called from inside `untracked()` so its signal writes do NOT
   * participate in the CD graph and can't trip NG0100.
   */
  private resetStaleInvoiceState(data: any): void {
    const previousOrderId = this.orderId;
    this.orderId = data?.id?.toString?.() || null;
    if (this.orderId !== previousOrderId) {
      this.cleanupFiscalPrintTimeout();
      this.awaitingFiscalPrint.set(false);
      this.releaseDispatchTicket(previousOrderId);
      this.fiscalFallbackNotice.set(null);
      this.electronicInvoice.set(null);
      this.fiscalStatus.set(null);
      this.awaitingManualEmit = false;
      this.manualInvoicePrintFor = null;
      this.queuedManualInvoicePrintFor = null;
      this.invoiceClickWasQuery = false;
      this.finishInvoiceAction();
      this.autoPrintedFeOrderId = null;
      this.autoPrintPreflightOrderId = null;
    }
    // Mirrors still useful for the print path (see `printReceipt`). Misma
    // precedencia que los `derived*`: snapshot fiscal primero (F-048/F-017).
    this.orderTotal = Number(data?.invoice?.total_amount ?? data?.grand_total ?? data?.total_amount ?? data?.total ?? 0);
    this.orderSubtotal = Number(data?.invoice?.subtotal_amount ?? data?.subtotal ?? data?.subtotal_amount ?? 0);
    this.orderDiscount = Number(data?.invoice?.discount_amount ?? data?.discount_amount ?? data?.discount ?? 0);
    this.orderTax = this.invoiceTaxSnapshotTotal(data) ?? Number(data?.invoice?.tax_amount ?? data?.tax_amount ?? data?.tax ?? 0);
    // S7 — abono. Without the flag the ticket and the summary stay as before.
    const isPartial = data?.is_partial === true;
    const amountPaid = Number(data?.amount_paid ?? data?.total_paid ?? 0) || 0;
    const rawBalance = data?.remaining_balance;
    this.orderIsPartial = isPartial;
    this.orderAmountPaid = isPartial ? amountPaid : 0;
    this.orderBalance = isPartial
      ? Math.max(0, Number(rawBalance ?? this.orderTotal - amountPaid) || 0)
      : 0;
    this.isPartialOrder.set(isPartial && this.orderBalance > 0);
    this.appliedPromotions = data?.applied_promotions || data?.appliedPromotions || [];
    this.appliedCoupons = data?.applied_coupons || data?.appliedCoupons || [];
    // Multimétodo: `payments[]` (misma forma que `payment`) solo llega si
    // el cobro usó tramos; alimenta el desglose del tiquete local. Se
    // resetea en cada alimentación para no arrastrar el desglose anterior.
    this.paymentBreakdown =
      Array.isArray(data?.payments) && data.payments.length > 0
        ? data.payments.map((p: any) => ({
            label: String(p.payment_method ?? p.method ?? 'Pago'),
            amount: Number(p.amount) || 0,
            change: Number(p.change) || 0,
          }))
        : null;
    if (data.payment) {
      this.paymentInfo = {
        method: data.payment.payment_method || data.payment.method || 'Pago',
        amount: Number(data.payment.amount || this.orderTotal),
        // B15(3) — antes solo se leía `data.change` (raíz), que
        // `pos.component.ts` nunca copia en `completedOrder`; el vuelto real
        // vive en `payment.change` (mismo campo que ya usa `pos-payment.service.ts`).
        change: Number(data.payment.change ?? data.change ?? 0),
      };
    } else if (data.isCreditSale) {
      this.paymentInfo = {
        method: 'Venta a Crédito',
        amount: this.orderTotal };
    } else if (data.isAnonymousSale) {
      this.paymentInfo = {
        method: 'Pago Anónimo',
        amount: this.orderTotal };
    } else {
      this.paymentInfo = null;
    }
  }

  /**
   * Determina si la tienda activa tiene la capacidad y configuración para
   * emitir Factura Electrónica de forma automática en ventas POS.
   */
  private shouldWaitForFiscalEmission(): boolean {
    if (this.fiscalStatus()?.state === 'not_applicable') return false;

    return emitsInvoiceAutomatically(
      this.authFacade.activeFiscalAreas(),
      this.settingsFacade.settings(),
    );
  }

  /**
   * El ticket sale al cobrar, no al guardar: ni un abono con saldo ni un envío que se
   * cobra después ni una orden guardada que quedó a crédito lo imprimen aquí. Lo
   * imprime el cobro que completa la orden. La venta directa a crédito sí imprime.
   */
  private owesMoney(): boolean {
    if (this.isPartialOrder()) return true;
    const order = this.orderData();
    const hasBalance = Number(order?.remaining_balance ?? 0) > 0.01;
    if (order?.isCreditSale && order.isSavedOrder && hasBalance) return true;
    if (!this.derivedIsShippingSale()) return false;
    if (hasBalance) return true;
    // Un contra entrega nace con saldo 0: lo delata que no haya pago recibido.
    if (order?.payment_status) return !['succeeded', 'captured', 'paid'].includes(order.payment_status);
    return !order?.payment && !order?.payments?.length;
  }

  private async maybeAutoPrint(): Promise<void> {
    if (!this.isOpen()) return;
    // CP-POS-MODAL-SCOPE-001 / Phase F.15 — only PAID orders emit a
    // POS receipt. Drafts (`Guardar`) MUST NOT trigger the printer:
    // the cashier can save a draft and continue editing without
    // printing anything. The previous behaviour fired for any order
    // opened in the confirmation modal, including fresh drafts, which
    // produced an unwanted receipt every time the cashier clicked
    // `Guardar`.
    // Borrador o transferencia por verificar: no hay ticket que esperar; ya impreso, tampoco.
    if (!this.derivedIsPaid() || this.autoPrintedOrderId === this.orderId) {
      if (this.awaitsTransfer() && this.orderId) {
        this.saleTicket.trackTransfer(this.orderId, this.orderData()?.transfer_charge ?? this.orderData());
      }
      this.releaseWithoutReceipt(this.orderId);
      return;
    }
    const orderId = this.orderId;
    const documentId = Number(orderId);
    if (
      !orderId ||
      !Number.isInteger(documentId) ||
      documentId <= 0 ||
      this.autoPrintPreflightOrderId === orderId ||
      this.awaitingFiscalPrint()
    ) return;

    this.autoPrintPreflightOrderId = orderId;
    try {
      // Se perdió la respuesta del primer intento y su ticket ya salió: no se repite.
      const printed = this.saleTicket.attended(documentId)
        ? await this.saleTicket.alreadyPrinted(documentId)
        : null;
      if (printed) {
        if (this.orderId === orderId) this.autoPrintedOrderId = orderId;
        if (printed.dispatched) this.dispatchTicketPrint.discardSale(orderId);
        this.afterReceipt(orderId, 'automatic');
        return;
      }

      // QUI-1492 — solo con la tarjeta de fidelidad encendida y un cliente en la venta.
      if (this.loyalty.open() && this.orderData()?.customer?.id) await this.loyalty.saleReady(documentId);

      // The provisional POS ticket and the eventual FE are separate print
      // formats with separate policies. Do not let the provisional ticket's
      // auto-print setting suppress waiting for an automatically emitted FE;
      // printReceipt('automatic') performs the fresh gate on the final format.
      const waitForFiscalEmission = this.shouldWaitForFiscalEmission();

      if (!waitForFiscalEmission && !(await this.ticketService.shouldAutoPrint(documentId))) {
        this.releaseWithoutReceipt(orderId);
        return;
      }

      // The shared server gate is async. Do not act on a stale response if the
      // cashier closed the modal, opened another order, or the order ceased to
      // be paid while that request was in flight.
      if (
        !this.isOpen() ||
        this.orderId !== orderId ||
        !this.derivedIsPaid() ||
        this.autoPrintedOrderId === orderId
      ) {
        this.releaseWithoutReceipt(orderId);
        return;
      }

      if (this.owesMoney()) {
        this.autoPrintedOrderId = orderId;
        // Aquí no sale ticket: el tiquete de despacho no lo espera.
        this.afterReceipt(orderId, 'automatic');
        return;
      }

      // CP-POS-FE-AUTOPRINT — If the store emits FE automatically, wait for its
      // final status so the ticket does not precede the official document.
      if (waitForFiscalEmission) {
        const currentFiscalState = this.fiscalStatus()?.state;
        if (currentFiscalState === 'issued') {
          this.autoPrintedOrderId = orderId;
          this.toastService.success(invoiceIssuedMessage(this.fiscalStatus()?.invoice_number));
          this.printReceipt('automatic');
          return;
        }
        if (currentFiscalState === 'contingency') {
          this.autoPrintedOrderId = orderId;
          this.toastService.warning(
            this.fiscalStatus()?.message || 'Documento expedido bajo contingencia.',
          );
          this.printReceipt('automatic');
          return;
        }
        if (currentFiscalState === 'failed') {
          this.autoPrintedOrderId = orderId;
          const msg = invoiceFailedMessage(this.fiscalStatus());
          this.fiscalFallbackNotice.set(msg);
          this.toastService.warning(msg);
          this.printReceipt('automatic');
          return;
        }

        this.awaitingFiscalPrint.set(true);
        this.startFiscalPrintTimeout();
        return;
      }

      this.autoPrintedOrderId = orderId;
      this.printReceipt('automatic');
    } catch (error) {
      // The gate is fail-closed. A permission/config lookup failure is not a
      // reason to fall back to legacy settings and print automatically.
      console.warn('[POS auto-print] No se pudo validar la impresión automática:', error);
      this.releaseWithoutReceipt(orderId);
    } finally {
      if (this.autoPrintPreflightOrderId === orderId) {
        this.autoPrintPreflightOrderId = null;
      }
    }
  }

  private startFiscalPrintTimeout(): void {
    this.cleanupFiscalPrintTimeout();
    this.fiscalPrintTimer = setTimeout(() => {
      this.fiscalPrintTimer = null;
      if (
        this.awaitingFiscalPrint() &&
        this.orderId &&
        this.autoPrintedOrderId !== this.orderId
      ) {
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
        const msg = FISCAL_PRINT_TIMEOUT_MESSAGE;
        this.fiscalFallbackNotice.set(msg);
        this.toastService.warning(msg);
        this.printReceipt('automatic');
      }
    }, FISCAL_PRINT_TIMEOUT_MS);
  }

  private cleanupFiscalPrintTimeout(): void {
    if (this.fiscalPrintTimer !== null) {
      clearTimeout(this.fiscalPrintTimer);
      this.fiscalPrintTimer = null;
    }
  }

  /**
   * Se cierra la ventana con el ticket aún por salir (la DIAN no ha respondido o
   * se está leyendo el ajuste de la tienda): lo saca el servicio que sobrevive a
   * esta pantalla, y detrás de él sale el tiquete de despacho reservado.
   */
  private handOverPendingPrint(): void {
    const orderId = this.orderId;
    if (!orderId || this.autoPrintedOrderId === orderId) return;
    if (!this.awaitingFiscalPrint() && this.autoPrintPreflightOrderId !== orderId) return;
    this.autoPrintedOrderId = orderId;
    this.handedOverOrderId = orderId;
    // Una venta del POS factura al cobrarse, también con domicilio. De una orden adoptada lo dice la orden.
    const invoicesNow = this.orderData()?.invoices_now !== false;
    void this.saleTicket.afterCharge(orderId, { dispatch: false, invoicesNow }).finally(() => {
      if (this.handedOverOrderId === orderId) this.handedOverOrderId = null;
      void this.dispatchTicketPrint.releaseSale(orderId, { afterReceipt: true });
    });
  }

  /** Venta cuyo ticket salió de esta ventana: su tiquete lo espera. */
  private handedOverOrderId: string | null = null;

  onModalClosed(): void {
    // Ocultamiento programático mientras despacha: el ticket vuelve al
    // cerrar/cancelar el flujo, no es un cierre real de la pantalla.
    if (this.isDispatchFlowOpen()) return;
    this.handOverPendingPrint();
    this.cleanupFiscalPrintTimeout();
    this.awaitingFiscalPrint.set(false);
    this.manualInvoicePrintFor = null;
    this.queuedManualInvoicePrintFor = null;
    this.releaseDispatchTicket(this.orderId);
    this.closed.emit();
  }

  printReceipt(trigger: PrintTrigger = 'explicit'): void {
    if (!this.orderData()) {
      if (trigger === 'explicit') {
        this.toastService.warning('Los datos de esta venta todavía no están listos para imprimir.');
      }
      return;
    }
    if (this.printing()) {
      if (trigger === 'explicit') {
        this.toastService.info('La impresión de esta venta ya está en curso.');
      } else if (this.printingOrderId !== this.orderId) {
        // Imprime otra venta: el ticket de esta no sale solo, su tiquete sí.
        void this.dispatchTicketPrint.releaseSale(this.orderId);
      }
      return;
    }

    const printedOrderId = this.orderId;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      this.afterReceipt(printedOrderId, trigger);
    };
    this.printingOrderId = printedOrderId;
    this.printing.set(true);
    this.startPrintWatchdog(settle);

    // Create TicketData from orderData
    const docId = Number(this.orderId || this.orderData()?.id);
    const ticketData: any = {
      orderId: !isNaN(docId) && docId > 0 ? docId : undefined,
      id: String(this.orderId || this.orderData()?.id || this.derivedOrderNumber() || 'N/A'),
      date: new Date(this.orderData().created_at || new Date()),
      items: this.derivedOrderItems().map((item: any) => ({
        id: item.id || item.name,
        name: item.name,
        sku: item.sku || '',
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        discount: 0,
	        tax: item.tax,
	        weight: item.weight || undefined,
	        weight_unit: item.weight_unit || undefined,
	        appliedPriceTierName: item.appliedPriceTierName,
	        isPackageUnit: item.isPackageUnit,
	        unitsPerPackage: item.unitsPerPackage,
	        // QUI-648 — el tiquete imprime "3 m", no "3000".
	        saleUnitCode: item.saleUnitCode,
	        saleQuantity: item.saleQuantity,
	        // QUI-1080 — "/kg" del precio, no la unidad pesada.
	        priceUnitCode: item.priceUnitCode,
	        // QUI-653 — se propaga en este camino también: si solo lo llevara el
	        // mapeo desde la orden persistida, el tiquete que se imprime justo tras
	        // cobrar saldría sin la marca y el de una reimpresión sí, con la misma
	        // venta imprimiéndose distinto según el momento.
	        isTakeaway: item.isTakeaway,
	        serials: item.serials })),
      // `??`, no `||`: un 0 legítimo (venta sin impuesto) no es ausencia
      // y no debe caer al espejo. Lo ausente rinde 0 (F-048).
      subtotal: this.derivedOrderSubtotal() ?? this.orderSubtotal,
      tax: this.derivedOrderTax() ?? this.orderTax,
      discount: this.derivedOrderDiscount() ?? this.orderDiscount,
      ...(this.derivedOrderShipping() > 0 ? { shipping: this.derivedOrderShipping() } : {}),
      total: this.derivedOrderTotal() ?? this.orderTotal,
      paymentMethod: this.paymentInfo?.method || 'Pago',
      paymentBreakdown: this.paymentBreakdown ?? undefined,
      ...(this.orderIsPartial
        ? {
            isPartial: true,
            amountPaid: this.orderAmountPaid,
            balanceDue: this.orderBalance,
          }
        : {}),
      // B15(3)/(4) — multimétodo: recibido/vuelto del tiquete local salen del
      // desglose (Σ tramos + Σ vuelto), no del primer tramo ni del total de
      // la venta. Escalar: `paymentInfo.change` (ya trae `payment.change`,
      // NO `orderData()?.change`, que `pos.component.ts` nunca puebla).
      cashReceived:
        this.paymentBreakdown && this.paymentBreakdown.length > 1
          ? this.multiPaymentReceived
          : this.scalarCashReceived || (this.derivedOrderTotal() || this.orderTotal),
      change:
        this.paymentBreakdown && this.paymentBreakdown.length > 1
          ? this.multiPaymentChange
          : Number(this.paymentInfo?.change ?? this.orderData()?.change ?? 0),
      customer: this.derivedCustomerName() ? {
        name: this.derivedCustomerName(),
        email: this.derivedCustomerEmail(),
        phone: '',
        taxId: this.derivedCustomerTaxId() } : undefined,
      store: {
        name: 'Vendix Store',
        address: '123 Main St, City, State 12345',
        phone: '+1 (555) 123-4567',
        email: 'info@vendix.com',
        taxId: 'TAX-123456789',
        id: 1,
        logo: '' },
      organization: {
        name: 'Vendix',
        taxId: 'ORG-123' },
      cashier: this.cashierName,
      transactionId: this.derivedOrderNumber(),
      invoiceDataToken: this.derivedInvoiceDataToken(),
      invoiceDataQrUrl: this.derivedInvoiceDataQrUrl(),
      electronicInvoice: this.electronicInvoice() ?? undefined };

    let announced = false;
    const options: PrintOptions = {
      printReceipt: true,
      trigger,
      onAnnounced: () => (announced = true),
    };
    this.ticketService.printTicket(ticketData, options).subscribe({
      next: (success: boolean) => {
        this.finishPrinting();
        if (success) {
          if (!announced) this.toastService.success('Ticket enviado a impresión');
        } else if (trigger === 'explicit') {
          this.toastService.error('Error al imprimir ticket');
        }
        settle();
      },
      error: (error: any) => {
        this.finishPrinting();
        console.error('Error al imprimir ticket:', error);
        this.toastService.error(printFailureMessage(error, 'Error al imprimir ticket'));
        settle();
      } });
  }

  /** Venta cuyo ticket o factura se está imprimiendo. */
  private printingOrderId: string | null = null;

  /**
   * Terminó una impresión de la venta (bien, con error o sin respuesta): sale su
   * tiquete de despacho. Si todavía falta la factura u otra hoja, la espera.
   */
  private afterReceipt(orderId: string | null, trigger: PrintTrigger): void {
    if (orderId === this.orderId && (this.awaitingFiscalPrint() || this.printing())) return;
    if (this.dispatchTicketPrint.hasHeldSale(orderId)) {
      if (this.manualInvoicePending(orderId)) {
        this.dispatchTicketPrint.deferUntilInvoice(orderId);
        return;
      }
      void this.dispatchTicketPrint.releaseSale(orderId, { afterReceipt: true });
      return;
    }
    const order = this.orderData();
    if (
      trigger !== 'explicit' ||
      !order ||
      orderId !== this.orderId ||
      this.autoPrintedOrderId === orderId
    ) {
      return;
    }
    void this.dispatchTicketPrint.printAfterManualReceipt(this.buildDispatchTicketData(order), {
      // Recogida: va con `isShippingSale`, pero no es un envío.
      order: this.isPickupSale() ? { ...order, delivery_type: 'pickup' } : order,
      counterEnabled: this.printDispatchTicketOnCounter(),
    });
  }

  /** El cajero pidió la factura de esta venta y todavía no ha salido. */
  private manualInvoicePending(orderId: string | null): boolean {
    return (
      orderId !== null &&
      orderId === this.orderId &&
      (this.creatingInvoice() ||
        this.manualInvoicePrintFor === orderId ||
        this.queuedManualInvoicePrintFor === orderId)
    );
  }

  /** La factura que se esperaba ya no va a imprimir nada: sale el tiquete. */
  private releaseAfterInvoice(): void {
    const orderId = this.orderId;
    if (
      !this.dispatchTicketPrint.awaitsInvoice(orderId) ||
      this.manualInvoicePending(orderId) ||
      this.printing()
    ) {
      return;
    }
    void this.dispatchTicketPrint.releaseSale(orderId, { afterReceipt: true });
  }

  /**
   * Ya no va a salir ningún ticket solo para esta venta: su tiquete no espera más.
   * Con una impresión en curso lo libera `afterReceipt`; si el ticket sale por fuera
   * de la ventana, `handOverPendingPrint`.
   */
  private releaseDispatchTicket(orderId: string | null): void {
    if (orderId !== null && this.handedOverOrderId === orderId) return;
    if (this.printing() && this.printingOrderId === orderId) return;
    void this.dispatchTicketPrint.releaseSale(orderId);
  }

  /** No sale ticket solo, pero si el cajero ya pidió la factura el tiquete la espera. */
  private releaseWithoutReceipt(orderId: string | null): void {
    if (this.manualInvoicePending(orderId)) {
      this.dispatchTicketPrint.deferUntilInvoice(orderId);
      return;
    }
    this.releaseDispatchTicket(orderId);
  }

  startNewSale(): void {
    this.handOverPendingPrint();
    this.cleanupFiscalPrintTimeout();
    this.awaitingFiscalPrint.set(false);
    this.releaseDispatchTicket(this.orderId);
    this.fiscalFallbackNotice.set(null);
    this.newSale.emit();
  }

  goToOrderDetail(): void {
    if (!this.orderId) {
      this.toastService.warning('Esta venta todavía no tiene detalle disponible.');
      return;
    }
    // Como al cerrar: con el ticket aún por salir, el tiquete lo espera.
    this.handOverPendingPrint();
    this.cleanupFiscalPrintTimeout();
    this.awaitingFiscalPrint.set(false);
    this.releaseDispatchTicket(this.orderId);
    this.viewDetail.emit(this.orderId);
  }

  /**
   * Despacho desde la venta (QUI-844). El flujo vive en `OrderDispatchFlowService`,
   * compartido con el listado de órdenes; aquí se expone a la plantilla. Mientras
   * está abierto el ticket se oculta: al cancelar vuelve, al completar arranca
   * una nueva venta.
   */
  readonly showDispatchSelector = this.dispatchFlow.showDispatchSelector;
  readonly isDispatchFlowOpen = this.dispatchFlow.isDispatchFlowOpen;
  readonly showCourierNameModal = this.dispatchFlow.showCourierNameModal;
  readonly deliveryOrderNumber = this.dispatchFlow.deliveryOrderNumber;
  readonly deliveryNotice = this.dispatchFlow.deliveryNotice;
  readonly dispatchBlock = this.dispatchFlow.dispatchBlock;
  readonly showDispatchModal = this.dispatchFlow.showDispatchModal;
  readonly enabledDispatchMethods = this.dispatchFlow.enabledDispatchMethods;
  readonly fullDispatchOrder = this.dispatchFlow.fullDispatchOrder;
  readonly showShippingAddressModal = this.dispatchFlow.showShippingAddressModal;
  readonly savingShippingAddress = this.dispatchFlow.savingShippingAddress;
  readonly editingAddressId = this.dispatchFlow.editingAddressId;
  readonly editingInitialAddress = this.dispatchFlow.editingInitialAddress;

  dispatchOrder(): void {
    this.dispatchFlow.dispatchOrder();
  }

  onDispatchMethodSelected(method: DispatchMethod): void {
    this.dispatchFlow.onDispatchMethodSelected(method);
  }

  onCourierNameConfirmed(name: string): void {
    this.dispatchFlow.onCourierNameConfirmed(name);
  }

  onCourierNameClosed(): void {
    this.dispatchFlow.onCourierNameClosed();
  }

  onDispatchGenerated(note: Pick<DispatchNote, 'id' | 'status'>): void {
    this.dispatchFlow.onDispatchGenerated(note);
  }

  onDispatchNeedsAddress(): void {
    this.dispatchFlow.onDispatchNeedsAddress();
  }

  onDispatchAddressEdit(event: { addressId: number; payload: UpdateAddressPayload }): void {
    this.dispatchFlow.onDispatchAddressEdit(event);
  }

  onDispatchAddressSubmit(payload: CreateAddressPayload): void {
    this.dispatchFlow.onDispatchAddressSubmit(payload);
  }

  onDispatchLocationSelected(addressId: number): void {
    this.dispatchFlow.onDispatchLocationSelected(addressId);
  }

  /**
   * Emite el documento electrónico de esta venta BAJO DEMANDA.
   *
   * ## Qué hacía antes y por qué estaba mal
   *
   * Despachaba `InvoicingActions.createFromOrder`, que crea un borrador y
   * **nunca lo transmite**. El cajero pulsaba «Factura», recibía «Factura creada
   * exitosamente» y se iba con la certeza de haber emitido un documento que en
   * realidad seguía en `draft`, con su consecutivo reservado y sin CUFE. El
   * mensaje era verdadero y la conclusión falsa, que es la peor combinación.
   *
   * Ahora delega en el indicador fiscal, que llama a
   * `POST /store/invoicing/pos/orders/:id/emit` — el mismo motor y la misma
   * puerta de validación que el carril fiscal. El indicador es el dueño del
   * estado; este botón sólo lo empuja, para que no existan dos fuentes de verdad
   * sobre la misma venta.
   *
   * El único modal de este flujo lo abre esta función y sólo cuando el cajero
   * pulsa: la compuerta de configuración DIAN, que trae su CTA para terminar la
   * habilitación. El resultado de la emisión NUNCA abre nada.
   */
  createInvoice(): void {
    // Doble clic: ya hay una acción de «Factura» en vuelo (su loading tiene
    // salida garantizada por `invoiceWatchdog`).
    if (this.creatingInvoice()) return;
    if (!this.orderId) {
      this.toastService.warning('Esta venta todavía no tiene número de orden. Intenta de nuevo en un momento.');
      return;
    }
    this.creatingInvoice.set(true);
    this.restartInvoiceWatchdog(PosOrderConfirmationComponent.INVOICE_ACTION_TIMEOUT_MS);
    // Si la carga anterior falló (no 403), este clic la vuelve a pedir y
    // `resolveInvoiceClick` espera su resultado.
    this.ensureDianConfigsLoaded();
    this.resolveInvoiceClick();
  }

  /**
   * Decide qué hace el clic en «Factura» con lo que se sabe AHORA. Se vuelve a
   * llamar cuando llega lo que faltaba (la config DIAN o la consulta en vuelo
   * del indicador), así ningún clic se pierde en silencio.
   */
  private resolveInvoiceClick(): void {
    this.decideInvoiceClick();
    this.releaseAfterInvoice();
  }

  private decideInvoiceClick(): void {
    if (!this.creatingInvoice()) return;

    // 1. Config DIAN cargando: se espera su resultado (con tope propio).
    if (this.dianConfigsLoading()) {
      this.restartInvoiceWatchdog(PosOrderConfirmationComponent.INVOICE_CONFIG_WAIT_MS);
      this.invoiceAwaitingConfig.set(true);
      return;
    }

    // 2. Sin permiso para leer la config DIAN: la config nunca se cargó, así
    //    que `dianStatus()` dice `configured: false`. No es «no configurado»:
    //    se avisa del permiso faltante con su propia razón.
    if (!this.authFacade.hasPermission('invoicing:read')) {
      this.finishInvoiceAction();
      this.notConfiguredReason.set('no_permission');
      this.isNotConfiguredModalOpen.set(true);
      return;
    }

    // 2b. La carga de la config DIAN falló: no es «no configurado». Un 403
    //     (permiso revocado con la sesión abierta) es permiso faltante; otro
    //     error se avisa y el siguiente clic vuelve a cargar.
    if (this.dianConfigsError()) {
      this.finishInvoiceAction();
      if (this.dianConfigsErrorStatus() === 403) {
        this.notConfiguredReason.set('no_permission');
        this.isNotConfiguredModalOpen.set(true);
      } else {
        this.dianConfigsRequested = false;
        this.toastService.warning(
          'No se pudo consultar la configuración DIAN. Intenta de nuevo.',
        );
      }
      return;
    }

    // 3. Sin FE configurada: bloqueo.
    const dian = this.dianStatus();
    if (!dian.configured) {
      this.finishInvoiceAction();
      this.notConfiguredReason.set(dian.reason ?? 'missing');
      this.isNotConfiguredModalOpen.set(true);
      return;
    }

    const status = this.fiscalStatus();

    // 4. Ya emitida: NO se reemite (sería un hecho económico distinto). Se
    //    reimprime el ticket con sus datos fiscales.
    if (status?.state === 'issued' || status?.state === 'contingency') {
      this.finishInvoiceAction();
      this.manualInvoicePrintFor = null;
      const number = status.invoice_number ? ` ${status.invoice_number}` : '';
      if (status.state === 'issued') {
        this.toastService.info(`Esta venta ya tiene factura electrónica${number}.`);
      } else {
        this.toastService.warning(
          `Esta venta ya tiene factura electrónica${number}, expedida en contingencia.`,
        );
      }
      this.printReceipt('explicit');
      return;
    }

    const indicator = this.fiscalIndicator();
    if (!indicator) {
      this.finishInvoiceAction();
      this.toastService.error('No se pudo iniciar la factura. Cierra la venta y ábrela desde Órdenes.');
      return;
    }

    // 5. El indicador ya está consultando: se espera esa respuesta y se decide
    //    con ella (antes el clic se perdía y el botón se apagaba sin más).
    if (indicator.working()) {
      this.invoiceAwaitingStatus = true;
      return;
    }

    // 6. Envío en curso: se CONSULTA, nunca se reemite — un segundo POST
    //    podría transmitir dos veces. Si no, se emite. El resultado lo avisa
    //    `onFiscalStatus`.
    this.awaitingManualEmit = true;
    this.manualInvoicePrintFor = this.orderId;
    this.invoiceClickWasQuery = status?.state === 'pending';
    const started = this.invoiceClickWasQuery
      ? indicator.refresh()
      : indicator.emitNow();
    if (!started) {
      this.invoiceClickWasQuery = false;
      this.awaitingManualEmit = false;
      this.manualInvoicePrintFor = null;
      this.finishInvoiceAction();
      this.toastService.warning('No se pudo iniciar la factura. Intenta de nuevo.');
    }
  }

  /** Apaga el loading de «Factura» y todo lo que lo mantenía esperando. */
  private finishInvoiceAction(): void {
    this.clearInvoiceWatchdog();
    this.invoiceAwaitingConfig.set(false);
    this.invoiceAwaitingStatus = false;
    this.invoiceClickWasQuery = false;
    this.creatingInvoice.set(false);
  }

  private restartInvoiceWatchdog(ms: number): void {
    this.clearInvoiceWatchdog();
    this.invoiceWatchdog = setTimeout(() => {
      this.invoiceWatchdog = null;
      if (!this.creatingInvoice()) return;
      const waitingConfig = this.invoiceAwaitingConfig();
      this.awaitingManualEmit = false;
      this.finishInvoiceAction();
      this.releaseAfterInvoice();
      this.toastService.warning(
        waitingConfig
          ? 'No se pudo verificar la configuración de facturación electrónica. Intenta de nuevo.'
          : 'La factura está tardando más de lo normal. Puede seguir en proceso: su estado se actualiza en esta pantalla y puedes volver a pulsar «Factura» para consultarlo.',
      );
    }, ms);
  }

  private clearInvoiceWatchdog(): void {
    if (this.invoiceWatchdog !== null) {
      clearTimeout(this.invoiceWatchdog);
      this.invoiceWatchdog = null;
    }
  }

  private startPrintWatchdog(settled: () => void): void {
    this.clearPrintWatchdog();
    this.printWatchdog = setTimeout(() => {
      this.printWatchdog = null;
      if (!this.printing()) return;
      // Sin toast de error: la impresión pudo salir (p. ej. el diálogo del
      // navegador sigue abierto). Sólo se libera el botón.
      console.warn('[POS] La impresión no respondió a tiempo; se libera el botón.');
      this.printing.set(false);
      this.flushQueuedManualInvoicePrint();
      settled();
    }, PosOrderConfirmationComponent.PRINT_ACTION_TIMEOUT_MS);
  }

  private clearPrintWatchdog(): void {
    if (this.printWatchdog !== null) {
      clearTimeout(this.printWatchdog);
      this.printWatchdog = null;
    }
  }

  private finishPrinting(): void {
    this.clearPrintWatchdog();
    this.printing.set(false);
    this.flushQueuedManualInvoicePrint();
  }

  /** Saca la FE manual que esperaba a que terminara otra impresión (H1 r2). */
  private flushQueuedManualInvoicePrint(): void {
    const queued = this.queuedManualInvoicePrintFor;
    this.queuedManualInvoicePrintFor = null;
    if (queued && queued === this.orderId) this.printManualInvoice();
  }

  /**
   * Cada lectura del estado fiscal que hace el indicador (la automática, cada
   * sondeo, y la que provoca el botón «Factura»).
   *
   * Hace dos cosas y ninguna interrumpe al cajero:
   *
   * 1. **Sella el ticket.** Si ya hay número de factura, se recuerda para que un
   *    tiquete impreso después se identifique como copia informativa de un
   *    documento que existe, en vez de declararse no validado ante la DIAN.
   *    Antes esto sólo ocurría si el cajero pulsaba «Factura» a mano; con la
   *    emisión automática, el documento salía y el ticket seguía mintiendo.
   * 2. **Avisa por toast SÓLO la emisión que el cajero pidió.** Los sondeos
   *    automáticos no notifican nada: el indicador ya está en pantalla diciendo
   *    exactamente lo mismo, y un toast por sondeo sería ruido cada cinco
   *    segundos.
   */
  onFiscalStatus(status: PosFiscalStatus): void {
    this.applyFiscalStatus(status);
    this.releaseAfterInvoice();
  }

  private applyFiscalStatus(status: PosFiscalStatus): void {
    this.fiscalStatus.set(status);
    // El cajero pidió la FE con «Factura» y todavía no salió (H1/H3).
    const manualPrintPending =
      this.orderId !== null && this.manualInvoicePrintFor === this.orderId;

    if (status.invoice_number) {
      this.electronicInvoice.set({
        number: status.invoice_number,
        cufe: status.cufe ?? undefined,
      });
    }

    // CP-POS-FE-AUTOPRINT — Resolución de auto-impresión encolada esperando a la DIAN
    if (
      this.awaitingFiscalPrint() &&
      this.orderId &&
      this.autoPrintedOrderId !== this.orderId
    ) {
      if (
        manualPrintPending &&
        (status.state === 'issued' || status.state === 'contingency')
      ) {
        // H3 — el cajero ya pidió la FE con «Factura»: manda su impresión
        // explícita (más abajo). La automática podía quedar suprimida por el
        // gate (FE con `auto_print` apagado) y aun así marcar la FE como
        // impresa, o ocupar `printing()`, y la manual no sacaba papel.
        this.cleanupFiscalPrintTimeout();
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
      } else if (status.state === 'issued') {
        this.cleanupFiscalPrintTimeout();
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
        this.autoPrintedFeOrderId = this.orderId;
        this.toastService.success(invoiceIssuedMessage(status.invoice_number));
        this.printReceipt('automatic');
      } else if (status.state === 'contingency') {
        this.cleanupFiscalPrintTimeout();
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
        this.autoPrintedFeOrderId = this.orderId;
        // Contingencia ≠ aceptación: se imprime el documento de contingencia
        // y se avisa con el mensaje real del backend, no con éxito DIAN.
        this.toastService.warning(status.message);
        this.printReceipt('automatic');
      } else if (status.state === 'failed') {
        this.cleanupFiscalPrintTimeout();
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
        const msg = invoiceFailedMessage(status);
        this.fiscalFallbackNotice.set(msg);
        this.toastService.warning(msg);
        this.printReceipt('automatic');
      } else if (status.state === 'not_applicable') {
        this.cleanupFiscalPrintTimeout();
        this.awaitingFiscalPrint.set(false);
        this.autoPrintedOrderId = this.orderId;
        this.printReceipt('automatic');
      }
    }

    // El clic en «Factura» que esperaba esta consulta decide ahora, con ella.
    if (this.invoiceAwaitingStatus) {
      this.invoiceAwaitingStatus = false;
      this.resolveInvoiceClick();
      return;
    }

    // Respuesta directa al clic (apaga el loading) o desenlace tardío de una
    // emisión manual que había quedado `pending` (sondeo posterior).
    const answersClick = this.awaitingManualEmit;

    // H2 r2 — el clic sólo consultó (un `pending`, quizá sintético por un fallo
    // de red) y el backend confirma que la venta NO tiene documento: el mismo
    // clic emite. Sin riesgo de doble emisión: no existe documento que reemitir.
    if (
      answersClick &&
      this.invoiceClickWasQuery &&
      status.state === 'not_applicable' &&
      status.reason === 'not_emitted'
    ) {
      this.invoiceClickWasQuery = false;
      this.awaitingManualEmit = false;
      this.restartInvoiceWatchdog(PosOrderConfirmationComponent.INVOICE_ACTION_TIMEOUT_MS);
      this.resolveInvoiceClick();
      return;
    }

    if (!answersClick && !manualPrintPending) return;
    if (answersClick) {
      this.awaitingManualEmit = false;
      this.finishInvoiceAction();
    }
    if (status.state !== 'pending') {
      this.manualInvoicePrintFor = null;
    }

    switch (status.state) {
      case 'issued':
        this.toastService.success(invoiceIssuedMessage(status.invoice_number));
        this.printManualInvoice();
        break;
      case 'contingency':
        this.toastService.warning(status.message);
        this.printManualInvoice();
        break;
      case 'failed':
        // El detalle accionable —qué falta y dónde se corrige— ya está impreso
        // bajo el ticket, en el indicador. El toast sólo avisa que hay algo que
        // mirar.
        this.toastService.error(status.message);
        break;
      case 'not_applicable':
        if (answersClick) this.toastService.info(status.message);
        break;
      default:
        // Un sondeo que sigue en `pending` no repite el aviso cada 5 s.
        if (answersClick) {
          this.toastService.info(
            'El documento electrónico va en camino. La venta ya está registrada.',
          );
        }
    }
  }

  /**
   * R6.1 — «Factura» pulsada a mano es una EMISIÓN MANUAL: al ser aceptada (o
   * expedida en contingencia) se IMPRIME siempre, como impresión explícita.
   * No depende de la emisión automática (`invoicing.pos.auto_emit`) ni del flag
   * de impresión automática del formato: esos gobiernan sólo lo que ocurre
   * solo al cerrar la venta. El guard `autoPrintedFeOrderId` evita imprimirla
   * dos veces si la auto-impresión ya la había sacado.
   */
  private printManualInvoice(): void {
    const orderId = this.orderId;
    if (!orderId) return;
    if (this.autoPrintedFeOrderId === orderId) {
      this.releaseDispatchTicket(orderId);
      return;
    }
    // H1 r2 — con otra impresión en curso, printReceipt la descartaría y la FE
    // quedaría marcada como impresa sin salir: se encola hasta que termine.
    if (this.printing()) {
      this.queuedManualInvoicePrintFor = orderId;
      return;
    }
    this.autoPrintedFeOrderId = orderId;
    this.printReceipt('explicit');
  }

  /** Lo que falta para emitir, ya traducido a filas accionables. */
  readonly fiscalRequirements = computed<SaveRequirement[]>(() => {
    const status = this.fiscalStatus();
    if (!status || status.state === 'issued' || status.state === 'not_applicable') {
      return [];
    }
    const findings = status.requirements ?? [];
    if (findings.length === 0) return [];
    const isCustomer = (f: InvoiceEmitReadinessFinding) =>
      /^(customer[_.]|acquirer)/.test(f.field ?? '');
    const blockers = findings.filter((f) => f.severity === 'blocker');
    const identity = blockers.filter(isCustomer);
    const document = blockers.filter((f) => !isCustomer(f));
    const verdict = {
      emittable: false,
      findings: blockers,
      blockers,
      warnings: [],
      has_items: true,
      identity: {
        emittable: identity.length === 0,
        mode: 'nominative',
        findings: identity,
        blockers: identity,
        warnings: [],
        normalized: null,
      },
      fiscal_document: {
        emittable: document.length === 0,
        document_type: '',
        findings: document,
        blockers: document,
        warnings: [],
        computed: {},
      },
    } as unknown as EmitReadinessVerdict;
    return toEmitRequirements(verdict);
  });

  /**
   * Acción de una fila de requisito. En el POS sólo se navega: la venta ya está
   * cobrada y no hay formulario de factura donde hacer foco; los datos del
   * cliente con ficha llegan como `target: 'config'` + `cta` a esa ficha.
   */
  onRequirementAction(req: SaveRequirement): void {
    const action = req.action;
    if (!action) return;
    this.showRequirementsModal.set(false);
    if (action.kind === 'navigate' && action.target) {
      this.onModalClosed();
      void this.router.navigateByUrl(action.target);
    }
  }

  /** Envio a la DIAN en curso: el boton «Factura» no debe disparar otro. */
  readonly fiscalPending = computed(
    () => this.fiscalStatus()?.state === 'pending',
  );

  /** La DIAN ya aceptó el documento de esta venta. */
  readonly alreadyIssued = computed(
    () => this.fiscalStatus()?.state === 'issued',
  );

  readonly invoiceButtonTitle = computed(() =>
    this.alreadyIssued()
      ? 'Esta venta ya tiene factura electrónica: reimprimirla'
      : this.fiscalPending()
        ? 'Consultar el estado de la factura electrónica'
        : 'Emitir la factura electrónica de esta venta',
  );

  formatCurrency(amount: number): string {
    return this.currencyService.format(amount);
  }

  /** QUI-1080 — "300", "0,3": mismo formato que el carrito y el tiquete. */
  formatSaleAmount(value: number | null | undefined): string {
    return formatSaleAmount(value);
  }

  /**
   * Construye el `DispatchTicketData` desde el `orderData` actual. La dirección
   * puede venir incompleta desde el POS (el endpoint del POS puede no devolver
   * `addresses_orders_shipping_address_idToaddresses`); cuando falta, el
   * tiquete se imprime con campos vacíos — no bloqueamos la venta por eso.
   */
  private buildDispatchTicketData(order: any): DispatchTicketData {
    const lines = order?.items || order?.order_items || [];
    const items = lines.filter((item: any) => !item.cancelled_at).map(
      (item: any) => ({
        sku:
          item.sku ||
          item.product_sku ||
          item.variant_sku ||
          item.products?.sku ||
          item.product_variants?.sku ||
          '',
        productName: item.product_name || item.name || 'Producto',
        orderedQty: Number(item.quantity || 0),
        dispatchedQty: Number(item.quantity || 0),
        ...(item.dispatch_texts ?? dispatchTicketLineTexts(item)),
      }),
    );

    const address =
      order?.addresses_orders_shipping_address_idToaddresses ||
      order?.shipping_address_snapshot ||
      null;
    const user = this.authFacade.getCurrentUser();
    const storeName = user?.store?.name || 'Vendix';

    return {
      orderId: order?.id,
      orderNumber: this.derivedOrderNumber(),
      dateFormatted: formatPosDateTime(
        this.orderData()?.created_at,
        this.settingsFacade.timezone(),
      ),
      storeName,
      customer: {
        name: this.derivedCustomerName(),
        addressLine1: address?.address_line1 || '',
        addressLine2: address?.address_line2,
        city: address?.city,
      },
      items,
    };
  }
}

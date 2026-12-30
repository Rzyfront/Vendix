import { ChangeDetectionStrategy, Component, DestroyRef, Injector, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../../environments/environment';
import { parseApiError, readApiErrorStatus } from '../../../../../../core/utils/parse-api-error';
import {
  ItemCancellationModalComponent,
  ToastService,
  type ItemCancellationPreview,
  type ItemCancellationSubmit,
} from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { MONEY_REFUND_ISSUE_TEXT, moneyRefundIssue } from '../order-money-refund-modal/money-refund-notice.util';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import {
  cancelDeliveredBody,
  readCancelSurplus,
  readCouponLoss,
  type CancelCoupon,
  type CancelCouponLoss,
  type CancelDeliveredPreview,
  type CancelSurplus,
  type CancelSurplusMethod,
  type ReturnedSurplus,
} from './delivered-cancel.util';

export interface DeliveredCancellationTarget {
  orderId: number;
  itemId: number;
  itemName: string;
  quantity: number;
  /** De `partialCancelMaxUnits`: 1 = solo la línea entera. */
  maxUnits: number;
  partialNotice: string | null;
  currentTotal: number;
  /** Totales previstos para esas unidades; ausente si la pantalla no tiene los datos. */
  preview?: (units: number) => ItemCancellationPreview | null;
  /**
   * La cuenta tiene descuento: en una mesa abierta se recalcula con lo que queda, así que
   * el total previsto (y si el cupón sigue aplicando) lo dice el servidor.
   */
  serverPreview?: boolean;
}

interface CancelDeliveredResponse {
  data?: {
    item_cancel_stale?: boolean;
    returned_surplus?: ReturnedSurplus;
    /** QUI-1507 — comanda física que ya salió con más unidades. */
    kitchen_correction_document_ids?: string[];
    /** No se pudo ajustar el impuesto que los pagos anteriores ya asentaron. */
    tax_review_needed?: boolean;
  } | null;
}

/**
 * QUI-1440 — cancelar un producto ya entregado: la misma ventana y las mismas
 * reglas desde el detalle de la orden, la mesa y la estación. Pide motivo, qué
 * pasó con el producto y cuántas unidades; si lo pagado queda por encima del nuevo
 * total, muestra el sobrante y pregunta qué hacer con él antes de cancelar.
 *
 * Móntalo solo mientras haya un producto elegido (`@if (target(); as t)`).
 */
@Component({
  selector: 'app-delivered-item-cancellation',
  standalone: true,
  imports: [ItemCancellationModalComponent, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './delivered-item-cancellation.component.html',
})
export class DeliveredItemCancellationComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  readonly target = input.required<DeliveredCancellationTarget>();

  /** Se cerró la ventana (con o sin cancelación). */
  readonly closed = output<void>();
  /** La cuenta cambió: hay que volver a leerla. */
  readonly changed = output<void>();
  /** Ya está pagado: corresponde Reembolsar. Trae el mensaje del servidor. */
  readonly refundRequired = output<string>();
  readonly inFlightChange = output<boolean>();

  readonly inFlight = signal(false);
  readonly error = signal<string | null>(null);
  readonly quantity = signal(1);
  readonly surplus = signal<CancelSurplus | null>(null);
  readonly surplusMethod = signal<CancelSurplusMethod | null>(null);

  /** El cupón de la mesa deja de aplicar: se avisa antes de confirmar. */
  readonly couponLoss = signal<CancelCouponLoss | null>(null);
  /** El cupón que sigue, con su descuento recalculado. */
  readonly keptCoupon = signal<CancelCoupon | null>(null);
  readonly previewLoading = signal(false);
  private readonly serverPreview = signal<ItemCancellationPreview | null>(null);
  private destroyed = false;

  readonly confirmLabel = computed(() => {
    if (this.surplus()) return 'Cancelar y resolver el sobrante';
    return this.couponLoss() ? 'Cancelar y quitar el cupón' : 'Confirmar cancelación';
  });

  readonly preview = computed(() => {
    const target = this.target();
    // Con descuento solo hay parcial si no mueve dinero: el servidor calcula la línea entera.
    if (target.serverPreview) return this.serverPreview();
    return target.preview?.(target.maxUnits > 1 ? this.quantity() : target.quantity) ?? null;
  });

  constructor() {
    // El modal solo devuelve el foco al cerrarse; aquí se destruye con la ventana.
    const opener = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (opener?.isConnected) opener.focus();
    });
  }

  ngOnInit(): void {
    if (this.target().serverPreview) this.loadPreview();
  }

  private url(target: DeliveredCancellationTarget): string {
    return `${environment.apiUrl}/store/orders/${target.orderId}/flow/items/${target.itemId}/cancel-delivered`;
  }

  /** Sin respuesta no se inventa un total: el servidor vuelve a revisar todo al confirmar. */
  private loadPreview(): void {
    this.previewLoading.set(true);
    this.http
      .post<{ data?: CancelDeliveredPreview | null }>(`${this.url(this.target())}/preview`, {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.previewLoading.set(false);
          if (!data) return;
          this.serverPreview.set({
            liveSubtotal: data.subtotal,
            liveTax: data.tax,
            currentTip: data.tip,
            newTip: data.tip,
            tipRederived: false,
            previewTotal: data.new_total,
          });
          this.couponLoss.set(readCouponLoss(data));
          this.keptCoupon.set(data.coupon && !data.coupon.lost && data.coupon.discount > 0 ? data.coupon : null);
        },
        error: () => this.previewLoading.set(false),
      });
  }

  /** Otras unidades = otro sobrante: se vuelve a preguntar. */
  setQuantity(units: number): void {
    if (units === this.quantity()) return;
    this.quantity.set(units);
    this.clearSurplus();
  }

  close(): void {
    if (!this.inFlight()) this.closed.emit();
  }

  submit(result: ItemCancellationSubmit): void {
    if (this.inFlight()) return;
    const target = this.target();
    const surplus = this.surplus();
    const method = this.surplusMethod();
    if (surplus && !method) return;
    const body = cancelDeliveredBody(
      result,
      target,
      surplus && method ? { method, amount: surplus.surplus } : null,
      this.couponLoss() !== null,
    );
    this.setInFlight(true);
    this.error.set(null);
    this.http
      .post<CancelDeliveredResponse>(this.url(target), body)
      // Sin `takeUntilDestroyed`, igual que «Devolver dinero»: el sobrante ya puede ir en
      // camino y sus avisos se dicen aunque la persona cambie de pantalla.
      .subscribe({
        next: (response) => {
          this.setInFlight(false);
          const returned = response?.data?.returned_surplus;
          if (response?.data?.item_cancel_stale) {
            this.toast.warning(
              returned
                ? 'La línea cambió antes de cancelar: el producto no se canceló, pero el sobrante ya salió. Revisa la cuenta.'
                : 'La línea cambió antes de cancelar (otro equipo o doble clic): no se canceló nada. Revisa las cantidades.',
            );
          } else {
            const units = body.quantity ?? target.quantity;
            this.toast.success(
              units < target.quantity
                ? `${units} de ${target.quantity} canceladas; quedan ${target.quantity - units}`
                : 'Producto cancelado',
            );
          }
          const corrections = response?.data?.kitchen_correction_document_ids;
          if (corrections?.length) {
            this.injector.get(KitchenTicketPrintService).printCorrection(corrections);
          }
          if (returned && !this.warnReturned(returned)) {
            this.toast.success(
              returned.method === 'store_credit'
                ? 'El sobrante quedó a favor del cliente'
                : 'El sobrante quedó registrado como devuelto al cliente',
            );
          }
          if (response?.data?.tax_review_needed) {
            this.toast.warning(
              'El impuesto de los pagos anteriores no se pudo ajustar solo. Pide a quien lleva la contabilidad que lo revise.',
            );
          }
          if (this.destroyed) return;
          this.changed.emit();
          this.closed.emit();
        },
        error: (err: unknown) => this.onError(err, body.surplus_method !== undefined),
      });
  }

  private onError(err: unknown, sentSurplus = false): void {
    this.setInFlight(false);
    const parsed = parseApiError(err);
    const details = parsed.details as
      | { surplus_returned?: boolean; returned_surplus?: ReturnedSurplus; coupon?: CancelCoupon; new_total?: number }
      | null
      | undefined;
    if (details?.returned_surplus) this.warnReturned(details.returned_surplus);
    if (this.destroyed) {
      if (details?.surplus_returned) this.toast.warning(parsed.userMessage);
      return;
    }
    if (parsed.errorCode === 'ORD_ITEM_CANCEL_COUPON_001') {
      const loss = readCouponLoss(details);
      this.clearSurplus();
      this.couponLoss.set(loss);
      this.keptCoupon.set(null);
      // El bloque del cupón ya lo explica.
      if (loss) return;
    }
    if (parsed.errorCode === 'ORD_ITEM_CANCEL_PAID_001') {
      this.refundRequired.emit(parsed.userMessage);
      return;
    }
    if (parsed.errorCode === 'ORD_ITEM_CANCEL_SURPLUS_001') {
      const again = this.surplus() !== null;
      this.clearSurplus();
      this.surplus.set(readCancelSurplus(parsed.details));
      // La primera vez el bloque del sobrante ya lo explica.
      if (this.surplus() && !again) return;
      // La plata salió pero el producto sigue: la pantalla de atrás ya no es cierta.
      if (details?.surplus_returned) {
        this.changed.emit();
      }
    }
    // Sin una respuesta clara, el sobrante pudo haber salido: se vuelve a leer la cuenta y
    // al repetir el servidor solo pide lo que todavía sobre.
    const status = readApiErrorStatus(err) ?? 0;
    if (sentSurplus && (status < 400 || status >= 500 || status === 408)) {
      this.clearSurplus();
      this.changed.emit();
      this.error.set(
        'No supimos si el sobrante alcanzó a salir. Revisa los reembolsos de la orden antes de volver a confirmar.',
      );
      return;
    }
    this.error.set(parsed.userMessage || 'No se pudo cancelar el producto');
  }

  /** Los mismos avisos de «Devolver dinero», uno por cada problema. `true` si hubo alguno. */
  private warnReturned(returned: ReturnedSurplus): boolean {
    const issues = new Set(
      (returned.refunds ?? []).map(moneyRefundIssue).filter((issue) => issue !== null),
    );
    for (const issue of issues) this.toast.warning(MONEY_REFUND_ISSUE_TEXT[issue]);
    return issues.size > 0;
  }

  private clearSurplus(): void {
    this.surplus.set(null);
    this.surplusMethod.set(null);
  }

  private setInFlight(value: boolean): void {
    this.inFlight.set(value);
    if (!this.destroyed) this.inFlightChange.emit(value);
  }
}

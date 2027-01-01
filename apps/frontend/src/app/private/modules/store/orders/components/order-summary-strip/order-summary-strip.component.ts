import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BadgeComponent, BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { OrderPaymentSealComponent } from '../../../payment-center/components/order-payment-seal/order-payment-seal.component';
import { OrderPaymentSeal, PAYMENTS_VIEW_PERMISSION } from '../../../payment-center/interfaces/payment-center.interface';
import {
  ORDER_PAYMENT_STATUS_VIEW,
  OrderPaymentStatus,
  PAYMENT_NOTE_VIEW,
  orderPaymentStatusView,
} from '../../utils/order-payment-status.util';
import { OrderPaymentStatusBadgeComponent } from '../order-payment-status-badge/order-payment-status-badge.component';

/** Un dato de la barra; van del más al menos usado, porque los últimos son los que se pliegan. */
export interface OrderSummaryItem {
  id: 'channel' | 'delivery' | 'production' | 'table' | 'credit' | 'forced';
  icon: string;
  label: string;
  value: string;
  /** Color del icono en celular. */
  tone?: BadgeVariant;
  /** En computador el dato se pinta como píldoras en vez de «Etiqueta: valor». */
  badges?: { text: string; variant: BadgeVariant }[];
  hint?: string;
  /** Número corto sobre el icono en celular (la mesa). */
  count?: string;
  editable?: boolean;
}

const TONES: Record<BadgeVariant, string> = {
  success: 'text-success',
  neutral: 'text-text-secondary',
  error: 'text-error',
  primary: 'text-info',
  info: 'text-info',
  service: 'text-text-secondary',
  warning: 'text-warning',
};

/**
 * QUI-1551 · «Resumen de compra»: una sola fila con el color del pago. En celular son iconos y el estado
 * (toda la barra abre el detalle); en computador, los datos completos, y lo que no quepa va al detalle.
 */
@Component({
  selector: 'app-order-summary-strip',
  standalone: true,
  imports: [
    BadgeComponent,
    IconComponent,
    NgTemplateOutlet,
    OrderPaymentSealComponent,
    OrderPaymentStatusBadgeComponent,
    RouterLink,
    TooltipComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './order-summary-strip.component.html',
})
export class OrderSummaryStripComponent {
  private readonly auth = inject(AuthFacade);

  readonly items = input.required<OrderSummaryItem[]>();
  readonly status = input<OrderPaymentStatus | null>(null);
  readonly seal = input<OrderPaymentSeal | null>(null);
  readonly editDelivery = output<void>();

  readonly open = signal(false);
  readonly tint = computed(() => {
    const status = this.status();
    return status ? orderPaymentStatusView(status).tint : ORDER_PAYMENT_STATUS_VIEW.unpaid.tint;
  });

  /** Estado en celular: el sello no cabe entero, así que su veredicto va junto al estado. */
  readonly compactStatus = computed<{ label: string; note: string | null; variant: BadgeVariant } | null>(() => {
    const status = this.status();
    const seal = this.seal();
    const view = status ? orderPaymentStatusView(status) : null;
    if (seal) {
      const fraud = seal.status === 'possible_fraud';
      const verdict = fraud ? 'Posible estafa' : 'Validado';
      return {
        label: view?.label ?? verdict,
        note: view ? verdict : null,
        variant: fraud ? 'warning' : (view?.variant ?? 'success'),
      };
    }
    return view && { label: view.label, note: status!.note && PAYMENT_NOTE_VIEW[status!.note].label, variant: view.variant };
  });
  readonly compactLabel = computed(() => {
    const status = this.compactStatus();
    const payment = status ? `. Pago: ${[status.label, status.note].filter(Boolean).join(', ')}` : '';
    return `Resumen de compra. ${this.items().map((item) => `${item.label}: ${item.value}`).join(', ')}${payment}`;
  });

  readonly help = computed(() => {
    const note = this.status()?.note;
    if (!note || this.seal()?.status === 'validated') return null;
    return {
      text: PAYMENT_NOTE_VIEW[note].hint,
      activate: note === 'unvalidated' && this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION),
    };
  });

  private readonly row = viewChild.required<ElementRef<HTMLElement>>('row');
  private readonly rowWidth = signal(0);
  /** Datos que no caben en la fila de computador: pasan a la segunda línea, que no se ve. */
  readonly folded = signal<ReadonlySet<string>>(new Set());

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const observer = new ResizeObserver(([entry]) => this.rowWidth.set(entry.contentRect.width));
      observer.observe(this.row().nativeElement);
      destroyRef.onDestroy(() => observer.disconnect());
    });
    afterRenderEffect({
      read: () => {
        this.items();
        this.rowWidth();
        const cells = Array.from(this.row().nativeElement.children) as HTMLElement[];
        const top = cells[0]?.offsetTop ?? 0;
        this.folded.set(new Set(cells.filter((cell) => cell.offsetTop > top).map((cell) => cell.dataset['item']!)));
      },
    });
  }

  protected tone(item: OrderSummaryItem): string {
    return TONES[item.tone ?? 'neutral'];
  }
  protected toggle(): void {
    this.open.update((open) => !open);
  }
}

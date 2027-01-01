import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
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
  fraudSealDetail,
  fraudSealExplanation,
  orderPaymentStatusView,
} from '../../utils/order-payment-status.util';
import { OrderPaymentStatusBadgeComponent } from '../order-payment-status-badge/order-payment-status-badge.component';

/** Un dato de la barra; van del más al menos usado, porque los últimos son los que se pliegan. */
export interface OrderSummaryItem {
  id: 'channel' | 'delivery' | 'production' | 'table' | 'credit' | 'forced';
  icon: string;
  label: string;
  /** Etiqueta corta en celular (Opción A: icono + etiqueta corta en una sola fila). */
  shortLabel: string;
  value: string;
  /** Color del icono y de la ficha en celular. */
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

const TILE_TONES: Record<BadgeVariant, string> = {
  success: 'bg-success/15 border-success/30 text-green-800',
  neutral: 'bg-surface/80 border-border text-text-secondary',
  error: 'bg-error/15 border-error/30 text-red-800',
  primary: 'bg-info/15 border-info/30 text-blue-800',
  info: 'bg-info/15 border-info/30 text-blue-800',
  service: 'bg-surface/80 border-border text-text-secondary',
  warning: 'bg-warning/15 border-warning/30 text-amber-800',
};

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * QUI-1551 · «Resumen de compra»: una sola fila con el color del pago (o rojo fuerte si el
 * validador detecta posible estafa). En celular muestra Opción A (icono + etiqueta corta) y el
 * estado (toda la barra abre el detalle); en computador, los datos completos y lo que no cabe
 * se pliega en el detalle.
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
  styles: [
    `
      .strip-tile-label {
        font-size: 0.5rem;
      }
      .strip-tile-count {
        font-size: 0.5rem;
      }
    `,
  ],
})
export class OrderSummaryStripComponent {
  private readonly auth = inject(AuthFacade);

  readonly items = input.required<OrderSummaryItem[]>();
  readonly status = input<OrderPaymentStatus | null>(null);
  readonly seal = input<OrderPaymentSeal | null>(null);
  readonly editDelivery = output<void>();

  readonly open = signal(false);
  readonly isFraud = computed(() => this.seal()?.status === 'possible_fraud');
  readonly fraudDetail = computed(() => {
    const seal = this.seal();
    return seal && seal.status === 'possible_fraud' ? fraudSealDetail(seal) : null;
  });
  readonly fraudHelp = computed(() => {
    const seal = this.seal();
    if (!seal || seal.status !== 'possible_fraud') return null;
    return {
      text: fraudSealExplanation(seal),
      canOpen: this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION),
      paymentRef: seal.payment_ref,
    };
  });

  /** Borde del contenedor (y fondo en modo normal). En fraude el fondo rojo fuerte va solo en la barra. */
  readonly sectionBorder = computed(() => {
    if (this.isFraud()) return 'border-red-700';
    const status = this.status();
    return status ? orderPaymentStatusView(status).tint : ORDER_PAYMENT_STATUS_VIEW.unpaid.tint;
  });

  /** Estado en celular cuando no hay alerta de fraude. */
  readonly compactStatus = computed<{ label: string; note: string | null; variant: BadgeVariant } | null>(() => {
    if (this.isFraud()) return null;
    const status = this.status();
    const seal = this.seal();
    const view = status ? orderPaymentStatusView(status) : null;
    if (seal) {
      return {
        label: view?.label ?? 'Validado',
        note: view ? 'Validado' : null,
        variant: view?.variant ?? 'success',
      };
    }
    return view && { label: view.label, note: status!.note && PAYMENT_NOTE_VIEW[status!.note].label, variant: view.variant };
  });

  readonly compactLabel = computed(() => {
    const itemsText = this.items()
      .map((item) => `${item.label}: ${item.value}`)
      .join(', ');
    if (this.isFraud()) {
      const detail = this.fraudDetail();
      return `Resumen de compra. ${itemsText}. Pago: ${['Posible estafa', detail].filter(Boolean).join(', ')}`;
    }
    const status = this.compactStatus();
    const payment = status ? `. Pago: ${[status.label, status.note].filter(Boolean).join(', ')}` : '';
    return `Resumen de compra. ${itemsText}${payment}`;
  });

  /**
   * Ayuda para transferencias sin validar o rechazadas. Si el validador automático ya está activo
   * (hay sello `validated` o `possible_fraud`), nunca ofrece activarlo.
   */
  readonly help = computed(() => {
    const note = this.status()?.note;
    if (!note || this.seal()) return null;
    return {
      text: PAYMENT_NOTE_VIEW[note].hint,
      activate: note === 'unvalidated' && this.auth.hasPermission(PAYMENTS_VIEW_PERMISSION),
    };
  });

  private readonly row = viewChild<ElementRef<HTMLElement>>('row');
  private readonly rowWidth = signal(0);
  /** Datos que no caben en la fila de computador: pasan a la segunda línea, que no se ve. */
  readonly folded = signal<ReadonlySet<string>>(new Set());

  constructor() {
    afterRenderEffect((onCleanup) => {
      const el = this.row()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(([entry]) => this.rowWidth.set(entry.contentRect.width));
      observer.observe(el);
      onCleanup(() => observer.disconnect());
    });
    afterRenderEffect({
      read: () => {
        const el = this.row()?.nativeElement;
        this.items();
        this.rowWidth();
        if (!el) return;
        const cells = Array.from(el.children) as HTMLElement[];
        const top = cells[0]?.offsetTop ?? 0;
        const next = new Set(cells.filter((cell) => cell.offsetTop > top).map((cell) => cell.dataset['item']!));
        if (!setsEqual(this.folded(), next)) {
          this.folded.set(next);
        }
      },
    });
  }

  protected tone(item: OrderSummaryItem): string {
    return TONES[item.tone ?? 'neutral'];
  }

  protected tileClass(item: OrderSummaryItem): string {
    // Mesa lleva el número en ámbar sobre ficha neutra, igual que el mockup Opción A.
    if (item.id === 'table') return TILE_TONES.neutral;
    return TILE_TONES[item.tone ?? 'neutral'];
  }

  protected toggle(): void {
    this.open.update((open) => !open);
  }
}

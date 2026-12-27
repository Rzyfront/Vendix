import {
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { Router } from '@angular/router';

import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { TimelineComponent } from '../../../../../../shared/components/timeline/timeline.component';
import { TimelineStep } from '../../../../../../shared/components/timeline/timeline.interfaces';
import {
  ResponsiveDataViewComponent,
  TableColumn,
  ItemListCardConfig,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { DispatchNoteAddressEditorComponent } from '../../../../../../shared/components';
import type { AddressPayload } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNote, DispatchNoteStatus } from '../../interfaces/dispatch-note.interface';
import {
  isShippingDispatchNote,
  ROUTE_DRIVER_PREVAILS_HINT,
} from '../../utils/dispatch-shipping.util';
import {
  canCloseWithoutCollection,
  canCollectAndClose,
  CLOSE_LABEL,
  COLLECT_AND_CLOSE_LABEL,
} from '../../utils/dispatch-collection.util';
import {
  CARD_TERMINAL_DUE_LABEL,
  cardTerminalDue,
} from '../../../planillas-rutas/utils/card-terminal-due.util';
import { isActiveRouteStop } from '../../utils/active-route-stop.util';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

const STATUS_LABELS: Record<DispatchNoteStatus, string> = {
  draft: 'Borrador',
  confirmed: 'Confirmada',
  delivered: 'Entregada',
  received: 'Recibida',
  invoiced: 'Cerrada',
  voided: 'Anulada',
};

const BADGE_COLOR_MAP: Record<DispatchNoteStatus, StickyHeaderBadgeColor> = {
  draft: 'gray',
  confirmed: 'blue',
  delivered: 'green',
  received: 'blue',
  invoiced: 'blue',
  voided: 'red',
};

/** Plantilla de dirección vacía para normalizar strings legacy → AddressPayload. */
const EMPTY_ADDRESS: AddressPayload = {
  address_line1: null,
  address_line2: null,
  city: null,
  state_province: null,
  country_code: null,
  postal_code: null,
  phone_number: null,
  latitude: null,
  longitude: null,
};

@Component({
  selector: 'app-dispatch-note-detail',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    TimelineComponent,
    ResponsiveDataViewComponent,
    IconComponent,
    DispatchNoteAddressEditorComponent,
],
  templateUrl: './dispatch-note-detail.component.html',
})
export class DispatchNoteDetailComponent {
  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;
  /** Datáfono payment still pending on the order (0 when it does not apply). */
  readonly cardDue = computed(() => cardTerminalDue(this.dispatch_note()));

  private currencyService = inject(CurrencyFormatService);
  private router = inject(Router);

  // ── Inputs ──────────────────────────────────────────
  readonly dispatch_note = input.required<DispatchNote>();

  // ── Outputs ─────────────────────────────────────────
  readonly confirmAction = output<DispatchNote>();
  readonly deliverAction = output<DispatchNote>();
  readonly voidAction = output<DispatchNote>();
  readonly invoiceAction = output<DispatchNote>();
  readonly printAction = output<DispatchNote>();
  readonly assignRouteAction = output<DispatchNote>();
  /** QUI-1023: abrir la corrección del domiciliario (remisión entregada/facturada). */
  readonly editCourierAction = output<DispatchNote>();
  /** Emite cuando el editor de dirección guarda — el parent debe refrescar la nota. */
  readonly addressSaved = output<void>();
  /** QUI-1127 fase 2: crear el envío de reposición sin cobro desde la devolución. */
  readonly createReplacementAction = output<DispatchNote>();
  /** QUI-1127 fase 2: abrir otra remisión de la cadena original → devolución → reposición. */
  readonly openDispatchNoteAction = output<number>();

  // ── Reposición sin cobro (QUI-1127 fase 2) ──────────
  readonly returnReplacement = computed(() => this.dispatch_note().return_replacement ?? null);
  /** El botón se ofrece en la original y en la devolución mientras no exista una reposición. */
  readonly showReplacementAction = computed(() => {
    const rr = this.returnReplacement();
    return !!rr && rr.role !== 'replacement' && !this.hasActiveReplacement();
  });
  /** Cadena visible en el detalle, en orden. */
  readonly replacementLinks = computed(() => {
    const rr = this.returnReplacement();
    if (!rr) return [];
    return [
      { label: 'Remisión original', note: rr.original },
      { label: 'Devolución', note: rr.return_note },
      { label: 'Reposición', note: rr.replacement },
    ];
  });
  /** Orden a la que quedó anexada la reposición (la original o una orden de venta nueva). */
  readonly replacementOrder = computed(() => this.returnReplacement()?.replacement_order ?? null);
  /** Ya existe una reposición activa: remisión suelta/anexada u orden de venta nueva. */
  readonly hasActiveReplacement = computed(() => {
    const rr = this.returnReplacement();
    return !!rr && (!!rr.replacement || !!rr.replacement_order);
  });
  /**
   * Motivo visible cuando la reposición sin cobro no es posible (p. ej. se
   * recaudó solo lo entregado: queda solo la orden de venta nueva, cobrada).
   */
  readonly replacementBlockedMessage = computed(() => {
    const rr = this.returnReplacement();
    if (!rr || rr.role === 'replacement' || this.hasActiveReplacement()) return null;
    return rr.message;
  });

  // ── Envío (QUI-718) ─────────────────────────────────
  readonly shippingCost = computed(() => Number(this.dispatch_note().shipping_cost) || 0);
  readonly shippingTax = computed(() => Number(this.dispatch_note().order?.shipping_tax_amount) || 0);
  readonly shippingTaxName = computed(() => this.dispatch_note().order?.shipping_tax_name || 'impuesto');

  // ── StickyHeader computed ───────────────────────────
  readonly headerTitle = computed(() => `Remisión ${this.dispatch_note().dispatch_number}`);
  readonly headerSubtitle = computed(
    () => `Creada el ${this.formatTimestampDate(this.dispatch_note().created_at)}`,
  );
  readonly headerBadgeText = computed(() => STATUS_LABELS[this.dispatch_note().status] || this.dispatch_note().status);
  readonly headerBadgeColor = computed<StickyHeaderBadgeColor>(() => BADGE_COLOR_MAP[this.dispatch_note().status] || 'gray');

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const status = this.dispatch_note().status;
    const canAssignRoute = !this.activeRoute() && ['draft', 'confirmed'].includes(status);
    return [
      { id: 'confirm', label: 'Confirmar', variant: 'primary', icon: 'check', visible: status === 'draft' },
      { id: 'assign-route', label: 'Asignar a ruta', variant: 'outline', icon: 'map-pin', visible: canAssignRoute },
      { id: 'deliver', label: 'Entregar', variant: 'primary', icon: 'truck', visible: status === 'confirmed' },
      { id: 'invoice', label: COLLECT_AND_CLOSE_LABEL, variant: 'primary', icon: 'hand-coins', visible: canCollectAndClose(this.dispatch_note()) },
      { id: 'close', label: CLOSE_LABEL, variant: 'primary', icon: 'circle-check', visible: canCloseWithoutCollection(this.dispatch_note()) },
      { id: 'print', label: 'Imprimir', variant: 'outline', icon: 'printer', visible: ['confirmed', 'delivered', 'invoiced'].includes(status) },
      { id: 'void', label: 'Anular', variant: 'outline-danger', icon: 'x-circle', visible: status === 'confirmed' },
      {
        id: 'replacement',
        label: 'Enviar reposición',
        variant: 'outline',
        icon: 'repeat',
        visible: this.showReplacementAction(),
        disabled: !this.returnReplacement()?.can_create,
        title: this.returnReplacement()?.can_create
          ? 'Elegir el destino de la reposición'
          : (this.returnReplacement()?.message ?? 'Enviar reposición'),
      },
    ];
  });

  // ── Stats computed ──────────────────────────────────
  readonly statsIconColors = computed(() => {
    const color = BADGE_COLOR_MAP[this.dispatch_note().status];
    const map: Record<string, { bg: string; text: string }> = {
      gray: { bg: 'bg-gray-100', text: 'text-gray-500' },
      blue: { bg: 'bg-blue-100', text: 'text-blue-500' },
      green: { bg: 'bg-emerald-100', text: 'text-emerald-500' },
      red: { bg: 'bg-red-100', text: 'text-red-500' },
    };
    return map[color] || map['gray'];
  });

  // ── Cliente / dirección de entrega ─────────────────
  /**
   * Normaliza `customer_address` (puede llegar como string o como objeto
   * Address) a líneas legibles. Evita el bug silencioso de renderizar
   * `[object Object]` cuando el backend envía la dirección estructurada.
   */
  readonly customerAddressLines = computed<string[]>(() => {
    const a = this.dispatch_note().customer_address as
      | string
      | {
          address_line1?: string;
          address_line2?: string;
          city?: string;
          state_province?: string;
          postal_code?: string;
          country_code?: string;
          phone_number?: string;
        }
      | null
      | undefined;
    if (!a) return [];
    if (typeof a === 'string') {
      const trimmed = a.trim();
      return trimmed ? [trimmed] : [];
    }
    const street = [a.address_line1, a.address_line2].filter(Boolean).join(', ');
    const locality = [a.city, a.state_province, a.postal_code].filter(Boolean).join(', ');
    const country = a.country_code || '';
    return [street, locality, country].filter((l) => !!l && l.trim().length > 0);
  });

  readonly hasCustomerAddress = computed<boolean>(() => this.customerAddressLines().length > 0);

  /**
   * Id de la remisión pasado al editor de dirección shared
   * (`app-dispatch-note-address-editor`) para que ejecute el PATCH.
   */
  readonly noteId = computed<number>(() => this.dispatch_note().id);

  /**
   * Snapshot crudo de `customer_address` (objeto con claves address_line1,
   * address_line2, city, state_province, country_code, postal_code,
   * phone_number, latitude, longitude) pasado al editor. El editor mapea
   * 1:1 a `AddressPayload`; aquí solo normalizamos string→null y el cast.
   */
  readonly customerAddress = computed<AddressPayload | null>(() => {
    const a = this.dispatch_note().customer_address as
      | AddressPayload
      | string
      | null
      | undefined;
    if (!a) return null;
    if (typeof a === 'string') {
      // Dirección legacy como string plano → solo poblamos address_line1.
      const trimmed = a.trim();
      return trimmed ? { ...EMPTY_ADDRESS, address_line1: trimmed } : null;
    }
    return a;
  });

  // ── Ruta activa (planilla) ─────────────────────────
  /**
   * Asignación activa de la remisión a una planilla de ruta: el primer stop
   * cuyo `route` está presente y cuyo estado NO es `released`. Devuelve `null`
   * cuando la remisión no está actualmente en una ruta (sin asignar o liberada
   * y nunca reasignada). Replica el patrón `activeRoute` de la lista de
   * remisiones para ofrecer navegación a la planilla.
   */
  readonly activeRoute = computed<{ id: number; route_number: string } | null>(() => {
    const stop = (this.dispatch_note().dispatch_route_stops ?? []).find(
      (s) => isActiveRouteStop(s) && !!s.route,
    );
    return stop?.route
      ? { id: stop.route.id, route_number: stop.route.route_number }
      : null;
  });

  readonly customerPhone = computed<string>(() => {
    const a = this.dispatch_note().customer_address as { phone_number?: string } | string | null | undefined;
    return a && typeof a === 'object' ? a.phone_number || '' : '';
  });

  /** Domiciliario (texto libre) capturado en la entrega; solo se muestra con contenido no vacío. */
  readonly courierName = computed<string>(() => (this.dispatch_note().courier_name ?? '').trim());

  readonly hasCourierName = computed<boolean>(() => this.courierName().length > 0);

  /**
   * QUI-1023: el domiciliario se puede corregir una vez la remisión salió
   * (entregada o facturada; es dato operativo, no fiscal). Antes se registra
   * en el modal de entrega; anulada no aplica.
   */
  readonly canEditCourier = computed<boolean>(
    () =>
      ['delivered', 'invoiced'].includes(this.dispatch_note().status) &&
      // 34B: only shipment remisiones carry a courier.
      isShippingDispatchNote(this.dispatch_note()),
  );

  readonly routeDriverHint = ROUTE_DRIVER_PREVAILS_HINT;

  onEditCourier(): void {
    this.editCourierAction.emit(this.dispatch_note());
  }

  // ── Items for ResponsiveDataView ────────────────────
  readonly computedItems = computed(() => {
    const items = this.dispatch_note().dispatch_note_items || [];
    return items.map((item, i) => ({ ...item, _index: i + 1 }));
  });

  readonly columns: TableColumn[] = [
    { key: '_index', label: '#', width: '50px', align: 'center' },
    {
      key: 'product.name',
      label: 'Producto',
      transform: (val: any, item: any) => item?.product?.name || item?.product?.product_name || `Producto #${item?.product_id}`,
    },
    { key: 'ordered_quantity', label: 'Pedida', align: 'center', width: '90px' },
    { key: 'dispatched_quantity', label: 'Despachada', align: 'center', width: '100px' },
    {
      key: 'unit_price',
      label: 'Precio Unit.',
      align: 'right',
      width: '120px',
      transform: (v: any) => v != null ? this.formatCurrency(v) : '-',
    },
    {
      key: 'total_price',
      label: 'Total',
      align: 'right',
      width: '120px',
      transform: (v: any) => v != null ? this.formatCurrency(v) : '-',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product.name',
    titleTransform: (item: any) => item.product?.name || item.product?.product_name || `Producto #${item.product_id}`,
    subtitleKey: 'product_variant.sku',
    subtitleTransform: (item: any) => {
      const parts: string[] = [];
      if (item.product_variant?.sku) parts.push(`SKU: ${item.product_variant.sku}`);
      if (item.lot_serial) parts.push(`Lote: ${item.lot_serial}`);
      return parts.join(' · ');
    },
    avatarFallbackIcon: 'package',
    avatarShape: 'square',
    detailKeys: [
      { key: 'ordered_quantity', label: 'Pedida' },
      { key: 'dispatched_quantity', label: 'Despachada' },
    ],
    footerKey: 'total_price',
    footerLabel: 'Total',
    footerTransform: (v: any) => v != null ? this.formatCurrency(v) : '-',
    footerStyle: 'prominent',
  };

  // ── Timeline computed ───────────────────────────────
  readonly timelineSteps = computed<TimelineStep[]>(() => {
    const dn = this.dispatch_note();
    const steps: TimelineStep[] = [];

    steps.push({
      key: 'created',
      label: 'Creada',
      status: 'completed',
      description: `por ${this.getUserName(dn.created_by_user)}`,
      date: this.formatDateTime(dn.created_at),
    });

    if (dn.confirmed_at) {
      steps.push({
        key: 'confirmed',
        label: 'Confirmada',
        status: 'completed',
        description: `por ${this.getUserName(dn.confirmed_by_user)}`,
        date: this.formatDateTime(dn.confirmed_at),
      });
    } else if (dn.status === 'draft') {
      steps.push({ key: 'confirmed', label: 'Confirmación', status: 'current' });
    }

    if (dn.delivered_at) {
      steps.push({
        key: 'delivered',
        label: 'Entregada',
        status: 'completed',
        description: `por ${this.getUserName(dn.delivered_by_user)}`,
        date: this.formatDateTime(dn.delivered_at),
      });
    } else if (['draft', 'confirmed'].includes(dn.status)) {
      steps.push({ key: 'delivered', label: 'Entrega', status: 'upcoming' });
    }

    if (dn.voided_at) {
      steps.push({
        key: 'voided',
        label: 'Anulada',
        status: 'terminal',
        variant: 'danger',
        description: `por ${this.getUserName(dn.voided_by_user)}`,
        date: this.formatDateTime(dn.voided_at),
      });
    }

    return steps;
  });

  // ── Action handler ──────────────────────────────────
  onHeaderAction(id: string): void {
    const dn = this.dispatch_note();
    switch (id) {
      case 'confirm': this.confirmAction.emit(dn); break;
      case 'assign-route': this.assignRouteAction.emit(dn); break;
      case 'deliver': this.deliverAction.emit(dn); break;
      case 'invoice':
      case 'close': this.invoiceAction.emit(dn); break;
      case 'print': this.printAction.emit(dn); break;
      case 'void': this.voidAction.emit(dn); break;
      case 'replacement':
        if (this.returnReplacement()?.can_create) this.createReplacementAction.emit(dn);
        break;
    }
  }

  /**
   * Tras guardar la dirección desde `app-dispatch-note-address-editor`,
   * emite `addressSaved` para que la página padre refresque la remisión
   * (el detalle no inyecta `DispatchNotesService` ni HttpClient directo).
   */
  onAddressSaved(): void {
    this.addressSaved.emit();
  }

  // ── Navigation ──────────────────────────────────────
  goToOrder(orderId: number): void {
    this.router.navigate(['/admin/orders', orderId]);
  }

  /** QUI-1127 fase 2: abrir una remisión de la cadena (la página recarga el detalle). */
  openDispatchNote(id: number): void {
    if (id !== this.dispatch_note().id) this.openDispatchNoteAction.emit(id);
  }

  replacementStatusLabel(status: string | null | undefined): string {
    return status ? STATUS_LABELS[status as DispatchNoteStatus] || status : '';
  }

  /** Navega al detalle de la planilla (ruta) asignada a la remisión. */
  goToRoute(routeId: number): void {
    this.router.navigate(['/admin/orders/rutas', routeId]);
  }

  // ── Utility methods ─────────────────────────────────
  formatCurrency(value: any): string {
    const num = typeof value === 'string' ? parseFloat(value) : (value || 0);
    return this.currencyService.format(num);
  }

  // ── Date formatters ────────────────────────────────
  // Use formatDate() for DATE-ONLY fields (emission_date, agreed_delivery_date,
  // actual_delivery_date). The backend stores these as UTC midnight, so we must
  // render with timeZone: 'UTC' to prevent the off-by-one bug in negative offsets
  // (e.g. Colombia UTC-5). See skills/vendix-date-timezone/SKILL.md.
  //
  // For TIMESTAMP fields (created_at, confirmed_at, etc.) use formatTimestampDate()
  // — those represent an instant, not a calendar day, and need local TZ.
  formatDate(date: string | undefined): string {
    if (!date) return '-';
    return new Date(date).toLocaleDateString('es-CO', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC', // ← FIX: prevents off-by-one for date-only fields in UTC-5
    });
  }

  formatTimestampDate(date: string | undefined): string {
    // Render TIMESTAMP fields (created_at, confirmed_at, etc.) in the user's
    // local TZ, date-only. These represent an INSTANT, not a calendar day, so
    // we deliberately do NOT use timeZone: 'UTC' here (that would render the
    // UTC date, which may not match the local calendar day for negative
    // offsets like Colombia UTC-5). See skills/vendix-date-timezone.
    if (!date) return '-';
    return new Date(date).toLocaleDateString('es-CO', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  formatDateTime(date: string | undefined): string {
    if (!date) return '-';
    return new Date(date).toLocaleString('es-CO', panelHour({
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }));
  }

  getUserName(user: any): string {
    if (!user) return '-';
    return `${user.first_name || ''} ${user.last_name || ''}`.trim() || '-';
  }
}

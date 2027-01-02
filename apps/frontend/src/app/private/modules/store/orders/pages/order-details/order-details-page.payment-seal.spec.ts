import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass, NgTemplateOutlet } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, NEVER, of } from 'rxjs';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { OrderPaymentSealComponent, OrderPaymentSealsReader } from '../../../payment-center/components/order-payment-seal/order-payment-seal.component';
import { TransferMarksStore } from '../../../payment-center/components/transfer-mark/transfer-mark.component';
import { OrderPaymentStatusBadgeComponent } from '../../components/order-payment-status-badge/order-payment-status-badge.component';
import { OrderSummaryStripComponent } from '../../components/order-summary-strip/order-summary-strip.component';
import type { OrderPaymentSeal, TransferMark } from '../../../payment-center/interfaces/payment-center.interface';
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/**
 * QUI-1520 — como cajero, al abrir una orden quiero ver de primero si el pago ya
 * quedó validado por Vendix o si puede ser una estafa. Pinta la plantilla REAL.
 */
describe('OrderDetailsPageComponent — sello de pago y orden de las secciones', () => {
  const order = (over: Record<string, unknown> = {}) => ({
    id: 50,
    order_number: 'POS-50',
    state: 'delivered',
    grand_total: 20000,
    total_paid: 20000,
    remaining_balance: 0,
    order_items: [],
    available_actions: [],
    payments: [{
      id: 5, amount: 20000, state: 'succeeded', created_at: '2026-12-29T15:40:00.000Z',
      store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
    }],
    ...over,
  });
  const seal = (over: Partial<OrderPaymentSeal> = {}): OrderPaymentSeal => ({
    order_id: 50, status: 'validated', payment_ref: 'p-5', score: 96, alert: null, validated_at: '2026-12-29T15:43:00.000Z', ...over,
  });

  async function render(
    order: Record<string, unknown>,
    seal: OrderPaymentSeal | null = null,
    { marks = [], canView = true }: { marks?: TransferMark[]; canView?: boolean } = {},
  ) {
    const dialog = jasmine.createSpyObj('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(false);
    TestBed.configureTestingModule({
      imports: [OrderDetailsPageComponent],
      providers: [
        { provide: OrderPaymentSealsReader, useValue: { read: () => of(new Map(seal ? [[seal.order_id, seal]] : [])) } },
        { provide: TransferMarksStore, useValue: { of: () => of(marks) } },
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: Actions, useValue: EMPTY },
        {
          provide: Store,
          useValue: { dispatch: () => undefined, select: () => NEVER, pipe: () => NEVER, selectSignal: () => signal(null) },
        },
        { provide: DialogService, useValue: dialog },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => false } },
        {
          provide: AuthFacade,
          useValue: {
            getCurrentUser: () => null,
            hasPermission: (permission: string) => canView || permission !== 'store:payments:view',
            isAdmin: () => true,
            isOwner: () => true,
            isRestaurant: () => false,
            storeIndustries: () => [],
            userPermissions: () => [],
            userRoles: () => ['owner'],
          },
        },
        {
          provide: StoreSettingsFacade,
          useValue: {
            dispatch: () => undefined,
            pos: () => null,
            receipts: () => null,
            settings: () => null,
            timezone: () => 'America/Bogota',
            tipPolicy: () => null,
          },
        },
        { provide: SaleTicketAutoPrintService, useValue: { checkPending: () => Promise.resolve() } },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => false, canPrintTickets: () => false } },
        {
          provide: OrderDetailSseService,
          useValue: { connect: () => undefined, disconnect: () => undefined, lastRelevantEvent: signal(null), kitchenChange: signal(0) },
        },
      ],
    });
    TestBed.overrideComponent(OrderDetailsPageComponent, {
      set: {
        imports: [
          BadgeComponent,
          CdkConnectedOverlay,
          CdkOverlayOrigin,
          CurrencyPipe,
          DatePipe,
          PanelClockPipe,
          PanelDatePipe,
          IconComponent,
          NgClass,
          NgTemplateOutlet,
          OrderPaymentSealComponent,
          OrderPaymentStatusBadgeComponent,
          OrderSummaryStripComponent,
          ProviderNamePipe,
          TooltipComponent,
        ],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
    const fixture = TestBed.createComponent(OrderDetailsPageComponent);
    const page = fixture.componentInstance;
    page.order.set(order as never);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const text = (selector: string) =>
      (el.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return { fixture, page, el, text };
  }
  const strip = '[data-testid="order-summary-strip"]';
  const status = '[data-testid="payment-status-seal"]';
  const link = (el: HTMLElement, inside: string) =>
    el.querySelector(`${inside} a[data-testid="order-payment-seal"]`)?.getAttribute('href');

  it('validado: sello verde en la barra y en Estado del Pago, y ambos abren el pago', async () => {
    const { page, el, text } = await render(order(), seal());
    expect(text(strip)).toContain('Pagado y validado por Vendix');
    expect(text(status)).toContain('Pagado y validado por Vendix');
    expect(text(status)).toContain('Validado automáticamente el');
    // La barra conserva el color del pago (QUI-1551): solo el sello va en verde.
    expect(el.querySelector(strip)!.className).toContain('bg-info/10');
    expect(page.paymentSealCardTint()).toContain('!bg-success/10');
    expect(link(el, strip)).toBe('/admin/payments/detail/p-5');
    expect(link(el, status)).toBe('/admin/payments/detail/p-5');
  });

  it('posible estafa: barra rojo fuerte con puntaje, sello y sección de pago en rojo y sin ofrecer AI Business', async () => {
    const fraudSeal = seal({ status: 'possible_fraud', score: 12, alert: 'altered', validated_at: null });
    const pendingMark: TransferMark = {
      payment_id: 5, ref: 'p-5', validation_state: 'pending', collected: true, bank_connected: true,
    };
    const { fixture, page, el, text } = await render(order(), fraudSeal, { marks: [pendingMark] });
    for (const place of [strip, status]) {
      expect(text(place)).toContain('Posible estafa · Validar pago');
      expect(text(place)).toContain('Puntaje 12/100');
      expect(text(place)).not.toContain('Pagado y validado');
    }
    expect(el.querySelector(strip)!.className).toContain('border-red-700');
    expect(el.querySelector('[data-testid="order-strip-fraud-bar"]')!.className).toContain('bg-red-600');
    expect(text(`${strip} [data-testid="order-payment-status"]`)).toBe('Posible estafa 12/100');
    expect(text(`${strip} [data-testid="order-strip-compact-status"]`)).toBe('Posible estafa 12/100');
    expect(el.querySelector(`${strip} [data-testid="order-payment-status"]`)!.getAttribute('href')).toBeNull();
    expect(el.querySelector(`${strip} [data-testid="order-payment-seal"]`)!.className).toContain('text-red-700');
    expect(el.querySelector(`${status} [data-testid="order-payment-seal"]`)!.className).toContain('bg-error/15');
    expect(page.paymentSealCardTint()).toContain('!bg-error/15');
    expect(page.paymentSealCardTint()).toContain('!border-error/40');
    expect(el.querySelector('[data-testid="payment-row"]')!.className).toContain('bg-error/15');
    expect(text('[data-testid="payment-row-status"]')).toBe('Posible estafa · 12/100');

    el.querySelector<HTMLButtonElement>('[data-testid="order-strip-compact"]')!.click();
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="order-strip-activate"]')).toBeNull();
    expect(el.querySelector('[data-testid="order-strip-fraud-cta"]')!.getAttribute('href')).toBe('/admin/payments/detail/p-5');
  });

  it('posible estafa con múltiples pagos: solo el pago sospechoso se pinta en rojo', async () => {
    const cashPayment = {
      id: 4, amount: 10000, state: 'succeeded', created_at: '2026-12-29T15:39:00.000Z',
      store_payment_method: { system_payment_method: { type: 'cash' } },
    };
    const transferPayment = {
      id: 5, amount: 10000, state: 'succeeded', created_at: '2026-12-29T15:40:00.000Z',
      store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
    };
    const fraudSeal = seal({ status: 'possible_fraud', payment_ref: 'order_payment:5', score: 45, alert: 'altered', validated_at: null });
    const { el } = await render(order({ payments: [cashPayment, transferPayment] }), fraudSeal);
    const rows = [...el.querySelectorAll<HTMLElement>('[data-testid="payment-row"]')];
    const chips = [...el.querySelectorAll<HTMLElement>('[data-testid="payment-row-status"]')].map((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(rows.length).toBe(2);
    expect(rows[0].className).toContain('bg-info/10');
    expect(chips[0]).toBe('Pagado');
    expect(rows[1].className).toContain('bg-error/15');
    expect(chips[1]).toBe('Posible estafa · 45/100');
  });

  it('sin sello se ve como siempre; el de otra orden no se muestra', async () => {
    const { page, el, text } = await render(order({ payments: [] }), seal({ order_id: 51 }));
    expect(el.querySelector('[data-testid="order-payment-seal"]')).toBeNull();
    expect(el.querySelector(strip)!.className).toContain('bg-surface');
    expect(page.paymentSealCardTint()).toBe('');
    expect(text('[data-testid="payment-status-pending"]')).toContain('Sin pagar');
  });

  describe('QUI-1551 — estado de pago en la barra, el chip y el recuadro del monto', () => {
    const badge = `${strip} [data-testid="order-payment-status"]`;
    const row = '[data-testid="payment-row"]';
    const chip = '[data-testid="payment-row-status"]';
    const pay = (state: string, type: string) => ({
      id: 5, amount: 20000, state, created_at: '2026-12-29T15:40:00.000Z',
      store_payment_method: { system_payment_method: { type } },
    });
    const mark: TransferMark = {
      payment_id: 5, ref: 'p-5', validation_state: 'pending', collected: true, bank_connected: false,
    };

    it('sin pago: color base y «Sin pagar»', async () => {
      const { el, text } = await render(order({ payments: [], pending_balance: 20000 }));
      expect(text(badge)).toBe('Sin pagar');
      expect(el.querySelector(strip)!.className).toContain('bg-surface');
    });

    it('avisado sin registrar: naranja y «Pago pendiente»', async () => {
      const { el, text } = await render(order({ payments: [pay('pending', 'wompi')], pending_balance: 20000 }));
      expect(text(badge)).toBe('Pago pendiente');
      expect(text(chip)).toBe('Pago pendiente');
      for (const place of [strip, row]) expect(el.querySelector(place)!.className).toContain('bg-warning/10');
    });

    it('efectivo o datáfono: azul y solo «Pagado»', async () => {
      const { el, text } = await render(order({ payments: [pay('succeeded', 'card')], pending_balance: 0 }));
      expect(text(badge)).toBe('Pagado');
      expect(text(chip)).toBe('Pagado');
      for (const place of [strip, row]) expect(el.querySelector(place)!.className).toContain('bg-info/10');
    });

    it('transferencia: «No validado», con la explicación y el clic al asistente', async () => {
      const { el, text } = await render(order({ pending_balance: 0 }), null, { marks: [mark] });
      expect(text(badge)).toBe('Pagado · No validado');
      expect(text(chip)).toBe('Pagado · No validado');
      expect(el.querySelector(badge)!.getAttribute('href')).toBe('/admin/payments/assistant');
      const tip = el.querySelector(badge)!.getAttribute('aria-label');
      expect(tip).toContain('El pago fue registrado pero no se ha validado con la cuenta bancaria');
      expect(tip).toContain('Activa la validación automática');
      expect(tip).toContain('AI Business');
    });

    it('sin acceso a Pagos no hay enlace ni se afirma que falte validar', async () => {
      const { el, text } = await render(order({ pending_balance: 0 }), null, { marks: [mark], canView: false });
      expect(text(badge)).toBe('Pagado');
      expect(el.querySelector(badge)!.getAttribute('href')).toBeNull();
    });

    it('caja sin acceso a Pagos: la transferencia que espera al banco nunca se lee solo «Pagado»', async () => {
      const awaiting = { ...pay('pending', 'bank_transfer'), gateway_response: { metadata: { awaiting_bank: true } } };
      const { text } = await render(order({ payments: [awaiting], pending_balance: 20000 }), null, { canView: false });
      expect(text(badge)).toBe('Pagado · No validado');
      expect(text(chip)).toBe('Pagado · No validado');
    });

    it('registrada pero no llegó al banco: naranja y «No llegó», sin ofrecer la validación', async () => {
      const { el, text } = await render(order({ pending_balance: 0 }), null, { marks: [{ ...mark, validation_state: 'rejected' }] });
      expect(text(badge)).toBe('Pagado · No llegó');
      expect(el.querySelector(badge)!.getAttribute('href')).toBeNull();
      for (const place of [strip, row]) expect(el.querySelector(place)!.className).toContain('bg-warning/10');
    });

    it('con el sello verde no se repite el estado', async () => {
      const { el } = await render(order({ pending_balance: 0 }), seal(), { marks: [{ ...mark, validation_state: 'validated' }] });
      expect(el.querySelector(badge)).toBeNull();
      expect(el.querySelector(row)!.className).toContain('bg-info/10');
    });

    it('cancelada: sin badge', async () => {
      const { el } = await render(order({ state: 'cancelled', payments: [] }));
      expect(el.querySelector(badge)).toBeNull();
    });
  });

  it('QUI-1551 — «Producción pendiente» sale una sola vez', async () => {
    const { el } = await render(order({ production_status: 'pending' }));
    const pills = [...el.querySelectorAll(`${strip} app-badge`)].filter((pill) => pill.textContent!.includes('Producción pendiente'));
    expect(pills.length).toBe(1);
    expect(el.querySelectorAll('[data-testid="order-strip-production"]').length).toBe(1);
  });

  it('QUI-1551 — en celular no se repiten la fecha, la tienda ni los botones de imprimir del encabezado', async () => {
    const { el } = await render(order());
    expect(el.querySelector('[data-testid="order-mobile-head"]')).toBeNull();
    expect(el.querySelector('app-sticky-header')).not.toBeNull();
    expect(el.querySelectorAll('.od-print-summary').length).toBe(2);
  });

  it('Acciones y Resumen de pago van primero; el progreso baja, contraído, antes del vendedor e historial', async () => {
    const { fixture, el, text } = await render(order({ state: 'finished' }));
    const actions = el.querySelector('.od-o-actions')!;
    expect(actions.previousElementSibling).toBeNull();
    expect(actions.nextElementSibling!.classList).toContain('od-o-payment');

    const card = el.querySelector('[data-testid="order-progress-card"]')!;
    expect(card.parentElement!.classList).toContain('shipping-history-grid');
    expect(text('[data-testid="order-progress-summary"]')).toMatch(/ · \d+ de \d+$/);
    expect(card.querySelector('app-timeline')).toBeNull();

    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="order-progress-toggle"]')!;
    toggle.click();
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(card.querySelector('app-timeline')).not.toBeNull();
  });

  it('Acciones ya no ofrece «Devolver solo dinero»', async () => {
    const { text } = await render(order({ state: 'finished' }));
    expect(text('.od-o-actions')).not.toContain('Devolver solo dinero');
  });
});

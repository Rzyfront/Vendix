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
import type { OrderPaymentSeal } from '../../../payment-center/interfaces/payment-center.interface';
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

  async function render(order: Record<string, unknown>, seal: OrderPaymentSeal | null = null) {
    const dialog = jasmine.createSpyObj('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(false);
    TestBed.configureTestingModule({
      imports: [OrderDetailsPageComponent],
      providers: [
        { provide: OrderPaymentSealsReader, useValue: { read: () => of(new Map(seal ? [[seal.order_id, seal]] : [])) } },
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
            hasPermission: () => true,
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

  it('validado: franja y Estado del Pago en verde, y ambos abren el pago', async () => {
    const { page, el, text } = await render(order(), seal());
    expect(text(strip)).toContain('Pagado y validado por Vendix');
    expect(text(status)).toContain('Pagado y validado por Vendix');
    expect(text(status)).toContain('Validado automáticamente el');
    expect(el.querySelector(strip)!.className).toContain('bg-success/10');
    expect(page.paymentSealCardTint()).toContain('!bg-success/10');
    expect(link(el, strip)).toBe('/admin/payments/detail/p-5');
    expect(link(el, status)).toBe('/admin/payments/detail/p-5');
  });

  it('posible estafa: ámbar con puntaje, nunca verde', async () => {
    const { page, el, text } = await render(order(), seal({ status: 'possible_fraud', score: 12, alert: 'altered', validated_at: null }));
    for (const place of [strip, status]) {
      expect(text(place)).toContain('Posible estafa · Validar pago');
      expect(text(place)).toContain('Puntaje 12/100');
      expect(text(place)).not.toContain('Pagado y validado');
    }
    expect(el.querySelector(strip)!.className).toContain('bg-warning/10');
    expect(page.paymentSealCardTint()).toContain('!bg-warning/10');
  });

  it('sin sello se ve como siempre; el de otra orden no se muestra', async () => {
    const { page, el, text } = await render(order({ payments: [] }), seal({ order_id: 51 }));
    expect(el.querySelector('[data-testid="order-payment-seal"]')).toBeNull();
    expect(el.querySelector(strip)!.className).toContain('bg-surface');
    expect(page.paymentSealCardTint()).toBe('');
    expect(text('[data-testid="payment-status-pending"]')).toContain('Pendiente');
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

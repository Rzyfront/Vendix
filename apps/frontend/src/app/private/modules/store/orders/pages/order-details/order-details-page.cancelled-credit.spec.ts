import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass, NgTemplateOutlet } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { RowActionsMenuComponent } from '../../../../../../shared/components/row-actions-menu/row-actions-menu.component';
import { provideRouter } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, NEVER } from 'rxjs';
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
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
import { OrderDetailsPageComponent, displayInstallments } from './order-details-page.component';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/**
 * V6 — como cajero, al abrir una venta a crédito cancelada quiero ver que ya no
 * deben nada, para no cobrarle otra vez al cliente. La orden conserva su
 * `remaining_balance` (lo usa «Reactivar»), así que estas pruebas lo traen lleno.
 * Pinta la plantilla REAL del detalle.
 */
describe('OrderDetailsPageComponent — venta a crédito cancelada', () => {
  const installment = (n: number, state: string, over: Record<string, unknown> = {}) => ({
    id: n,
    installment_number: n,
    due_date: `2027-0${n}-24`,
    amount: 3967,
    capital_amount: 3967,
    interest_amount: 0,
    amount_paid: 0,
    remaining_balance: 3967,
    state,
    ...over,
  });
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    product_id: id,
    product_name: `Producto ${id}`,
    quantity: 1,
    unit_price: 11900,
    total_price: 11900,
    products: { product_type: 'physical' },
    available_actions: [],
    ...over,
  });
  const credit = (over: Record<string, unknown> = {}) => ({
    id: 682,
    order_number: 'POS-2026-0682',
    state: 'pending_payment',
    payment_form: '2',
    credit_type: 'installments',
    grand_total: 11900,
    total_paid: 0,
    remaining_balance: 11900,
    order_items: [line(1)],
    order_installments: [1, 2, 3].map((n) => installment(n, 'pending')),
    payments: [],
    available_actions: [],
    ...over,
  });
  const cancelled = (over: Record<string, unknown> = {}) =>
    credit({
      state: 'cancelled',
      grand_total: 0,
      order_items: [line(1, { cancelled_at: '2026-12-25T16:11:00Z' })],
      order_installments: [1, 2, 3].map((n) => installment(n, 'cancelled', { remaining_balance: 0 })),
      ...over,
    });

  async function render(order: Record<string, unknown>, refunds: unknown[] = []) {
    const dialog = jasmine.createSpyObj('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(false);
    TestBed.configureTestingModule({
      imports: [OrderDetailsPageComponent],
      providers: [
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
            hasPermission: () => false,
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
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => false, isHybridKitchen: () => false, canPrintTickets: () => false } },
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
          RowActionsMenuComponent,
          DatePipe,
          PanelClockPipe,
          PanelDatePipe,
          IconComponent,
          NgClass,
          NgTemplateOutlet,
          ProviderNamePipe,
          TooltipComponent,
        ],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
    const fixture = TestBed.createComponent(OrderDetailsPageComponent);
    const page = fixture.componentInstance;
    page.order.set(order as never);
    page.orderRefunds.set(refunds as never);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const text = (selector: string) =>
      (el.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return { page, el, summary: text('.od-o-payment'), text };
  }
  const planText = (el: HTMLElement) =>
    (el.querySelector('app-card[title="Plan de Cuotas"]')?.textContent ?? '').replace(/\s+/g, ' ');

  it('no dice «Pendiente», «Total a pagar» ni «Estado del Pago»', async () => {
    const { page, el, summary } = await render(cancelled());

    expect(summary).toContain('Sin saldo por cobrar');
    expect(summary).toContain('Saldo a cobrar');
    expect(summary).not.toContain('Pendiente');
    expect(summary).not.toContain('Total a pagar');
    expect(summary).not.toContain('Estado del Pago');
    expect(summary).not.toContain('Progreso');
    expect(el.querySelector('[data-testid="cancelled-credit-paid"]')).toBeNull();
    expect(page.remainingBalance()).toBe(0);
  });

  it('las cuotas dicen «Cancelada», en español y sin botones de cobro', async () => {
    const { el } = await render(cancelled());

    expect(planText(el)).toContain('Cancelada');
    expect(planText(el).toLowerCase()).not.toContain('cancelled');
    expect(el.querySelector('[aria-label^="Acciones de cuota"]')).toBeNull();
  });

  it('cancelada vieja con cuotas guardadas como vencidas: tampoco cobra ni marca mora', async () => {
    const { page, el, summary } = await render(
      cancelled({
        order_installments: [installment(1, 'paid'), installment(2, 'overdue'), installment(3, 'pending')],
      }),
    );

    expect(page.creditInstallments().map((row) => row.state)).toEqual(['paid', 'cancelled', 'cancelled']);
    expect(page.overdueCount()).toBe(0);
    expect(summary).not.toContain('En mora');
    expect(planText(el)).not.toContain('Vencida');
    expect(el.querySelector('[aria-label^="Acciones de cuota"]')).toBeNull();
  });

  it('cancelada con un abono previo: conserva lo pagado, sin deuda', async () => {
    const { summary, text } = await render(cancelled({ total_paid: 4000, remaining_balance: 7900 }));

    expect(text('[data-testid="cancelled-credit-paid"]')).toMatch(/Pagado.*4[.,]000/);
    expect(summary).not.toContain('Pendiente');
    expect(summary).not.toMatch(/7[.,]900/);
  });

  it('cancelar un producto de varios no cancela la deuda: todo sigue igual', async () => {
    const { page, el, summary } = await render(
      credit({ order_items: [line(1, { cancelled_at: '2026-12-25T16:11:00Z' }), line(2)] }),
    );

    expect(summary).toContain('Pendiente');
    expect(summary).toContain('Estado del Pago');
    expect(page.remainingBalance()).toBe(11900);
    expect(planText(el)).not.toContain('Cancelada');
    expect(el.querySelector('[aria-label="Acciones de cuota 1"]')).not.toBeNull();
  });

  it('crédito vigente con mora: sigue mostrando total, pendiente y mora', async () => {
    const { page, summary } = await render(
      credit({ order_installments: [installment(1, 'overdue'), installment(2, 'pending')] }),
    );

    expect(summary).toContain('Total a pagar');
    expect(summary).toContain('En mora (1)');
    expect(page.remainingBalance()).toBe(11900);
  });

  describe('«Total a pagar» de un crédito con devoluciones', () => {
    const sale = (over: Record<string, unknown> = {}) =>
      credit({
        grand_total: 100000, total_with_interest: 100000, total_paid: 40000, remaining_balance: 60000,
        order_installments: [installment(1, 'pending', { remaining_balance: 30000 }), installment(2, 'pending', { remaining_balance: 30000 })],
        ...over,
      });
    const back = (over: Record<string, unknown>) => ({
      id: 1, state: 'completed', amount: 20000, order_effect: 'discount', order_discount_amount: 20000, refund_items: [], ...over,
    });

    it('como descuento: total 80.000, pagado 20.000, pendiente 60.000 y 25 %', async () => {
      const { page, summary } = await render(sale({ grand_total: 80000, total_paid: 20000 }), [back({})]);
      expect([page.creditTotal(), page.totalPaid(), page.remainingBalance()]).toEqual([80000, 20000, 60000]);
      expect(page.paymentProgress()).toBe(25);
      expect(summary).toMatch(/Total a pagar\D*80[.,]000/);
    });

    it('sin interés guardado aparte, el descuento no se resta dos veces', async () => {
      const { page } = await render(
        sale({ grand_total: 80000, total_with_interest: null, total_paid: 20000 }), [back({})],
      );
      expect(page.creditTotal()).toBe(80000);
    });

    it('un descuento de antes de pasar la venta a crédito no se resta otra vez', async () => {
      const { page } = await render(sale({ grand_total: 80000, total_with_interest: 80000, total_paid: 20000 }), [back({})]);
      expect(page.creditTotal()).toBe(80000);
    });

    it('con intereses, un descuento de antes del crédito no le quita los intereses al total', async () => {
      const born = { created_at: '2026-12-20T10:00:00.000Z', interest_amount: 4000, remaining_balance: 44000 };
      const { page } = await render(
        sale({
          grand_total: 80000, total_with_interest: 88000, total_paid: 0, remaining_balance: 88000,
          order_installments: [installment(1, 'pending', born), installment(2, 'pending', born)],
        }),
        [back({ order_effect_at: '2026-12-20T09:00:00.000Z' })],
      );
      expect([page.creditTotal(), page.remainingBalance(), page.effectiveInterestPercent()]).toEqual([88000, 88000, 10]);
    });

    it('un descuento posterior no sube el porcentaje de interés', async () => {
      const plan = { created_at: '2026-12-20T10:00:00.000Z', interest_amount: 5000 };
      const { page } = await render(
        sale({
          grand_total: 80000, total_with_interest: 110000,
          order_installments: [installment(1, 'pending', plan), installment(2, 'pending', plan)],
        }),
        [back({ order_effect_at: '2026-12-21T09:00:00.000Z' })],
      );
      expect([page.creditTotal(), page.totalInterestAmount(), page.effectiveInterestPercent()]).toEqual([90000, 10000, 10]);
    });

    it('si la lista de devoluciones no carga, usa las que trae la orden', async () => {
      const { page } = await render(sale({ grand_total: 80000, total_paid: 20000, refunds: [back({})] }), []);
      expect(page.creditTotal()).toBe(80000);
    });

    it('sin descuento se ve igual: con intereses, sin devoluciones, debiendo o sin completar', async () => {
      const { page } = await render(sale({ total_with_interest: 110000 }), []);
      expect(page.creditTotal()).toBe(110000);
      expect(page.paymentProgress()).toBe(36);
      page.orderRefunds.set([
        back({ order_effect: 'owed', order_discount_amount: 0 }), back({ id: 2, state: 'failed' }),
      ] as never);
      expect(page.creditTotal()).toBe(110000);
    });
  });

  it('QUI-1397: dinero devuelto que sigue debiendo — el neto es la venta completa', async () => {
    const paid = credit({ state: 'finished', payment_form: '1', order_installments: [], remaining_balance: 2000 });
    const owed = { id: 1, state: 'completed', amount: 2000, order_effect: 'owed', order_discount_amount: 0, refund_items: [] };
    const { page, summary, text } = await render(paid, [owed]);

    expect(page.netTotal()).toBe(11900);
    expect(text('[data-testid="refunded-owed"]')).toMatch(/quedó debiendo.*2[.,]000/);
    expect(summary).not.toContain('Reembolsado');
  });

  describe('QUI-1398: intereses devueltos', () => {
    const back = { id: 1, state: 'completed', amount: 2000, interest_refund: '400.00', refund_items: [] };
    const interest = '[data-testid="interest-refunded"]';

    for (const [name, order] of [
      ['reembolsada', credit({ state: 'refunded' })],
      ['cancelada', cancelled()],
    ] as const) {
      it(`${name}: salen aparte de «Reembolsado» y solo los completados`, async () => {
        const { page, text } = await render(order, [back, { ...back, id: 2, state: 'processing' }]);
        expect(page.totalRefunded()).toBe(2000);
        expect(page.interestRefunded()).toBe(400);
        expect(text(interest)).toMatch(/Intereses devueltos.*400/);
      });
    }

    it('sin intereses devueltos no agrega la línea', async () => {
      const { el } = await render(credit({ state: 'refunded' }), [{ ...back, interest_refund: 0 }]);
      expect(el.querySelector(interest)).toBeNull();
    });
  });

  it('QUI-1397: si ya volvió a pagar lo devuelto, la orden no dice que debe', async () => {
    const paid = credit({ state: 'finished', payment_form: '1', order_installments: [], remaining_balance: 0 });
    const owed = { id: 1, state: 'completed', amount: 2000, order_effect: 'owed', order_discount_amount: 0, refund_items: [] };
    const { page, text } = await render(paid, [owed]);

    expect(page.netTotal()).toBe(11900);
    expect(text('[data-testid="refunded-owed"]')).toMatch(/ya está al día.*2[.,]000/);
    expect(text('[data-testid="refunded-owed"]')).not.toContain('debiendo');
  });

  it('displayInstallments no cambia las cuotas guardadas ni las de otros estados', () => {
    const rows = [installment(1, 'overdue'), installment(2, 'forgiven')] as never;
    expect(displayInstallments({ state: 'delivered', order_installments: rows })).toBe(rows);
    expect(
      displayInstallments({ state: 'cancelled', order_installments: rows }).map((row) => row.state),
    ).toEqual(['cancelled', 'forgiven']);
    expect((rows as { state: string }[])[0].state).toBe('overdue');
    expect(displayInstallments(null)).toEqual([]);
  });

  it('solo «Hacer venta nueva para este cliente» parte su texto en dos líneas', () => {
    const classes = (id: string) => OrderDetailsPageComponent.prototype.actionButtonClasses({ id });
    expect(classes('replace-credit-sale')).toContain('[&_.btn-text]:!whitespace-normal');
    expect(classes('cancel')).toBe('');
  });
});

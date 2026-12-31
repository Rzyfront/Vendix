import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass, NgTemplateOutlet } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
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
import { OrderDetailsPageComponent, orderEventActorLabel } from './order-details-page.component';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/**
 * Píldora roja «Cancelar» en los avisos del ítem. Pinta la plantilla REAL del
 * detalle; solo se sustituyen los servicios y los componentes hijos ajenos.
 */
describe('OrderDetailsPageComponent — píldora «Cancelar» del ítem', () => {
  const PILL = '[data-testid="order-item-cancel-shortcut"]';
  const can = (...codes: string[]) => codes.map((code) => ({ code, enabled: true }));

  const line = (over: Record<string, unknown> = {}) => ({
    id: 1,
    product_id: 10,
    product_name: 'Coca-Cola 400ml',
    quantity: 1,
    unit_price: 5000,
    total_price: 5000,
    products: { product_type: 'physical' },
    fulfillment_destination: 'stock',
    available_actions: can('deliver', 'cancel'),
    ...over,
  });

  async function render(items: unknown[], order: Record<string, unknown> = {}) {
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
    page.order.set({
      id: 1596,
      order_number: 'ORD-1596',
      state: 'processing',
      grand_total: 5000,
      order_items: items,
      payments: [],
      available_actions: [],
      ...order,
    } as never);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    // La fila existe siempre: un «no aparece» nunca pasa por página vacía.
    expect(el.querySelectorAll('[data-testid="order-item-row"]').length).toBe(items.length);
    /** Texto del tooltip que envuelve la píldora «Reembolso» (su caja vive en `body`). */
    const refundTip = () =>
      fixture.debugElement
        .queryAll(By.directive(TooltipComponent))
        .find((tip) => tip.nativeElement.querySelector('[data-testid="order-item-paid-notice"]'))!
        .componentInstance.content() as string;
    return { fixture, page, dialog, el, refundTip, pill: () => el.querySelector<HTMLButtonElement>(PILL) };
  }

  it('ítem cancelable: es un botón con el nombre del producto y llama a cancelItem con ese ítem', async () => {
    const item = line();
    const t = await render([item]);
    const pill = t.pill()!;
    expect(pill.tagName).toBe('BUTTON');
    expect(pill.textContent!.trim()).toBe('Cancelar');
    expect(pill.getAttribute('aria-label')).toBe('Cancelar Coca-Cola 400ml');
    expect(pill.closest('[data-testid="order-item-notices"]')).not.toBeNull();
    const cancel = spyOn(t.page, 'cancelItem');
    pill.click();
    expect(cancel).toHaveBeenCalledOnceWith(item as never);
  });

  it('abre la misma confirmación que el menú «…», que conserva su opción', async () => {
    const item = line();
    const t = await render([item]);
    t.pill()!.click();
    expect(t.dialog.confirm).toHaveBeenCalledTimes(1);
    expect(t.dialog.confirm.calls.mostRecent().args[0].title).toBe('Cancelar plato');
    expect(t.page.itemMenu(item as never).some((a) => a.code === 'cancel')).toBeTrue();
  });

  it('no aparece cuando el servidor no permite cancelar', async () => {
    const t = await render([line({ available_actions: can('deliver') })]);
    expect(t.pill()).toBeNull();
  });

  it('orden cobrada y terminada: no aparece y «Reembolso» sigue igual', async () => {
    const t = await render(
      [line({ delivered_at: '2026-12-01T10:00:00Z', available_actions: [] })],
      { state: 'finished', payments: [{ state: 'succeeded', amount: 5000 }] },
    );
    expect(t.pill()).toBeNull();
    const notice = t.el.querySelector('[data-testid="order-item-paid-notice"]')!;
    expect(notice.textContent!.trim()).toBe('Reembolso');
    expect(t.refundTip()).toContain('este plato no se cancela, se reembolsa');
  });

  describe('QUI-1357 — precio modificado', () => {
    const BLOCK = '[data-testid="order-item-price-override"]';
    const override = (over: Record<string, unknown> = {}) => ({
      reason: 'Cliente frecuente', previous_price: null, changed_by: null, ...over,
    });

    for (const state of ['created', 'finished', 'cancelled', 'refunded']) {
      it(`orden ${state}: etiqueta y motivo a la vista, cada ítem el suyo`, async () => {
        const t = await render(
          [
            line({ price_override: override() }),
            line({ id: 2, price_override: override({ reason: 'Cortesía', changed_by: 'Ana Pérez' }) }),
            line({ id: 3 }),
          ],
          { state },
        );
        const rows = Array.from(t.el.querySelectorAll('[data-testid="order-item-row"]'));
        expect(rows[0].querySelector(BLOCK)!.textContent).toContain('Precio modificado');
        expect(rows[0].querySelector(BLOCK)!.textContent).toContain('Cliente frecuente');
        // Sin precio anterior ni persona guardados no se inventa nada.
        expect(rows[0].querySelector('[data-testid="order-item-price-override-meta"]')).toBeNull();
        expect(rows[1].querySelector(BLOCK)!.textContent).toContain('Cortesía');
        expect(rows[1].querySelector(BLOCK)!.textContent).toContain('Lo cambió: Ana Pérez');
        expect(rows[1].querySelector(BLOCK)!.textContent).not.toContain('Precio anterior');
        expect(rows[2].querySelector(BLOCK)).toBeNull();
      });
    }

    it('historial sin persona guardada: lo dice, no lo atribuye al sistema ni a quien cobra', () => {
      const evt = { event_type: 'item_price_overridden', actor: null, actor_source: 'http' } as const;
      expect(orderEventActorLabel(evt)).toBe('persona sin registrar');
      expect(orderEventActorLabel({ ...evt, event_type: 'order_updated' })).toBe('Sistema');
    });

    it('500 caracteres sin espacios en 390 px: completo y sin desbordar', async () => {
      const reason = 'x'.repeat(500);
      const t = await render([line({ price_override: override({ reason, previous_price: 30000 }) })]);
      t.el.style.cssText = 'display:block;width:390px';
      document.body.appendChild(t.el);
      const text = t.el.querySelector<HTMLElement>('[data-testid="order-item-price-override-reason"]')!;
      expect(text.textContent).toContain(reason);
      expect(text.clientWidth).toBeGreaterThan(0);
      expect(text.clientWidth).toBeLessThanOrEqual(390);
      expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
      expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight + 1);
      expect(t.el.querySelector('[data-testid="order-item-price-override-meta"]')!.textContent).toContain('Precio anterior');
    });
  });

  it('cuenta dividida bloqueada: no aparece', async () => {
    const t = await render([line()], { active_financial_split_id: 7 });
    expect(t.pill()).toBeNull();
  });

  it('ítem ya cancelado: no aparece', async () => {
    const t = await render([
      line({ cancelled_at: '2026-12-01T10:00:00Z', cancellation_reason: 'Se fue', available_actions: can('cancel') }),
    ]);
    expect(t.pill()).toBeNull();
  });

  it('cancelar y reembolsar a la vez: conviven y el aviso no dice que no se puede cancelar', async () => {
    const t = await render([line()], {
      payments: [{ state: 'succeeded', amount: 1000 }],
      available_actions: can('refund'),
    });
    expect(t.pill()).not.toBeNull();
    expect(t.refundTip()).toContain('también puedes devolver el dinero');
    expect(t.refundTip()).not.toContain('no se cancela');
  });

  for (const flight of ['cancellingItemId', 'reversingItemId'] as const) {
    it(`otra acción en curso (${flight} de otro ítem): en pausa, el clic no hace nada`, async () => {
      const t = await render([line()]);
      t.page[flight].set(99);
      await t.fixture.whenStable();
      const cancel = spyOn(t.page, 'cancelItem');
      expect(t.pill()!.getAttribute('aria-disabled')).toBe('true');
      t.pill()!.click();
      expect(cancel).not.toHaveBeenCalled();
    });
  }

  it('el propio ítem se está entregando: en pausa', async () => {
    const t = await render([line()]);
    t.page.deliveringItemId.set(1);
    await t.fixture.whenStable();
    const cancel = spyOn(t.page, 'cancelItem');
    t.pill()!.click();
    expect(cancel).not.toHaveBeenCalled();
  });

  /**
   * Las píldoras comparten la línea del ícono de entrega: la fila mide lo mismo
   * con ellas que sin ellas. Se mide en el navegador, con los anchos que tiene
   * la tarjeta en escritorio (tabla) y en celular (compacta).
   */
  describe('posición en la fila', () => {
    const DELIVER = '[data-testid="order-item-deliver-toggle"]';
    const NOTICES = '[data-testid="order-item-notices"]';
    const CARD_WIDTHS = { escritorio: 846, celular: 350, 'celular de 320px': 310 };

    const deliverOnly = { available_actions: can('deliver') };
    const abono = { payments: [{ state: 'succeeded', amount: 1000 }] };
    const variants: Record<string, Record<string, unknown>> = {
      'ítem simple': {},
      'con nota, promoción y tarifa': {
        notes: 'Sin hielo',
        promotion_label: '2x1',
        applied_price_tier_name_snapshot: 'Mayorista',
      },
    };

    function rowAt(el: HTMLElement, width: number): HTMLElement {
      const table = el.querySelector<HTMLElement>('.oi-table')!;
      table.style.width = `${width}px`;
      table.style.minWidth = `${width}px`; // gana al max-width de hojas globales del paquete de pruebas
      return el.querySelector<HTMLElement>('[data-testid="order-item-row"]')!;
    }
    const height = (el: HTMLElement) => el.getBoundingClientRect().height;
    const middle = (el: Element) => {
      const box = el.getBoundingClientRect();
      return box.top + box.height / 2;
    };

    async function rowHeight(item: Record<string, unknown>, order: Record<string, unknown>, width: number) {
      const t = await render([line(item)], order);
      const result = { height: height(rowAt(t.el, width)), notices: t.el.querySelectorAll(`${NOTICES} app-badge`).length };
      TestBed.resetTestingModule();
      return result;
    }

    for (const [device, width] of Object.entries(CARD_WIDTHS)) {
      for (const [name, over] of Object.entries(variants)) {
        it(`${device}, ${name}: el alto no cambia al aparecer «Cancelar», «Reembolso» ni las dos`, async () => {
          const none = await rowHeight({ ...over, ...deliverOnly }, {}, width);
          const cancel = await rowHeight(over, {}, width);
          const refund = await rowHeight(
            { ...over, ...deliverOnly },
            { ...abono, available_actions: can('refund') },
            width,
          );
          const both = await rowHeight(over, { ...abono, available_actions: can('refund') }, width);
          expect([none, cancel, refund, both].map((r) => r.notices)).toEqual([0, 1, 1, 2]);
          expect(cancel.height).toBeCloseTo(none.height, 1);
          expect(refund.height).toBeCloseTo(none.height, 1);
          expect(both.height).toBeCloseTo(none.height, 1);
        });
      }

      it(`${device}: a la derecha del ícono de entrega, centradas con él y sin tocarlo`, async () => {
        const t = await render([line()], { ...abono, available_actions: can('refund') });
        rowAt(t.el, width);
        const deliver = t.el.querySelector(DELIVER)!;
        const refund = t.el.querySelector('[data-testid="order-item-paid-notice"]')!;
        expect(deliver.closest('.oi-desk-lead')!.contains(t.pill())).toBeTrue();
        for (const pill of [refund, t.pill()!]) {
          expect(middle(pill)).toBeCloseTo(middle(deliver), 0);
          expect(pill.getBoundingClientRect().left).toBeGreaterThanOrEqual(deliver.getBoundingClientRect().right + 8);
        }
      });
    }

    it('pantalla de 1280px con el menú lateral abierto: cada píldora sola sigue junto al ícono', async () => {
      const width = 686;
      const none = await rowHeight(deliverOnly, {}, width);
      const cancel = await rowHeight({}, {}, width);
      const refund = await rowHeight(deliverOnly, { ...abono, available_actions: can('refund') }, width);
      expect(cancel.height).toBeCloseTo(none.height, 1);
      expect(refund.height).toBeCloseTo(none.height, 1);
    });

    for (const width of [320, 350, 390, 686, 846]) {
      it(`${width}px, venta de mostrador cobrada (sin ícono de entrega): «Reembolso» va con los estados y la fila no crece`, async () => {
        const sold = { available_actions: [] };
        const none = await rowHeight(sold, { state: 'finished' }, width);
        const t = await render([line(sold)], {
          state: 'finished',
          payments: [{ state: 'succeeded', amount: 5000 }],
        });
        const row = rowAt(t.el, width);
        const refund = t.el.querySelector('[data-testid="order-item-paid-notice"]')!;
        expect(none.notices).toBe(0);
        expect(t.el.querySelector(DELIVER)).toBeNull();
        expect(refund.closest('.oi-state')).not.toBeNull();
        expect(height(row)).toBeCloseTo(none.height, 1);
      });

      it(`${width}px, ítem cancelado: «Motivo» se ve una sola vez y la fila no crece`, async () => {
        const gone = { cancelled_at: '2026-12-01T10:00:00Z', available_actions: [] };
        const none = await rowHeight(gone, {}, width);
        const t = await render([line({ ...gone, cancellation_reason: 'Se fue' })]);
        const row = rowAt(t.el, width);
        const visible = Array.from(t.el.querySelectorAll('[data-testid="order-item-cancel-reason"]')).filter(
          (el) => el.getClientRects().length > 0,
        );
        expect(t.el.querySelector(DELIVER)).toBeNull();
        expect(visible.length).toBe(1);
        expect(visible[0].closest(width < 640 ? '.oi-sku-line' : '.oi-state')).not.toBeNull();
        expect(height(row)).toBeCloseTo(none.height, 1);
      });
    }
  });
});

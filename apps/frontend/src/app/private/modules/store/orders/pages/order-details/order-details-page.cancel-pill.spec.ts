import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass } from '@angular/common';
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
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
import { OrderDetailsPageComponent } from './order-details-page.component';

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
            receipts: () => null,
            settings: () => null,
            timezone: () => 'America/Bogota',
            tipPolicy: () => null,
          },
        },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => false } },
        {
          provide: OrderDetailSseService,
          useValue: { connect: () => undefined, disconnect: () => undefined, lastRelevantEvent: signal(null) },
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
          IconComponent,
          NgClass,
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
});

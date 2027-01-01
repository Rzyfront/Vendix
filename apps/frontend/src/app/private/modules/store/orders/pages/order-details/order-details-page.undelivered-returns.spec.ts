import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DatePipe, NgClass, NgTemplateOutlet } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ApplicationRef, NO_ERRORS_SCHEMA, signal } from '@angular/core';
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
import { OrderDetailsPageComponent } from './order-details-page.component';

/**
 * QUI-1383 — lo que falta decidir de una entrega parcial se ve en la orden. Pinta
 * la plantilla REAL del detalle: la tarjeta sola tiene sus propias pruebas.
 */
describe('OrderDetailsPageComponent — entregas parciales facturadas', () => {
  async function render(allowed = true) {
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
        { provide: DialogService, useValue: {} },
        { provide: MenuFilterService, useValue: { industryAllowsModule: (key: string) => allowed && key === 'orders_dispatch_routes' } },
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
      state: 'delivered',
      grand_total: 595,
      order_items: [],
      payments: [],
      available_actions: [],
    } as never);
    await fixture.whenStable();
    return { page, card: () => fixture.debugElement.query(By.css('app-undelivered-returns')) };
  }

  it('la tarjeta está aunque las remisiones no traigan su ruta o no se puedan leer', async () => {
    const { page, card } = await render();
    // Así responde `GET store/dispatch-notes/by-order/:id`: sin paradas de ruta.
    page.dispatchNotes.set([{ id: 40, status: 'delivered', dispatch_note_items: [] }] as never);
    await TestBed.inject(ApplicationRef).whenStable();
    expect(card()).not.toBeNull();
    expect(card().properties['orderId']).toBe(1596);
    page.dispatchNotes.set([]);
    await TestBed.inject(ApplicationRef).whenStable();
    expect(card()).not.toBeNull();
  });

  it('no se pide en una industria sin rutas de despacho', async () => {
    const { card } = await render(false);
    expect(card()).toBeNull();
  });
});

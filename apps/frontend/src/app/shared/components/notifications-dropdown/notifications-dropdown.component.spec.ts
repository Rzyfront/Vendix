import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { type AppNotification, NotificationsFacade } from '../../../core/store/notifications';
import { ICON_REGISTRY } from '../icon/icons.registry';
import { NotificationsDropdownComponent } from './notifications-dropdown.component';

const notification = (type: string, data?: Record<string, unknown>): AppNotification => ({
  id: 1,
  type,
  title: 'Título',
  body: 'Texto',
  data,
  is_read: false,
  created_at: new Date().toISOString(),
});

/**
 * Como persona que inició una importación, quiero que la campana me lleve a
 * ella cuando está lista o cuando termina, aunque haya cerrado la pestaña.
 */
describe('Campana: avisos de la importación (u5-04a, §13.1)', () => {
  const items = signal<AppNotification[]>([]);
  let bell: NotificationsDropdownComponent;
  let router: jasmine.SpyObj<Router>;
  let root: HTMLElement;
  let render: () => void;

  beforeEach(() => {
    items.set([]);
    router = jasmine.createSpyObj<Router>('Router', ['navigateByUrl']);
    TestBed.configureTestingModule({
      imports: [NotificationsDropdownComponent],
      providers: [
        { provide: Router, useValue: router },
        {
          provide: NotificationsFacade,
          useValue: {
            notifications: items,
            unreadCount: () => items().length,
            markRead: () => undefined,
            markAllRead: () => undefined,
          },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => true, selectedAppType: () => 'STORE_ADMIN' } },
      ],
    });
    const fixture = TestBed.createComponent(NotificationsDropdownComponent);
    bell = fixture.componentInstance;
    root = fixture.nativeElement;
    render = () => fixture.detectChanges();
  });

  const routeOf = (type: string, data?: Record<string, unknown>): string | undefined => {
    router.navigateByUrl.calls.reset();
    bell.onNotificationClick(notification(type, data));
    return router.navigateByUrl.calls.mostRecent()?.args[0] as string | undefined;
  };

  it('los tres avisos tienen su icono y abren su importación', () => {
    const icons = { import_needs_review: 'help-circle', import_completed: 'check-circle', import_undo_expiring: 'clock' };
    for (const [type, icon] of Object.entries(icons)) {
      expect(bell.getIconForType(type)).withContext(type).toBe(icon);
      expect(Object.keys(ICON_REGISTRY)).toContain(icon);
      expect(routeOf(type, { url: '/admin/settings/imports/run-1' })).toBe('/admin/settings/imports/run-1');
      expect(routeOf(type, { public_id: 'run-2' })).toBe('/admin/settings/imports/run-2');
      expect(routeOf(type)).toBe('/admin/settings/imports/history');
    }
  });

  it('pinta el aviso del final con su texto y lo abre al tocarlo', () => {
    items.set([
      {
        ...notification('import_completed', { url: '/admin/settings/imports/run-1' }),
        title: 'Importación #12 terminada',
        body: 'Se cargaron 369 registros; 3 filas con error.',
      },
    ]);
    render();
    const item = root.querySelector<HTMLElement>('.notif-item')!;
    expect(item.textContent).toContain('Importación #12 terminada');
    expect(item.textContent).toContain('Se cargaron 369 registros; 3 filas con error.');
    item.click();
    expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/admin/settings/imports/run-1');
  });

  it('la depreciación pendiente se lee completa en la campana sin salir de la pantalla (QUI-1401)', () => {
    items.set([
      notification('weekly_report', {
        alert_type: 'depreciation_pending_closed_month',
        route: '/admin/accounting/fixed-assets',
      }),
      { ...notification('new_order'), id: 2 },
    ]);
    render();
    const buttons = root.querySelectorAll<HTMLButtonElement>('.notif-expand');
    expect(buttons.length).withContext('solo ese aviso').toBe(1);
    const body = root.querySelector<HTMLElement>('.notif-item-body')!;

    buttons[0].click();
    render();
    expect(body.classList).toContain('full');
    expect(getComputedStyle(body).display).toBe('block');
    expect(buttons[0].textContent).toContain('Ver menos');
    expect(router.navigateByUrl).not.toHaveBeenCalled();

    buttons[0].click();
    render();
    expect(body.classList).not.toContain('full');
    body.click();
    expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/admin/accounting/fixed-assets');
  });

  it('los avisos que ya había siguen igual', () => {
    const before: [string, Record<string, unknown> | undefined, string, string | undefined][] = [
      ['new_order', { order_id: 5 }, 'shopping-cart', '/admin/orders/5'],
      ['order_status_change', undefined, 'refresh-cw', '/admin/orders/sales'],
      ['low_stock', { product_id: 8 }, 'alert-triangle', '/admin/inventory/stock/8'],
      ['new_customer', undefined, 'user-plus', '/admin/customers/all'],
      ['payment_received', { order_id: 6 }, 'credit-card', '/admin/orders/6'],
      ['layaway_overdue', { plan_id: 3 }, 'alert-triangle', '/admin/orders/layaway/3'],
      ['installment_paid', undefined, 'check-circle', '/admin/orders/sales'],
      ['ap_installment_overdue', { supplier_id: 4 }, 'alert-triangle', '/admin/inventory/suppliers/4'],
      ['booking_created', undefined, 'calendar-plus', '/admin/reservations'],
      ['table_payment_pending', { table_session_id: 2 }, 'bell-ring', '/admin/restaurant-ops/tables/session/2'],
      ['auto_renew_charge_failed', undefined, 'alert-octagon', '/admin/subscription/payment'],
      ['dispatch_route_overdue', undefined, 'truck', '/admin/orders/rutas'],
      ['workflow_task', { instance_id: 9 }, 'list-checks', '/admin/workflows/instances/9'],
      ['onboarding_stale_fiscal', undefined, 'hourglass', '/admin/invoicing/activation'],
      ['algo_desconocido', undefined, 'bell', undefined],
    ];
    for (const [type, data, icon, route] of before) {
      expect(bell.getIconForType(type)).withContext(type).toBe(icon);
      expect(routeOf(type, data)).withContext(type).toBe(route);
    }
  });
});

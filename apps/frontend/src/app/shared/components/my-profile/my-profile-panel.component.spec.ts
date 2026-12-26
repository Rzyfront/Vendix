import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { type Observable, of, throwError } from 'rxjs';

import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { PanelOrderService } from '../../../core/services/panel-order.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import type { MenuItem } from '../sidebar/sidebar.component';
import { ToastService } from '../toast/toast.service';
import { MyProfilePanelComponent } from './my-profile-panel.component';

const child = (orderKey: string, label: string): MenuItem => ({ orderKey, label, icon: '' });
/** Lo que la persona ya puede ver: Marketing, por ejemplo, lo apagó el negocio. */
const MENU: MenuItem[] = [
  { orderKey: 'dashboard', label: 'Panel Principal', icon: 'home', route: '/admin/dashboard' },
  { orderKey: 'pos', label: 'Punto de Venta', icon: 'store', route: '/admin/pos' },
  {
    orderKey: 'orders',
    label: 'Órdenes',
    icon: 'shopping-cart',
    children: [child('orders_sales', 'Órdenes de Venta'), child('payments', 'Pagos')],
  },
  {
    orderKey: 'settings',
    label: 'Configuración',
    icon: 'settings',
    children: [child('settings_general', 'General'), child('settings_roles', 'Roles')],
  },
];

describe('QUI-1392 · «Mi panel» de Mi perfil', () => {
  let fixture: ComponentFixture<MyProfilePanelComponent>;
  let el: HTMLElement;
  let order: jasmine.SpyObj<PanelOrderService>;
  let config: ReturnType<typeof signal<Record<string, unknown>>>;
  let markPanelUiSeen: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;

  async function setup({ owner = false, menu = MENU, stored = {} as Record<string, unknown> } = {}) {
    config = signal(stored);
    markPanelUiSeen = jasmine.createSpy('markPanelUiSeen');
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    order = jasmine.createSpyObj<PanelOrderService>('PanelOrderService', ['saveOwnOrder', 'saveOwnHidden']);
    order.saveOwnOrder.and.callFake((next) => {
      const { panel_order: _previous, ...rest } = config();
      config.set(next ? { ...rest, panel_order: { STORE_ADMIN: next } } : rest);
      return of(undefined);
    });
    order.saveOwnHidden.and.callFake((panel, hidden) => {
      config.update((current) => ({ ...current, panel_hidden: { [panel]: hidden } }));
      return of(undefined);
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: MenuFilterService, useValue: { currentMenuTree: () => menu, availableTree$: () => of(menu) } },
        { provide: PanelOrderService, useValue: order },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: signal(owner),
            storeSettings: signal({}),
            userSettings: () => ({ config: config() }),
            markPanelUiSeen,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(MyProfilePanelComponent);
    await fixture.whenStable();
    el = fixture.nativeElement;
  }

  const card = (id: string) => el.querySelector<HTMLElement>(`[data-testid="panel-card-${id}"]`)!;
  const toggleOf = (id: string) => card(id).querySelector<HTMLButtonElement>('app-toggle button')!;
  const isOn = (id: string) => toggleOf(id).getAttribute('aria-pressed') === 'true';
  const button = (id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="${id}"] button`)!;
  const click = async (target: HTMLElement) => {
    target.click();
    await fixture.whenStable();
  };
  const names = () =>
    [...el.querySelectorAll('.cards > app-module-card')].map((item) => item.querySelector('.name')!.textContent);

  it('solo muestra lo que la persona puede ver, y no menciona la configuración de la tienda', async () => {
    await setup();
    expect(names()).toEqual(['Panel Principal', 'Punto de Venta', 'Órdenes', 'Configuración']);
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).not.toContain('Módulos de la tienda');
    expect(button('save-panel').disabled).toBeTrue();
  });

  it('sin orden guardado sigue el recomendado: Restaurante después de Finanzas y antes de Reportes (T99)', async () => {
    const extra = ['reports', 'restaurant_ops', 'finance', 'products'].map((key) => ({ ...child(key, key), route: `/${key}` }));
    await setup({ menu: [...extra, ...MENU] });
    expect(names()).toEqual([
      'Panel Principal', 'Punto de Venta', 'Órdenes', 'products', 'finance', 'restaurant_ops', 'reports', 'Configuración',
    ]);
  });

  it('cualquiera oculta, guarda y vuelve a mostrar todo', async () => {
    await setup();
    await click(toggleOf('pos'));
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeTrue();
    await click(button('save-panel'));
    expect(order.saveOwnHidden).toHaveBeenCalledOnceWith('STORE_ADMIN', { modules: ['pos'], submodules: {} });
    expect(order.saveOwnOrder).not.toHaveBeenCalled();
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeFalse();
    expect(isOn('pos')).toBeFalse();

    await click(button('show-all'));
    expect(isOn('pos')).toBeTrue();
    await click(button('save-panel'));
    expect(order.saveOwnHidden.calls.mostRecent().args).toEqual(['STORE_ADMIN', { modules: [], submodules: {} }]);
  });

  it('un módulo que vuelve trae todos sus submódulos; sin ninguno, se oculta entero', async () => {
    await setup({ stored: { panel_hidden: { STORE_ADMIN: { modules: [], submodules: { orders: ['payments', 'orders_layaway'] } } } } });
    await click(card('orders').querySelector<HTMLElement>('button.main')!);
    expect(isOn('orders-payments')).toBeFalse();
    await click(toggleOf('orders-orders_sales'));
    expect(isOn('orders')).toBeFalse();
    await click(toggleOf('orders'));
    expect(isOn('orders-payments')).toBeTrue();
    expect(isOn('orders-orders_sales')).toBeTrue();
    await click(button('save-panel'));
    // Plan Separe hoy no está en su menú: conserva lo que había elegido.
    expect(order.saveOwnHidden).toHaveBeenCalledOnceWith('STORE_ADMIN', {
      modules: [],
      submodules: { orders: ['orders_layaway'] },
    });
  });

  it('nadie se queda sin menú: lo último a la vista no se puede ocultar', async () => {
    await setup();
    for (const key of ['dashboard', 'pos', 'settings']) await click(toggleOf(key));
    expect(toggleOf('orders').disabled).toBeTrue();
    expect(card('orders').textContent).toContain('Debe quedar uno');
    await click(card('orders').querySelector<HTMLElement>('button.main')!);
    await click(toggleOf('orders-payments'));
    expect(toggleOf('orders-orders_sales').disabled).toBeTrue();
  });

  it('si el negocio quitó lo único que dejó a la vista, muestra el menú completo como se ve', async () => {
    const modules = ['dashboard', 'pos', 'orders', 'settings'];
    await setup({ stored: { panel_hidden: { STORE_ADMIN: { modules, submodules: {} } } } });
    for (const key of modules) expect(isOn(key)).toBeTrue();
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeFalse();
    await click(toggleOf('pos'));
    expect(isOn('pos')).toBeFalse();
    expect(isOn('orders')).toBeTrue();
    await click(button('save-panel'));
    expect(order.saveOwnHidden).toHaveBeenCalledOnceWith('STORE_ADMIN', { modules: ['pos'], submodules: {} });
  });

  it('sin ningún módulo lo explica en vez de seguir cargando', async () => {
    await setup({ menu: [] });
    expect(el.querySelector('app-spinner')).toBeNull();
    expect(el.textContent).toContain('Todavía no tienes módulos');
  });

  it('el dueño no puede apagar su Configuración', async () => {
    await setup({ owner: true, stored: { panel_hidden: { STORE_ADMIN: { modules: ['settings'], submodules: {} } } } });
    expect(isOn('settings')).toBeTrue();
    expect(toggleOf('settings').disabled).toBeTrue();
    await click(card('settings').querySelector<HTMLElement>('button.main')!);
    expect(toggleOf('settings-settings_general').disabled).toBeTrue();
    expect(toggleOf('settings-settings_roles').disabled).toBeFalse();
  });

  it('ordena, guarda y vuelve al orden del negocio', async () => {
    await setup();
    expect(button('business-order').disabled).toBeTrue();
    card('orders').querySelector('.grip')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', cancelable: true }));
    await fixture.whenStable();
    expect(names()[0]).toBe('Órdenes');
    await click(button('save-panel'));
    expect(order.saveOwnOrder.calls.mostRecent().args[0]!.modules[0]).toBe('orders');
    expect(order.saveOwnHidden).not.toHaveBeenCalled();

    await click(button('business-order'));
    expect(names()[0]).toBe('Panel Principal');
    await click(button('save-panel'));
    expect(order.saveOwnOrder.calls.mostRecent().args[0]).toBeNull();
  });

  it('si no se pudo guardar, lo ordenado sigue en pantalla', async () => {
    await setup();
    order.saveOwnOrder.and.returnValue(throwError(() => new Error('x')) as Observable<void>);
    card('orders').querySelector('.grip')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', cancelable: true }));
    await fixture.whenStable();
    await click(button('save-panel'));
    expect(toast.error).toHaveBeenCalled();
    expect(names()[0]).toBe('Órdenes');
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeTrue();
  });

  it('los módulos nuevos se marcan en esta visita y dejan de contar', async () => {
    await setup({ stored: { new_keys: { STORE_ADMIN: ['pos'] } } });
    expect(markPanelUiSeen).toHaveBeenCalledOnceWith(['pos'], 'STORE_ADMIN');
    expect(card('pos').textContent).toContain('Nuevo');
    expect(card('orders').textContent).not.toContain('Nuevo');
  });

  it('en la organización se oculta, pero no hay orden que guardar', async () => {
    await setup({
      menu: [
        { hideKey: 'dashboard', label: 'Panel Principal', icon: 'home', route: '/admin/dashboard' },
        { hideKey: 'audit', label: 'Auditoría y Cumplimiento', icon: 'eye', route: '/admin/audit/logs' },
      ],
    });
    expect(el.querySelector('.grip')).toBeNull();
    expect(button('business-order')).toBeNull();
    await click(toggleOf('audit'));
    await click(button('save-panel'));
    expect(order.saveOwnHidden).toHaveBeenCalledOnceWith('ORG_ADMIN', { modules: ['audit'], submodules: {} });
  });
});

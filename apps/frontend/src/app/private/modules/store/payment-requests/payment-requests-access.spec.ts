import { signal, WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { RouterTestingModule } from '@angular/router/testing';
import { BehaviorSubject, firstValueFrom, of, take } from 'rxjs';
import { panelUiGuard } from '../../../../core/guards/panel-ui.guard';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { IndustryPaywallService } from '../../../../core/services/industry-paywall.service';
import { MenuFilterService } from '../../../../core/services/menu-filter.service';
import { PlanPaywallService } from '../../../../core/services/plan-paywall.service';
import { SubscriptionAccessService } from '../../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { MenuItem } from '../../../../shared/components/sidebar/sidebar.component';
import { STORE_ADMIN_MENU_ITEMS } from '../../../layouts/store-admin/store-admin-menu-items';

/**
 * QUI-1063 — the store approves the transfer receipt of an online hotel
 * reservation in «Solicitudes de pago». A hotel-only store has no
 * `orders_reservations` (service industry only), so the screen also answers
 * to `hospitality_reservations`: a Hotelería entry and the URL. The rest of
 * `/admin/reservations/*` stays closed to it.
 */
const PAYMENT_REQUESTS_URL = '/admin/reservations/payment-requests';
const HOTEL_PANEL = ['hospitality', 'hospitality_rooms', 'hospitality_reservations', 'pos', 'orders', 'orders_sales'];
const SERVICE_PANEL = ['orders', 'orders_sales', 'orders_reservations', 'pos'];

describe('Solicitudes de pago para el hotel (QUI-1063)', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let router: Router;
  let permissions: Set<string>;
  let toast: jasmine.SpyObj<ToastService>;

  const panelOf = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, true]));
  const setStore = (industries: string[], panel: string[]) => {
    visibleModules$.next(panel);
    panelUi$.next(panelOf(panel));
    panelUiState.set(panelOf(panel));
    const value = { general: { store_type: 'physical', industries } };
    settings$.next(value);
    settingsState.set(value);
  };

  const tree = (): MenuItem[] =>
    STORE_ADMIN_MENU_ITEMS.filter((item) => item.label === 'Hotelería' || item.label === 'Órdenes').map(
      (item) => ({ ...item, children: item.children?.map((child) => ({ ...child })) }),
    );
  const sidebar = () => firstValueFrom(service.filterMenuItems(tree()).pipe(take(1)));
  const routesOf = (items: MenuItem[], label: string) =>
    items.find((item) => item.label === label)?.children?.map((child) => child.route) ?? [];
  const runGuard = (url: string): Promise<unknown> =>
    TestBed.runInInjectionContext(() => Promise.resolve(panelUiGuard({} as any, { url } as any)));

  beforeEach(() => {
    // The store roles that approve receipts carry the API permission.
    permissions = new Set(['store:payment_requests:read']);
    toast = jasmine.createSpyObj('ToastService', ['info', 'warning', 'error', 'success']);
    visibleModules$ = new BehaviorSubject<string[]>(HOTEL_PANEL);
    panelUiState = signal<Record<string, boolean>>(panelOf(HOTEL_PANEL));
    panelUi$ = new BehaviorSubject<Record<string, boolean>>(panelOf(HOTEL_PANEL));
    const initialSettings = { general: { store_type: 'physical', industries: ['hospitality'] } };
    settings$ = new BehaviorSubject<Record<string, any>>(initialSettings);
    settingsState = signal<Record<string, any>>(initialSettings);
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('physical'), userIndustries$: of(['hospitality']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: of([]),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: signal(['hospitality']), userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: panelUiState,
      isModuleVisible: (key: string) => panelUiState()[key] === true,
      hasPermission: (permission: string) => permissions.has(permission),
      hasAnyRole: () => false,
      hasAnyPermission: (list: string[]) => list.some((permission) => permissions.has(permission)),
      isOwner: () => false, isAdmin: () => false,
    };
    TestBed.configureTestingModule({
      imports: [RouterTestingModule],
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        {
          provide: AccessGateService,
          useValue: {
            ensureLoaded: () => Promise.resolve(),
            mode: signal<'audit' | 'enforce'>('audit'),
            industries: signal<string[] | null>(null),
            orgPanelUi: signal<Record<string, boolean> | null>(null),
            report: jasmine.createSpy('report'),
            currentApp: () => 'STORE_ADMIN' as const,
            planMode: signal<'audit' | 'enforce'>('audit'),
            planBlocked: signal<readonly string[]>([]),
            planOffers: signal<Record<string, any[]>>({}),
            currentPlan: signal<any>(null),
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: toast },
        { provide: PlanPaywallService, useValue: jasmine.createSpyObj('PlanPaywallService', ['show', 'notice']) },
        { provide: IndustryPaywallService, useValue: jasmine.createSpyObj('IndustryPaywallService', ['show']) },
      ],
    });
    service = TestBed.inject(MenuFilterService);
    router = TestBed.inject(Router);
    spyOn(router, 'navigateByUrl').and.resolveTo(true);
  });

  it('hotel solo-hotel: la entrada aparece en Hotelería y no en Órdenes', async () => {
    const items = await sidebar();
    expect(routesOf(items, 'Hotelería')).toContain(PAYMENT_REQUESTS_URL);
    expect(routesOf(items, 'Órdenes')).not.toContain(PAYMENT_REQUESTS_URL);
  });

  it('tienda solo-servicios: la entrada sigue en Órdenes y Hotelería no aparece', async () => {
    setStore(['service'], SERVICE_PANEL);
    const items = await sidebar();
    expect(routesOf(items, 'Órdenes')).toContain(PAYMENT_REQUESTS_URL);
    expect(items.some((item) => item.label === 'Hotelería')).toBeFalse();
  });

  it('tienda mixta: cada grupo lleva a la misma pantalla', async () => {
    setStore(['service', 'hospitality'], [...new Set([...HOTEL_PANEL, ...SERVICE_PANEL])]);
    const items = await sidebar();
    expect(routesOf(items, 'Hotelería')).toContain(PAYMENT_REQUESTS_URL);
    expect(routesOf(items, 'Órdenes')).toContain(PAYMENT_REQUESTS_URL);
  });

  it('la URL responde a las dos keys como alternativas; el resto de /admin/reservations no', () => {
    expect(service.resolveKeysForRoute(PAYMENT_REQUESTS_URL)).toEqual([
      'orders_reservations',
      'hospitality_reservations',
    ]);
    expect(service.routeAcceptsAnyKey(`${PAYMENT_REQUESTS_URL}?status=pending`)).toBeTrue();
    expect(service.resolveGateKeysForRoute(PAYMENT_REQUESTS_URL, 'STORE_ADMIN')).toEqual(
      jasmine.arrayWithExactContents(['orders_reservations', 'hospitality_reservations']),
    );
    for (const url of ['/admin/reservations', '/admin/reservations/availability', '/admin/reservations/schedules']) {
      expect(service.resolveKeysForRoute(url)).withContext(url).toEqual(['orders_reservations']);
      expect(service.routeAcceptsAnyKey(url)).withContext(url).toBeFalse();
    }
    // Shared-key routes keep AND semantics (parent + child).
    expect(service.routeAcceptsAnyKey('/admin/orders/sales')).toBeFalse();
  });

  it('URL directa, rol no-owner de hotel: abre Solicitudes de pago y no las otras pantallas de reservas', async () => {
    expect(await runGuard(PAYMENT_REQUESTS_URL)).toBeTrue();
    expect(await runGuard('/admin/reservations/availability')).toBeFalse();
    expect(await runGuard('/admin/reservations')).toBeFalse();
  });

  it('URL directa: un rol sin la key de hotel ni la de servicios sigue sin entrar', async () => {
    setStore(['hospitality'], ['hospitality', 'hospitality_rooms', 'pos']);
    expect(await runGuard(PAYMENT_REQUESTS_URL)).toBeFalse();
  });

  it('URL directa, tienda solo-servicios: sigue abriendo con orders_reservations', async () => {
    setStore(['service'], SERVICE_PANEL);
    expect(await runGuard(PAYMENT_REQUESTS_URL)).toBeTrue();
  });

  describe('permiso de la API (store:payment_requests:read)', () => {
    it('con el permiso: la entrada aparece en Hotelería y la URL abre', async () => {
      expect(routesOf(await sidebar(), 'Hotelería')).toContain(PAYMENT_REQUESTS_URL);
      expect(await runGuard(PAYMENT_REQUESTS_URL)).toBeTrue();
    });

    it('sin el permiso (p. ej. recepcionista): no ve la entrada y la URL no abre una pantalla que fallaría', async () => {
      permissions.clear();
      const items = await sidebar();
      expect(routesOf(items, 'Hotelería')).not.toContain(PAYMENT_REQUESTS_URL);
      // The rest of Hotelería stays.
      expect(routesOf(items, 'Hotelería')).toContain('/admin/hospitality/front-desk');
      expect(await runGuard(PAYMENT_REQUESTS_URL)).not.toBeTrue();
      expect(toast.info).toHaveBeenCalledWith(jasmine.stringMatching('no tiene el permiso'));
    });

    it('tienda de servicios sin el permiso: tampoco aparece en Órdenes', async () => {
      setStore(['service'], SERVICE_PANEL);
      permissions.clear();
      expect(routesOf(await sidebar(), 'Órdenes')).not.toContain(PAYMENT_REQUESTS_URL);
    });
  });
});

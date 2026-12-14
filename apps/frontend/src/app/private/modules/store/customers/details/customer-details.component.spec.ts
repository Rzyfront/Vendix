import { WritableSignal, computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { CustomerDetailsComponent } from './customer-details.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CustomerProfileStore } from './profile/customer-profile.store';

/**
 * QUI-1219 — the profile shell: one store load per customer, the sticky-header
 * tabs swap only the center zone (legacy `?tab=crm` / `?tab=ubicaciones` land
 * on Seguimiento), tabs follow the module permissions, and the gym deep-link
 * keeps showing only for `gym` stores (H0.6). QUI-1250 — the sticky bar never
 * repeats «Activo» nor the name the header already shows.
 */
describe('CustomerDetailsComponent (QUI-1219 profile shell)', () => {
  const industries = signal<string[]>([]);
  const permissions = signal<string[]>([]);
  let store: {
    load: jasmine.Spy;
    customer: WritableSignal<Record<string, unknown> | null>;
    displayName: () => string;
  };
  let router: { navigate: jasmine.Spy };

  beforeEach(() => {
    industries.set([]);
    permissions.set([]);
  });

  afterEach(() => TestBed.resetTestingModule());

  it('loads the customer once in the store when the route has an id', () => {
    const component = createWithStoreProvided({ id: '7' });
    expect(component.customerId()).toBe(7);
    expect(store.load).toHaveBeenCalledOnceWith(7);
  });

  it('opens Seguimiento for legacy and unknown tabs', () => {
    const component = createWithStoreProvided({ id: '7', tab: 'crm' });
    expect(component.activeTab()).toBe('seguimiento');
    expect(component.resolveTab('ubicaciones')).toBe('seguimiento');
    expect(component.resolveTab('info')).toBe('seguimiento');
    expect(component.resolveTab(null)).toBe('seguimiento');
  });

  it('shows Pedidos, Facturas and Reservas only with their module permission', () => {
    const component = createWithStoreProvided({ id: '7' });
    expect(component.visibleTabs().map((tab) => tab.id)).toEqual([
      'seguimiento',
      'cartera',
      'documentos',
    ]);
    permissions.set(['store:orders:read', 'invoicing:read', 'store:reservations:read']);
    expect(component.visibleTabs().map((tab) => tab.id)).toEqual([
      'seguimiento',
      'pedidos',
      'facturas',
      'cartera',
      'reservas',
      'documentos',
    ]);
  });

  it('a tab the user cannot see falls back to Seguimiento', () => {
    const component = createWithStoreProvided({ id: '7', tab: 'facturas' });
    expect(component.activeTab()).toBe('seguimiento');
    permissions.set(['invoicing:read']);
    expect(component.resolveTab('facturas')).toBe('facturas');
  });

  it('selecting a tab keeps it in the URL, without a param for Seguimiento', () => {
    permissions.set(['store:orders:read']);
    const component = createWithStoreProvided({ id: '7' });
    component.selectTab('pedidos');
    expect(component.activeTab()).toBe('pedidos');
    expect(router.navigate.calls.mostRecent().args[1].queryParams).toEqual({ tab: 'pedidos' });
    component.selectTab('seguimiento');
    expect(router.navigate.calls.mostRecent().args[1].queryParams).toEqual({ tab: null });
  });

  it('hides the gym member-profile action when the store has no gym industry', () => {
    industries.set(['retail', 'hospitality']);
    const component = createWithStoreProvided({ id: '7' });
    expect(component.gymProfileActions()).toEqual([]);
  });

  it('shows the gym member-profile action when the store has the gym industry', () => {
    industries.set(['gym', 'retail']);
    const component = createWithStoreProvided({ id: '7' });
    expect(component.gymProfileActions().map((a) => a.id)).toEqual(['gym-profile']);
    component.onHeaderAction('gym-profile');
    expect(router.navigate).toHaveBeenCalledWith(['/admin/memberships/members/profile', 7]);
  });

  describe('QUI-1250 S6 · sticky bar without duplicates', () => {
    it('reads «Cliente» while the header shows the name, and the name once it scrolls away', () => {
      const component = createWithStoreProvided({ id: '7' });
      store.customer.set({ id: 7, state: 'active' });
      expect(component.barTitle()).toBe('Cliente');
      component.identityInView.set(false);
      expect(component.barTitle()).toBe('Ana Gómez');
      component.identityInView.set(true);
      expect(component.barTitle()).toBe('Cliente');
    });

    it('says «Cliente» while the customer is loading, even with the header out of view', () => {
      const component = createWithStoreProvided({ id: '7' });
      component.identityInView.set(false);
      expect(component.barTitle()).toBe('Cliente');
    });

    it('carries no «Ocultar datos» action (two columns, the data panel stays)', () => {
      const component = createWithStoreProvided({ id: '7' });
      expect(component.headerActions()).toEqual([]);
    });
  });

  describe('viewport (H9)', () => {
    let handler: ((event: { matches: boolean }) => void) | null;
    let removed: jasmine.Spy;

    beforeEach(() => {
      handler = null;
      removed = jasmine.createSpy('removeEventListener');
      spyOn(window, 'matchMedia').and.returnValue({
        matches: true,
        addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => (handler = fn),
        removeEventListener: removed,
      } as unknown as MediaQueryList);
    });

    it('isDesktop follows the matchMedia change listener', () => {
      const component = createWithStoreProvided({ id: '7' });
      expect(component.isDesktop()).toBeTrue();
      handler!({ matches: false });
      expect(component.isDesktop()).toBeFalse();
      handler!({ matches: true });
      expect(component.isDesktop()).toBeTrue();
    });

    it('removes the listener on destroy', () => {
      createWithStoreProvided({ id: '7' });
      TestBed.resetTestingModule();
      expect(removed).toHaveBeenCalled();
    });
  });

  /** `new` inside an injection context sees the module injector: provide the store there too. */
  function createWithStoreProvided(options: { id?: string | null; tab?: string | null }) {
    TestBed.resetTestingModule();
    store = {
      load: jasmine.createSpy('load'),
      customer: signal(null),
      displayName: () => 'Ana Gómez',
    };
    router = { navigate: jasmine.createSpy('navigate') };
    const { id = null, tab = null } = options;
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: of(convertToParamMap(id ? { id } : {})),
            queryParamMap: of(convertToParamMap(tab ? { tab } : {})),
          },
        },
        { provide: Router, useValue: router },
        { provide: CustomerProfileStore, useValue: store },
        {
          provide: AuthFacade,
          useValue: {
            storeIndustries: industries,
            isGym: computed(() => industries().includes('gym')),
            isHospitality: computed(() => industries().includes('hospitality')),
            isOwner: () => false,
            hasPermission: (permission: string) => permissions().includes(permission),
          },
        },
      ],
    });
    return TestBed.runInInjectionContext(() => new CustomerDetailsComponent());
  }

});

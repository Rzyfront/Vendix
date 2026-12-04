import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';

import { EnvironmentSwitchService } from '../../../../../../core/services/environment-switch.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../../../organization/stores/services/organization-stores.service';
import { OrgInvoicingService } from '../../services/org-invoicing.service';
import { OrgDianConfigComponent } from './org-dian-config.component';

describe('OrgDianConfigComponent (W-12)', () => {
  let service: jasmine.SpyObj<OrgInvoicingService>;
  let navigate: jasmine.Spy;
  let switchEnv: jasmine.Spy;
  let getStores: jasmine.Spy;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  function configure(scope: 'STORE' | 'ORGANIZATION', query: Record<string, string> = {}) {
    service = jasmine.createSpyObj('OrgInvoicingService', ['getDianConfigs']);
    service.getDianConfigs.and.returnValue(of({ success: true, data: [] } as any));
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    switchEnv = jasmine.createSpy('performEnvironmentSwitch').and.resolveTo(true);
    getStores = jasmine
      .createSpy('getStores')
      .and.returnValue(of({ data: [{ id: 7, slug: 'norte', name: 'Norte' }] }));
    params = new BehaviorSubject(convertToParamMap(query));
    TestBed.configureTestingModule({
      providers: [
        { provide: OrgInvoicingService, useValue: service },
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope: () => scope,
            hasPermission: () => true,
            userId: () => 1,
            userOrganization: () => ({ id: 1 }),
          },
        },
        { provide: OrganizationStoresService, useValue: { getStores } },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch: switchEnv } },
        { provide: Router, useValue: { navigate } },
        { provide: ActivatedRoute, useValue: { queryParamMap: params, snapshot: { data: {} } } },
      ],
    });
    TestBed.overrideComponent(OrgDianConfigComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgDianConfigComponent);
    fixture.detectChanges();
    return fixture;
  }

  describe('STORE', () => {
    it('without store_id: asks to pick a store instead of «Sin configuración DIAN» and does not load', () => {
      const cmp = configure('STORE').componentInstance;
      expect(cmp.needsStore()).toBeTrue();
      expect(cmp.emptyTitle()).toBe('Selecciona una tienda');
      expect(service.getDianConfigs).not.toHaveBeenCalled();
    });

    it('with store_id: loads that store and shows the regular empty state', () => {
      const cmp = configure('STORE', { store_id: '7' }).componentInstance;
      expect(cmp.needsStore()).toBeFalse();
      expect(cmp.emptyTitle()).toBe('Sin configuración DIAN');
      expect(service.getDianConfigs).toHaveBeenCalledWith({ store_id: 7 });
    });

    it('activation opens inside the selected store, never the locked organization wizard', async () => {
      const cmp = configure('STORE', { store_id: '7' }).componentInstance;
      cmp.goToActivation();
      await new Promise((resolve) => setTimeout(resolve));

      expect(getStores).toHaveBeenCalled();
      expect(switchEnv).toHaveBeenCalledWith('STORE_ADMIN', 'norte');
      expect(navigate).toHaveBeenCalledWith(['/admin/invoicing/activation']);
    });

    it('activation with no store selected does nothing (the button is disabled)', async () => {
      const cmp = configure('STORE').componentInstance;
      cmp.goToActivation();
      await new Promise((resolve) => setTimeout(resolve));

      expect(switchEnv).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    });

    it('activation reports a store that cannot be entered', async () => {
      const cmp = configure('STORE', { store_id: '7' }).componentInstance;
      switchEnv.and.resolveTo(false);
      cmp.goToActivation();
      await new Promise((resolve) => setTimeout(resolve));

      expect(cmp.activationError()).toContain('No se pudo entrar a la tienda');
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('ORGANIZATION', () => {
    it('is NIT-level: loads without a store and keeps the regular empty state', () => {
      const cmp = configure('ORGANIZATION').componentInstance;
      expect(cmp.needsStore()).toBeFalse();
      expect(cmp.emptyTitle()).toBe('Sin configuración DIAN');
      expect(service.getDianConfigs).toHaveBeenCalledWith(undefined);
    });

    it('activation goes straight to the organization wizard', () => {
      const cmp = configure('ORGANIZATION').componentInstance;
      cmp.goToActivation();

      expect(navigate).toHaveBeenCalledWith(['/admin/invoicing/activation']);
      expect(switchEnv).not.toHaveBeenCalled();
    });

    it('search never matches on internal ids', () => {
      const cmp = configure('ORGANIZATION').componentInstance;
      cmp.rows.set([
        { id: 1, name: 'Principal', nit: '900', store_id: 4711, environment: 'test', enablement_status: 'testing', is_default: true },
      ] as any);
      cmp.onSearch('4711');
      expect(cmp.filteredRows().length).toBe(0);
      cmp.onSearch('principal');
      expect(cmp.filteredRows().length).toBe(1);
    });
  });
});

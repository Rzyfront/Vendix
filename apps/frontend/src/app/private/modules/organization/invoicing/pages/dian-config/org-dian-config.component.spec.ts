import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, RouterLink, convertToParamMap, provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';
import { BehaviorSubject, of, throwError } from 'rxjs';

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

  function configure(
    scope: 'STORE' | 'ORGANIZATION',
    query: Record<string, string> = {},
    opts: { rows?: unknown[]; identity?: unknown; identityFails?: boolean; realRouter?: boolean } = {},
  ) {
    service = jasmine.createSpyObj('OrgInvoicingService', ['getDianConfigs', 'getFiscalIdentity']);
    service.getDianConfigs.and.returnValue(of({ success: true, data: opts.rows ?? [] } as any));
    service.getFiscalIdentity.and.returnValue(
      opts.identityFails
        ? throwError(() => new Error('boom'))
        : of({ fiscal_data: (opts.identity ?? null) as any }),
    );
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
        ...(opts.realRouter ? [provideRouter([])] : [{ provide: Router, useValue: { navigate } }]),
        { provide: ActivatedRoute, useValue: { queryParamMap: params, snapshot: { data: {} } } },
        provideZonelessChangeDetection(),
      ],
    });
    TestBed.overrideComponent(OrgDianConfigComponent, {
      set: { imports: opts.realRouter ? [RouterLink] : [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgDianConfigComponent);
    if (opts.realRouter) navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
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
  describe('C7 · issuer identity (H3)', () => {
    const identity = { nit: '900123456', nit_dv: '7', nit_type: 'NIT' };

    function text(fixture: { nativeElement: HTMLElement }, testId: string): string {
      return (fixture.nativeElement.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '').trim();
    }

    it('ORGANIZATION: shows NIT, DV and type from the organization identity, not the saved NIT', async () => {
      const fixture = configure('ORGANIZATION', {}, {
        identity: { ...identity, nit_type: 'CC' },
        rows: [{ id: 1, name: 'Principal', nit: '900123456', nit_dv: '7', environment: 'test', enablement_status: 'testing', is_default: true }],
      });
      await fixture.whenStable();
      fixture.detectChanges();

      expect(service.getFiscalIdentity).toHaveBeenCalledWith(null);
      expect(text(fixture, 'org-dian-identity-nit')).toBe('900123456-7');
      expect(text(fixture, 'org-dian-identity-type')).toBe('Cédula de Ciudadanía (CC)');
      const cmp = fixture.componentInstance;
      expect(cmp.displayRows()[0].identity_nit).toBe('900123456-7');
      expect(cmp.mismatchedRows().length).toBe(0);
      expect(fixture.nativeElement.querySelector('[data-testid="org-dian-nit-mismatch"]')).toBeNull();
    });

    it('STORE: reads the identity of the selected store', () => {
      configure('STORE', { store_id: '7' }, { identity });
      expect(service.getFiscalIdentity).toHaveBeenCalledWith(7);
    });

    it('STORE with a store: no link to the organization identity, the NIT is edited in the store', async () => {
      const fixture = configure('STORE', { store_id: '7' }, { identity });
      await fixture.whenStable();
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('[data-testid="org-dian-identity-link"]')).toBeNull();
      expect(root.querySelector('[data-testid="org-dian-identity-store-note"]')!.textContent).toContain(
        'Identidad fiscal de esa tienda',
      );
    });

    it('STORE without a store: neither identity nor link is shown', () => {
      const fixture = configure('STORE', {}, { identity });
      expect(service.getFiscalIdentity).not.toHaveBeenCalled();
      expect(fixture.nativeElement.querySelector('[data-testid="org-dian-identity"]')).toBeNull();
    });

    it('flags a saved NIT that differs from the identity', async () => {
      const fixture = configure('ORGANIZATION', {}, {
        identity,
        rows: [
          { id: 1, name: 'Principal', nit: '800999111', nit_dv: '2', environment: 'test', enablement_status: 'testing', is_default: true },
          { id: 2, name: 'Nómina', nit: '900.123.456', environment: 'test', enablement_status: 'testing', is_default: false },
        ],
      });
      await fixture.whenStable();
      fixture.detectChanges();

      const cmp = fixture.componentInstance;
      expect(cmp.mismatchedRows().map((row) => row.id)).toEqual([1]);
      const warning = text(fixture, 'org-dian-nit-mismatch');
      expect(warning).toContain('El NIT guardado no coincide con la identidad fiscal');
      expect(warning).toContain('«Principal» (guardado 800999111-2)');
      expect(warning).not.toContain('Nómina');
      expect(fixture.debugElement.query(By.css('[data-testid="org-dian-nit-mismatch"] app-icon'))).not.toBeNull();
      expect(cmp.nitCell(cmp.displayRows()[0].identity_nit, cmp.displayRows()[0])).toBe('900123456-7 (el guardado no coincide)');
      expect(cmp.nitCell(cmp.displayRows()[1].identity_nit, cmp.displayRows()[1])).toBe('900123456-7');
    });

    it('links to the fiscal identity screen with «Editar en Identidad fiscal»', async () => {
      const fixture = configure('ORGANIZATION', {}, { identity, realRouter: true });
      await fixture.whenStable();
      fixture.detectChanges();

      const link = fixture.nativeElement.querySelector('[data-testid="org-dian-identity-link"]') as HTMLAnchorElement;
      expect(link.textContent?.trim()).toBe('Editar en Identidad fiscal');
      expect(link.getAttribute('href')).toBe('/admin/fiscal/identity');
    });

    it('shows a retry when the identity cannot be read, without inventing a NIT', async () => {
      const fixture = configure('ORGANIZATION', {}, {
        identityFails: true,
        rows: [{ id: 1, name: 'Principal', nit: '800999111', environment: 'test', enablement_status: 'testing', is_default: true }],
      });
      await fixture.whenStable();
      fixture.detectChanges();

      expect(text(fixture, 'org-dian-identity-error')).toContain('No pudimos leer la Identidad fiscal');
      const cmp = fixture.componentInstance;
      expect(cmp.displayRows()[0].identity_nit).toBe('');
      expect(cmp.mismatchedRows().length).toBe(0);
    });
  });
});

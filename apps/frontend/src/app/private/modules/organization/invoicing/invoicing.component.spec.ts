import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, Subject } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { AccessGateService } from '../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../core/services/plan-paywall.service';
import { OrgStorePlanService, OrgStorePlan } from '../shared/services/org-store-plan.service';
import { OrgFiscalPlanNoticeComponent } from '../shared/components/org-fiscal-plan-notice.component';
import { OrgInvoicingComponent } from './invoicing.component';

describe('OrgInvoicingComponent shell (F6-R4, F6-R6, F6-R11)', () => {
  const stores = signal<readonly OrgStorePlan[]>([]);
  const events = new Subject<unknown>();
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let navigate: jasmine.Spy;

  const plan = (id: number, name: string, emission: boolean): OrgStorePlan => ({
    store_id: id,
    store_name: name,
    current_plan: null,
    switches: { electronic_emission_enabled: emission },
  });

  function configure(scope: 'STORE' | 'ORGANIZATION', url: string, query: Record<string, string> = {}) {
    params = new BehaviorSubject(convertToParamMap(query));
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthFacade, useValue: { fiscalScope: () => scope } },
        { provide: FiscalPendingService, useValue: { emissionPending: signal({}), ensureFresh: () => Promise.resolve() } },
        { provide: Router, useValue: { events, url, navigate } },
        { provide: ActivatedRoute, useValue: { queryParamMap: params } },
        { provide: OrgStorePlanService, useValue: { stores, ensureLoaded: () => {}, switchFor: (id: number) => stores().find((s) => s.store_id === id)?.switches?.electronic_emission_enabled ?? null } },
        { provide: AccessGateService, useValue: {} },
        { provide: PlanPaywallService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(OrgInvoicingComponent, {
      set: { imports: [OrgFiscalPlanNoticeComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgInvoicingComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => stores.set([]));

  for (const scope of ['ORGANIZATION', 'STORE'] as const) {
    it(`${scope}: offers its tabs; Establecimientos only with the organization NIT`, () => {
      const fixture = configure(scope, '/admin/invoicing/invoices', { store_id: '7' });
      const labels = fixture.componentInstance.headerActions().map((a) => a.label);
      expect(labels).toEqual([
        'Facturas',
        'Notas',
        'Documentos soporte',
        'Buzón de facturas',
        'Resoluciones',
        ...(scope === 'ORGANIZATION' ? ['Establecimientos'] : []),
        'DIAN',
      ]);
    });

    it(`${scope}: tab switch keeps only store_id`, () => {
      const fixture = configure(scope, '/admin/invoicing/invoices?page=3&status=draft', {
        store_id: '7',
        page: '3',
        status: 'draft',
      });
      fixture.componentInstance.onHeaderAction('notes');
      expect(navigate).toHaveBeenCalledWith(
        ['notes'],
        jasmine.objectContaining({ queryParams: { store_id: 7 } }),
      );
      const options = navigate.calls.mostRecent().args[1];
      expect(options.queryParamsHandling).toBeUndefined();
    });
  }

  it('ORGANIZATION consolidated: tab switch carries no query params', () => {
    const fixture = configure('ORGANIZATION', '/admin/invoicing/invoices', { page: '2' });
    fixture.componentInstance.onHeaderAction('support-documents');
    expect(navigate.calls.mostRecent().args[1].queryParams).toEqual({});
  });

  it('F4-R9: monta la banda de configuración de invoicing debajo del aviso de plan', () => {
    const fixture = configure('ORGANIZATION', '/admin/invoicing/invoices', { store_id: '7' });
    const host = (fixture).nativeElement as HTMLElement;
    const plan = host.querySelector('app-org-fiscal-plan-notice')!;
    const band = host.querySelector('app-org-fiscal-setup-notice')!;
    expect(band).not.toBeNull();
    expect(band.getAttribute('area')).toBe('invoicing');
    expect(plan.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('marks the active tab from the URL', () => {
    const fixture = configure('ORGANIZATION', '/admin/invoicing/support-documents?store_id=7', { store_id: '7' });
    const active = fixture.componentInstance.headerActions().find((a) => a.variant === 'primary');
    expect(active?.id).toBe('support-documents');
    expect(fixture.componentInstance.noticeFamily()).toBe('support_document');
  });

  it('F4-R5: DIAN events line in every invoicing section except Documentos soporte', () => {
    for (const section of ['invoices', 'notes', 'received-documents', 'resolutions', 'dian-config']) {
      TestBed.resetTestingModule();
      const fixture = configure('ORGANIZATION', `/admin/invoicing/${section}`, {});
      expect(fixture.componentInstance.noticeFamily()).withContext(section).toBe('invoicing');
      expect(fixture.componentInstance.includesDianEvents()).withContext(section).toBeTrue();
    }
    TestBed.resetTestingModule();
    const support = configure('ORGANIZATION', '/admin/invoicing/support-documents', {});
    expect(support.componentInstance.noticeFamily()).toBe('support_document');
    expect(support.componentInstance.includesDianEvents()).toBeFalse();
  });

  it('ORGANIZATION: notice for a store whose plan lacks emission, none when it has it', () => {
    stores.set([plan(7, 'Norte', false), plan(8, 'Sur', true)]);
    const noEmission = configure('ORGANIZATION', '/admin/invoicing/invoices', { store_id: '7' });
    const text = (noEmission.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Norte');
    expect(text).toContain('Ver planes y mejorar');

    TestBed.resetTestingModule();
    const withEmission = configure('ORGANIZATION', '/admin/invoicing/invoices', { store_id: '8' });
    expect((withEmission.nativeElement as HTMLElement).querySelector('[data-testid="fiscal-module-notice"]')).toBeNull();
  });

  it('ORGANIZATION consolidated: names only the stores without emission', () => {
    stores.set([plan(7, 'Norte', false), plan(8, 'Sur', true)]);
    const fixture = configure('ORGANIZATION', '/admin/invoicing/invoices', {});
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Norte');
    expect(text).not.toContain('Sur');
  });

  it('STORE: no notice until the selector writes a store, then the plan of that store', () => {
    stores.set([plan(7, 'Norte', false)]);
    const noStore = configure('STORE', '/admin/invoicing/invoices', {});
    expect(noStore.componentInstance.showNotice()).toBeFalse();
    expect((noStore.nativeElement as HTMLElement).querySelector('[data-testid="fiscal-module-notice"]')).toBeNull();

    TestBed.resetTestingModule();
    const withStore = configure('STORE', '/admin/invoicing/invoices', { store_id: '7' });
    expect(withStore.componentInstance.showNotice()).toBeTrue();
    expect((withStore.nativeElement as HTMLElement).textContent).toContain('Norte');
  });

  it('never prints internal ids in the notice', () => {
    stores.set([plan(4711, 'Norte', false)]);
    const fixture = configure('ORGANIZATION', '/admin/invoicing/invoices', { store_id: '4711' });
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('4711');
  });
});

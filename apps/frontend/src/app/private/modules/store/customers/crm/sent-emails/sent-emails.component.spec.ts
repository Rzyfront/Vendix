import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import type {
  ItemListCardConfig,
  StickyHeaderActionButton,
  TableColumn,
} from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type { InboxFigure } from '../inbox/components/inbox-header.component';
import { CrmEmailsService } from '../inbox/crm-emails.service';
import { CustomersService } from '../../services/customers.service';
import { CrmEmailListItem, CrmEmailStats, CrmEmailsPage } from '../inbox/crm-inbox.interface';
import { CrmInboxFiltersState } from '../inbox/crm-inbox-filters.state';
import type { FilterConfig } from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  SENT_EMAILS_EXPORT_MAX,
  SENT_EMAILS_MAX_PAGE,
  SentEmailsComponent,
} from './sent-emails.component';

/** QUI-1198 r2 H7: «Correos enviados» empty, error and export states. */
describe('SentEmailsComponent', () => {
  const item: CrmEmailListItem = {
    id: 1,
    conversation_id: 2,
    to_address: 'ana@correo.co',
    customer: null,
    subject: 'Factura',
    status: 'sent',
    status_reason_code: null,
    status_reason: null,
    origin: 'notification',
    origin_key: 'invoice_delivery',
    origin_name: null,
    template_key: null,
    is_automatic: true,
    sent_by: null,
    attachments_count: 1,
    created_at: '2026-12-08T15:00:00.000Z',
    sent_at: '2026-12-08T15:00:00.000Z',
    delivered_at: null,
    read_at: null,
    failed_at: null,
    bounced_at: null,
  };
  const page = (data: CrmEmailListItem[]): CrmEmailsPage => ({
    data,
    total: data.length,
    page: 1,
    totalPages: 1,
  });

  async function setup(
    list: ReturnType<CrmEmailsService['list']>,
    options: {
      stats?: ReturnType<CrmEmailsService['stats']>;
      customer?: string;
      /** Runs with the module configured, before the component exists. */
      beforeCreate?: () => void;
    } = {},
  ) {
    const emails = {
      list: jasmine.createSpy('list').and.returnValue(list),
      stats: jasmine.createSpy('stats').and.returnValue(options.stats ?? of(null)),
      exportExcel: jasmine.createSpy('exportExcel'),
    };
    const customers = {
      getCustomer: jasmine
        .createSpy('getCustomer')
        .and.returnValue(of({ id: 5, first_name: 'Carla', last_name: 'Ruiz' })),
    };
    const params = convertToParamMap(options.customer ? { customer: options.customer } : {});
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    const auth = {
      hasPermission: () => true,
      isOwner: () => true,
      // r6 H8: the kept filters belong to this store and user.
      userStore: signal<{ id: number } | null>({ id: 1 }),
      userId: signal<number | null>(9),
    };
    TestBed.configureTestingModule({
      imports: [SentEmailsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmEmailsService, useValue: emails },
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true), navigateByUrl: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(params), snapshot: { queryParamMap: params } },
        },
        { provide: CustomersService, useValue: customers },
        { provide: AuthFacade, useValue: auth },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    // Shared building blocks are stubs: their inputs land as DOM properties.
    TestBed.overrideComponent(SentEmailsComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    options.beforeCreate?.();
    const fixture: ComponentFixture<SentEmailsComponent> = TestBed.createComponent(SentEmailsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    return { fixture, emails, customers, toast, auth, host: fixture.nativeElement as HTMLElement };
  }

  const exportAction = (host: HTMLElement) =>
    ((host.querySelector('app-crm-inbox-header') as HTMLElement & { actions: StickyHeaderActionButton[] }).actions ?? []).find(
      (action) => action.id === 'export',
    );

  it('no emails: the empty state of the list and «Exportar» disabled', async () => {
    const { host } = await setup(of(page([])));
    const view = host.querySelector('app-responsive-data-view') as HTMLElement & {
      emptyTitle: string;
      emptyDescription: string;
    };
    expect(view.emptyTitle).toBe('Aún no hay correos enviados');
    expect(view.emptyDescription).toContain('aparecerá aquí');
    expect(exportAction(host)?.disabled).toBeTrue();
    expect(exportAction(host)?.title).toBe('No hay correos para exportar');
  });

  it('with emails «Exportar» is enabled and the list gets the rows', async () => {
    const { host } = await setup(of(page([item])));
    const view = host.querySelector('app-responsive-data-view') as HTMLElement & { data: CrmEmailListItem[] };
    expect(view.data).toEqual([item]);
    expect(exportAction(host)?.disabled).toBeFalse();
  });

  it('a failed load shows the error state with a retry, never an empty list', async () => {
    const { host } = await setup(throwError(() => new Error('down')));
    expect(host.querySelector('app-responsive-data-view')).toBeNull();
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No pudimos cargar los correos');
    expect(exportAction(host)?.disabled).toBeTrue();
  });

  const figures = (host: HTMLElement) =>
    (host.querySelector('app-crm-inbox-header') as HTMLElement & { figures: InboxFigure[] }).figures;
  /** The header is a stub: press the figure through the handler it is bound to. */
  const press = (fixture: ComponentFixture<SentEmailsComponent>, id: string) =>
    (fixture.componentInstance as unknown as { onFigure(id: string): void }).onFigure(id);
  const stats = {
    sent: 8,
    delivered: 6,
    opened: 1,
    failed_or_bounced: 1,
  } satisfies CrmEmailStats;

  it('r4 H7: failed counters show «—» and a retry, never a 0 that reads as «no failures»', async () => {
    const { host, emails, fixture } = await setup(of(page([item])), { stats: throwError(() => new Error('down')) });
    expect(figures(host).map((figure) => figure.value)).toEqual(['—', '—', '—', '—']);
    const alert = host.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain('No pudimos cargar los conteos');

    emails.stats.and.returnValue(of(stats));
    (alert.querySelector('app-button') as HTMLElement).dispatchEvent(new CustomEvent('clicked'));
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    expect(emails.stats).toHaveBeenCalledTimes(2);
    expect(figures(host).map((figure) => figure.value)).toEqual([8, 6, 1, 1]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('QUI-1338: no figure cards; the header line has the four figures and which ones filter', async () => {
    const { host } = await setup(of(page([item])), { stats: of(stats) });
    expect(host.querySelector('app-stats')).toBeNull();
    expect(host.querySelector('.stats-container')).toBeNull();
    expect(figures(host).map((figure) => `${figure.value} ${figure.label}`)).toEqual([
      '8 enviados',
      '6 entregados',
      '1 fallido',
      '1 abierto',
    ]);
    expect(figures(host).map((figure) => !!figure.clickable)).toEqual([false, false, true, true]);
  });

  it('QUI-1338: pressing «fallidos» filters the list and marks the figure', async () => {
    const { host, fixture, emails } = await setup(of(page([item])), { stats: of(stats) });
    expect(figures(host)[2].active).toBeFalse();
    press(fixture, 'failed_or_bounced');
    await settle(fixture);
    expect(figures(host)[2].active).toBeTrue();
    expect(emails.list.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ status: 'failed_or_bounced' }));
  });

  it('r4 H9: with ?customer= and no rows, the chip still names the customer', async () => {
    const { host, customers } = await setup(of(page([])), { customer: '5' });
    expect(customers.getCustomer).toHaveBeenCalledWith(5);
    expect(host.textContent).toContain('Cliente: Carla Ruiz');
  });

  it('r5 H10: each row shows the template and the «Automático» badge with the bot icon', async () => {
    const automatic: CrmEmailListItem = {
      ...item,
      template_key: 'invoice_delivery',
      notice_label: 'Factura electrónica',
    };
    const manual: CrmEmailListItem = {
      ...item,
      id: 3,
      origin: 'direct',
      is_automatic: false,
      template_key: 'Promo de diciembre',
    };
    const { fixture, host } = await setup(of(page([automatic, manual])));
    const view = host.querySelector('app-responsive-data-view') as HTMLElement & {
      columns: TableColumn[];
      cardConfig: ItemListCardConfig;
    };
    const origin = view.columns.find((column) => column.key === 'origin')!;
    expect(origin.template).toBeDefined();

    const cell = (row: CrmEmailListItem) => {
      const ref = origin.template!.createEmbeddedView({ $implicit: row });
      ref.detectChanges();
      const wrapper = document.createElement('div');
      ref.rootNodes.forEach((node) => wrapper.appendChild(node));
      ref.destroy();
      return wrapper;
    };
    const auto = cell(automatic);
    const badge = auto.querySelector('[data-testid="sent-email-automatic"]') as HTMLElement;
    expect(badge.tagName.toLowerCase()).toBe('app-crm-automatic-badge');
    expect(auto.querySelector('[data-testid="sent-email-template"]')?.textContent?.trim()).toBe(
      'Aviso: Factura electrónica',
    );
    const direct = cell(manual);
    expect(direct.querySelector('[data-testid="sent-email-automatic"]')).toBeNull();
    expect(direct.querySelector('[data-testid="sent-email-template"]')?.textContent?.trim()).toBe(
      'Plantilla: Promo de diciembre',
    );

    // Mobile card: same data in its detail grid.
    const details = view.cardConfig.detailKeys ?? [];
    const originField = details.find((field) => field.key === 'origin')!;
    const templateField = details.find((field) => field.key === 'template_key')!;
    expect(originField.transform!(null, automatic)).toBe('Automático · Notificación');
    expect(originField.infoIconTransform!(null, automatic)).toBe('bot');
    expect(originField.infoIconTransform!(null, manual)).toBeUndefined();
    expect(templateField.transform!(null, automatic)).toBe('Aviso: Factura electrónica');
    expect(templateField.transform!(null, { ...manual, template_key: null })).toBe('Sin plantilla');
    fixture.destroy();
  });

  it('r5 H20: the filters survive leaving the tab and coming back', async () => {
    const { fixture, emails } = await setup(of(page([item])));
    press(fixture, 'failed_or_bounced');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.destroy();

    const again = TestBed.createComponent(SentEmailsComponent);
    again.detectChanges();
    await again.whenStable();
    const values = (again.nativeElement.querySelector('app-options-dropdown') as HTMLElement & {
      filterValues: Record<string, unknown>;
    }).filterValues;
    expect(values['status']).toBe('failed_or_bounced');
    expect(emails.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ status: 'failed_or_bounced' }),
    );
    again.destroy();
  });

  async function settle(fixture: ComponentFixture<SentEmailsComponent>) {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  // The stubbed header emits a DOM event, not the action id: call the handler it binds.
  const actions = (fixture: ComponentFixture<SentEmailsComponent>) =>
    fixture.componentInstance as unknown as { onHeaderAction(id: string): void; onPage(page: number): void };

  describe('r6 H11 · Exportar a Excel', () => {
    beforeEach(() => {
      spyOn(window.URL, 'createObjectURL').and.returnValue('blob:correos');
      spyOn(window.URL, 'revokeObjectURL');
      spyOn(HTMLAnchorElement.prototype, 'click');
    });

    it('exports with the filters, the search and the customer of the list, downloads the file and says so', async () => {
      const { fixture, emails, toast } = await setup(of(page([item])), { customer: '5' });
      const component = fixture.componentInstance as unknown as {
        filters: { set(value: unknown): void };
        search: { set(value: string): void };
      };
      component.filters.set({ origin: 'notification', status: 'failed_or_bounced', date_from: '2026-12-01' });
      component.search.set('factura');
      await settle(fixture);
      const blob = new Blob(['xlsx']);
      emails.exportExcel.and.returnValue(of({ blob, filename: 'correos-enviados.xlsx' }));

      actions(fixture).onHeaderAction('export');
      await settle(fixture);

      expect(emails.exportExcel).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({
          origin: 'notification',
          status: 'failed_or_bounced',
          date_from: '2026-12-01',
          q: 'factura',
          customer_id: 5,
        }),
      );
      expect(emails.exportExcel.calls.mostRecent().args[0]).not.toEqual(jasmine.objectContaining({ page: jasmine.anything() }));
      expect(window.URL.createObjectURL).toHaveBeenCalledWith(blob);
      expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Excel descargado');
    });

    it('a failed export shows the API message and downloads nothing', async () => {
      const { fixture, emails, toast } = await setup(of(page([item])));
      emails.exportExcel.and.returnValue(
        throwError(() => ({ status: 422, error: { message: 'Hay demasiados correos para exportar de una vez (máximo 10.000).' } })),
      );

      actions(fixture).onHeaderAction('export');
      await settle(fixture);

      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.success).not.toHaveBeenCalled();
      expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    });

    it('r6 H13: above 10.000 emails «Exportar» is disabled and explains how to narrow it', async () => {
      const { host } = await setup(of({ data: [item], total: SENT_EMAILS_EXPORT_MAX + 1, page: 1, totalPages: 401 }));
      expect(exportAction(host)?.disabled).toBeTrue();
      expect(exportAction(host)?.title).toBe('Hay más de 10.000 correos: acota las fechas o los filtros para exportar');
    });
  });

  it('r6 H11: changing a filter on page 3 goes back to the first page', async () => {
    const { fixture, emails, host } = await setup(of({ data: [item], total: 80, page: 1, totalPages: 4 }));
    expect(host.querySelector('app-pagination')).not.toBeNull();
    actions(fixture).onPage(3);
    await settle(fixture);
    expect(emails.list.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ page: 3 }));

    press(fixture, 'failed_or_bounced');
    await settle(fixture);
    expect(emails.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ page: 1, status: 'failed_or_bounced' }),
    );
  });

  it('r6 H13: the search also survives leaving the tab and coming back', async () => {
    const { fixture, emails } = await setup(of(page([item])));
    (fixture.componentInstance as unknown as { search: { set(value: string): void } }).search.set('factura');
    await settle(fixture);
    fixture.destroy();

    const again = TestBed.createComponent(SentEmailsComponent);
    await settle(again);
    expect(emails.list.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ q: 'factura' }));
    again.destroy();
  });

  it('r6 H8: switching store starts with clean filters and search, never the previous store ones', async () => {
    const { fixture, emails, auth } = await setup(of(page([item])));
    press(fixture, 'failed_or_bounced');
    (fixture.componentInstance as unknown as { search: { set(value: string): void } }).search.set('factura');
    await settle(fixture);
    fixture.destroy();

    auth.userStore.set({ id: 2 });
    const again = TestBed.createComponent(SentEmailsComponent);
    await settle(again);
    const query = emails.list.calls.mostRecent().args[0];
    expect(query.status).toBeUndefined();
    expect(query.q).toBeUndefined();
    again.destroy();
  });

  it('r6 H1: «Abiertos» says it is not measured when another origin than campaigns is selected', async () => {
    const { fixture, host } = await setup(of(page([item])), { stats: of(stats) });
    expect(figures(host)[3].hint).toContain('Solo se mide en campañas');
    (fixture.componentInstance as unknown as { filters: { set(value: unknown): void } }).filters.set({
      origin: 'notification',
    });
    await settle(fixture);
    expect(figures(host)[3]).toEqual(
      jasmine.objectContaining({ value: '—', label: 'abiertos (no se mide)', hint: 'No se mide en este origen' }),
    );
  });

  it('r8 H3: caps pagination at 1000 pages, explains how to narrow filters and never asks past page 1000', async () => {
    const { fixture, host, emails } = await setup(
      of({ data: [item], total: 37_500, page: 1, totalPages: 1500 }),
    );
    const pagination = host.querySelector('app-pagination') as HTMLElement & {
      totalPages: number;
    };
    expect(pagination.totalPages).toBe(SENT_EMAILS_MAX_PAGE);
    const cap = host.querySelector('[data-testid="sent-emails-pages-cap"]') as HTMLElement;
    expect(cap).not.toBeNull();
    expect(cap.textContent).toContain('1.000');

    actions(fixture).onPage(1500);
    await settle(fixture);
    expect(emails.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ page: SENT_EMAILS_MAX_PAGE }),
    );
  });

  it('r8 H3: within 1000 pages no page cap notice is shown', async () => {
    const { host } = await setup(
      of({ data: [item], total: 500, page: 1, totalPages: 20 }),
    );
    expect(host.querySelector('[data-testid="sent-emails-pages-cap"]')).toBeNull();
  });

  const dropdown = (host: HTMLElement) =>
    host.querySelector('app-options-dropdown') as HTMLElement & {
      filterValues: Record<string, unknown>;
      filters: FilterConfig[];
    };

  it('r9 H12: entering from the customer profile drops the filters and search remembered from before', async () => {
    const { host, emails } = await setup(of(page([item])), {
      customer: '5',
      beforeCreate: () => {
        const state = TestBed.inject(CrmInboxFiltersState);
        state.sentEmails.set({ status: 'failed_or_bounced', date_from: '2026-11-01' });
        state.sentEmailsSearch.set('factura');
      },
    });
    const query = emails.list.calls.mostRecent().args[0];
    expect(query).toEqual(jasmine.objectContaining({ customer_id: 5 }));
    expect(query.status).toBeUndefined();
    expect(query.date_from).toBeUndefined();
    expect(query.q).toBeUndefined();
    expect(dropdown(host).filterValues['status']).toBeNull();
    expect(TestBed.inject(CrmInboxFiltersState).sentEmailsSearch()).toBe('');
  });

  it('r9 H12: without a customer in the URL the remembered filters stay', async () => {
    const { emails } = await setup(of(page([item])), {
      beforeCreate: () => TestBed.inject(CrmInboxFiltersState).sentEmails.set({ status: 'failed_or_bounced' }),
    });
    expect(emails.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ status: 'failed_or_bounced' }),
    );
  });

  it('r9 H10: Filtros reopens with the date preset applied, and the API never receives it', async () => {
    const { fixture, host, emails } = await setup(of(page([item])));
    const component = fixture.componentInstance as unknown as { filters: { set(value: unknown): void } };
    component.filters.set({ date_from: '2026-11-01', date_to: '2026-11-30', date_preset: 'lastMonth' });
    await settle(fixture);
    expect(dropdown(host).filterValues).toEqual(
      jasmine.objectContaining({ date_from: '2026-11-01', date_to: '2026-11-30', date_preset: 'lastMonth' }),
    );
    const query = emails.list.calls.mostRecent().args[0];
    expect(query).toEqual(jasmine.objectContaining({ date_from: '2026-11-01', date_to: '2026-11-30' }));
    expect(Object.keys(query)).not.toContain('date_preset');
  });

  it('r9 H10 H11: without a date filter the preset is empty; the date filter uses the store timezone', async () => {
    const { host } = await setup(of(page([item])));
    expect(dropdown(host).filterValues['date_preset']).toBeNull();
    const date = dropdown(host).filters.find((config) => config.type === 'date-range')!;
    expect(date.timezone).toBe('America/Bogota');
    expect(date.emptyWhenUnset).toBeTrue();
    expect(date.presetKey).toBe('date_preset');
  });

  it('r9 N6: with another origin than campaigns «Abiertos» is not clickable and never filters', async () => {
    const { fixture, host, emails } = await setup(of(page([item])));
    const component = fixture.componentInstance as unknown as { filters: { set(value: unknown): void } };
    component.filters.set({ origin: 'notification' });
    await settle(fixture);
    expect(figures(host)[3].clickable).toBeFalse();
    press(fixture, 'opened');
    await settle(fixture);
    expect(emails.list.calls.mostRecent().args[0].status).toBeUndefined();

    component.filters.set({ origin: 'campaign' });
    await settle(fixture);
    expect(figures(host)[3].clickable).toBeTrue();
    press(fixture, 'opened');
    await settle(fixture);
    expect(emails.list.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ status: 'read' }));
  });
});

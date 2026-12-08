import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CrmEmailsService } from '../inbox/crm-emails.service';
import { CrmEmailListItem, CrmEmailsPage } from '../inbox/crm-inbox.interface';
import { SentEmailsComponent } from './sent-emails.component';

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
    resent_from_message_id: null,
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

  async function setup(list: ReturnType<CrmEmailsService['list']>) {
    const emails = {
      list: jasmine.createSpy('list').and.returnValue(list),
      stats: jasmine.createSpy('stats').and.returnValue(of(null)),
      exportExcel: jasmine.createSpy('exportExcel'),
    };
    TestBed.configureTestingModule({
      imports: [SentEmailsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmEmailsService, useValue: emails },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true), navigateByUrl: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({})), snapshot: { queryParamMap: convertToParamMap({}) } },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => true, isOwner: () => true } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    // Shared building blocks are stubs: their inputs land as DOM properties.
    TestBed.overrideComponent(SentEmailsComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture: ComponentFixture<SentEmailsComponent> = TestBed.createComponent(SentEmailsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, emails, host: fixture.nativeElement as HTMLElement };
  }

  const exportAction = (host: HTMLElement) =>
    ((host.querySelector('app-sticky-header') as HTMLElement & { actions: StickyHeaderActionButton[] }).actions ?? []).find(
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
});

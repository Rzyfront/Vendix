import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { BankNotice, PaymentCenterItem } from '../interfaces/payment-center.interface';
import { PaymentActionsService } from '../services/payment-actions.service';
import { PaymentAssistantService } from '../services/payment-assistant.service';
import { PaymentCenterService } from '../services/payment-center.service';
import { PaymentExportService } from '../services/payment-export.service';
import { backRouteFromState } from './payment-detail-page/payment-detail-page.component';
import { noticeFiltersFromValues, PaymentNoticesPageComponent } from './payment-notices-page/payment-notices-page.component';
import { PaymentsListPageComponent } from './payments-list-page/payments-list-page.component';
import { PaymentsQueuePageComponent } from './payments-queue-page/payments-queue-page.component';

const row = (overrides: Partial<PaymentCenterItem> = {}): PaymentCenterItem =>
  ({
    ref: 'order_payment:10',
    source_type: 'order_payment',
    source_id: 10,
    amount: 1000,
    validation_state: 'pending',
    customer: { id: 1, name: 'Ana' },
    match: { notice_id: 4, payment_ref: 'order_payment:10', score: 92, band: 'verified', explanation: 'Valor exacto', ambiguous: false, trusted: true },
    ...overrides,
  }) as PaymentCenterItem;

function providers(api: jasmine.SpyObj<PaymentCenterService>, router: jasmine.SpyObj<Router>, held: unknown[] = []) {
  return [
    { provide: PaymentAssistantService, useValue: { heldNotices: () => of(held) } },
    { provide: PaymentCenterService, useValue: api },
    { provide: Router, useValue: router },
    { provide: PaymentActionsService, useValue: jasmine.createSpyObj('PaymentActionsService', ['validate', 'reject', 'ticketAfterValidate', 'recoverLostValidation']) },
    { provide: PaymentExportService, useValue: jasmine.createSpyObj('PaymentExportService', ['export']) },
    { provide: DialogService, useValue: jasmine.createSpyObj('DialogService', ['confirm']) },
    { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']) },
    { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
    { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
    { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
  ];
}

function apiWith(assistantOn: boolean) {
  const api = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', [
    'list',
    'queue',
    'summary',
    'bankAccounts',
    'assistantEnabled',
    'validate',
  ]);
  const page = { data: [row()], total: 1, page: 1, limit: 20, totalPages: 1 };
  api.list.and.returnValue(of(page));
  api.queue.and.returnValue(of(page));
  api.summary.and.returnValue(of({ total_received: { amount: 0, count: 0 }, pending_validation: { amount: 0, count: 0 }, validated_today: { amount: 0, count: 0 }, rejected: { count: 0 } }));
  api.bankAccounts.and.returnValue(of([]));
  api.assistantEnabled.and.returnValue(of(assistantOn));
  return api;
}

describe('Pagos · páginas con el asistente apagado o encendido (R2 P2-1)', () => {
  let router: jasmine.SpyObj<Router>;
  let heldLink: HTMLElement | null;

  beforeEach(() => {
    router = jasmine.createSpyObj<Router>('Router', ['navigate', 'navigateByUrl']);
  });

  function queue(assistantOn: boolean, held: unknown[] = []) {
    const api = apiWith(assistantOn);
    TestBed.configureTestingModule({ imports: [PaymentsQueuePageComponent], providers: providers(api, router, held) }).overrideComponent(
      PaymentsQueuePageComponent,
      { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } },
    );
    const fixture = TestBed.createComponent(PaymentsQueuePageComponent);
    fixture.detectChanges();
    heldLink = fixture.nativeElement.querySelector('[data-testid="held-link"]');
    return fixture.componentInstance;
  }

  function list(assistantOn: boolean) {
    const api = apiWith(assistantOn);
    TestBed.configureTestingModule({ imports: [PaymentsListPageComponent], providers: providers(api, router) }).overrideComponent(
      PaymentsListPageComponent,
      { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } },
    );
    const fixture = TestBed.createComponent(PaymentsListPageComponent);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('queue with the assistant off: no «Asistente» column, no badge and nothing to batch', () => {
    const page = queue(false);
    expect(page.columns().map((c) => c.key)).not.toContain('match');
    expect(page.cardConfig().badgeKey).toBeUndefined();
    expect(page.verified()).toEqual([]);
  });

  it('el lote pide el ticket de cada pago verificado', async () => {
    const page = queue(true);
    const api = TestBed.inject(PaymentCenterService) as jasmine.SpyObj<PaymentCenterService>;
    api.validate.and.returnValue(of({ payment_ref: 'order_payment:10', status: 'validated', notice_id: 4, score: 92, explanation: null, warning: null }));
    (TestBed.inject(DialogService) as jasmine.SpyObj<DialogService>).confirm.and.resolveTo(true);
    await page.validateVerified();
    expect(TestBed.inject(PaymentActionsService).ticketAfterValidate)
      .toHaveBeenCalledOnceWith(row(), jasmine.objectContaining({ status: 'validated' }));
  });

  it('si el lote pierde una respuesta, revisa ese pago desde que se pidió', async () => {
    const page = queue(true);
    const lost = { status: 0 };
    const api = TestBed.inject(PaymentCenterService) as jasmine.SpyObj<PaymentCenterService>;
    api.validate.and.returnValue(throwError(() => lost));
    (TestBed.inject(DialogService) as jasmine.SpyObj<DialogService>).confirm.and.resolveTo(true);
    await page.validateVerified();
    expect(TestBed.inject(PaymentActionsService).recoverLostValidation)
      .toHaveBeenCalledOnceWith(row(), lost, jasmine.any(Number));
  });

  it('queue with the assistant on: column, badge and verified rows for the batch', () => {
    const page = queue(true);
    expect(page.columns().map((c) => c.key)).toContain('match');
    expect(page.cardConfig().badgeKey).toBe('match');
    expect(page.verified().length).toBe(1);
  });

  it('queue links to the inbox when a notice waits for its store, and shows nothing otherwise (QUI-1467)', () => {
    queue(true);
    expect(heldLink).toBeNull();
    TestBed.resetTestingModule();
    queue(true, [{ id: 4 }, { id: 5 }]);
    expect(heldLink?.textContent).toContain('2 avisos esperan que digas de qué tienda es');
    expect(heldLink?.getAttribute('routerLink')).toBe('/admin/payments/notices');
  });

  it('queue says «Sin resultados» while searching instead of «Todo al día»', () => {
    const page = queue(false);
    expect(page.hasSearch()).toBeFalse();
    page.onSearch('ana');
    expect(page.hasSearch()).toBeTrue();
  });

  it('list hides the «Asistente» column and card detail with the assistant off', () => {
    const off = list(false);
    expect(off.columns().map((c) => c.key)).not.toContain('match');
    expect((off.cardConfig().detailKeys ?? []).map((k) => k.key)).not.toContain('match');
  });

  it('list shows the «Asistente» column with the assistant on', () => {
    const on = list(true);
    expect(on.columns().map((c) => c.key)).toContain('match');
  });

  it('list reopens with the filters of the URL and drops a bank account that no longer exists (QUI-1331)', () => {
    const api = apiWith(false);
    const queryParams = { search: 'ana', state: 'succeeded', date_from: '2026-12-01T08:00', bank_account_id: '99', page: '3' };
    Object.assign(router, { routerState: { snapshot: { root: { queryParams } } } });
    TestBed.configureTestingModule({ imports: [PaymentsListPageComponent], providers: providers(api, router) }).overrideComponent(
      PaymentsListPageComponent,
      { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } },
    );
    const fixture = TestBed.createComponent(PaymentsListPageComponent);
    fixture.detectChanges();

    expect(api.list.calls.first().args[0]).toEqual(
      jasmine.objectContaining({ search: 'ana', state: ['succeeded', 'captured'], date_from: '2026-12-01T08:00', page: 3 }),
    );
    expect(api.list.calls.mostRecent().args[0]?.bank_account_id ?? []).toEqual([]);
    expect(router.navigate.calls.mostRecent().args[1]?.queryParams).toEqual(
      jasmine.objectContaining({ search: 'ana', state: ['succeeded'], bank_account_id: null }),
    );
  });

  it('opening a payment from the queue remembers the tab for «Volver»', () => {
    const page = queue(true);
    page.open(row());
    expect(router.navigate).toHaveBeenCalledWith(['/admin/payments/detail', 'order_payment:10'], {
      state: { from: '/admin/payments/queue' },
    });
  });
});

describe('Pagos · volver desde el detalle (R2 P3-6)', () => {
  it('returns to the tab it came from, and to the list for anything else', () => {
    expect(backRouteFromState({ from: '/admin/payments/queue' })).toBe('/admin/payments/queue');
    expect(backRouteFromState({ from: '/admin/payments/notices' })).toBe('/admin/payments/notices');
    expect(backRouteFromState({ from: 'https://evil.example' })).toBe('/admin/payments/list');
    expect(backRouteFromState(null)).toBe('/admin/payments/list');
  });
});

describe('Pagos · bandeja con avisos «Sin leer / revisar» y original (E14, D18 del PR1)', () => {
  const partial: BankNotice = {
    id: 7,
    status: 'unassigned',
    received_at: '2026-12-08T15:00:00.000Z',
    bank: 'bancolombia',
    amount: 50000,
    occurred_at: '2026-12-08T14:58:00.000Z',
    review: { needed: true, label: 'Sin leer / revisar', reason: 'No se pudo leer la cuenta de destino con seguridad' },
    raw: { available: true, expires_at: '2027-03-08T15:00:00.000Z' },
  };

  function inbox(canValidate: boolean, queryParams: Record<string, unknown> = {}) {
    const api = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['notices', 'noticeRaw']);
    api.notices.and.returnValue(of({ data: [partial], total: 1, page: 1, limit: 20, totalPages: 1 }));
    api.noticeRaw.and.returnValue(throwError(() => ({ status: 410 })));
    const router = jasmine.createSpyObj<Router>('Router', ['navigate'], {
      routerState: { snapshot: { root: { queryParams } } } as never,
    });
    const base = providers(api as never, router).filter((p) => p.provide !== AuthFacade);
    TestBed.configureTestingModule({
      imports: [PaymentNoticesPageComponent],
      providers: [...base, { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => canValidate } }],
    }).overrideComponent(PaymentNoticesPageComponent, { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(PaymentNoticesPageComponent);
    fixture.detectChanges();
    return { page: fixture.componentInstance, api, router, toast: TestBed.inject(ToastService) as jasmine.SpyObj<ToastService> };
  }

  it('«Sin leer / revisar» in the status filter travels as needs_review, apart from the statuses', () => {
    expect(noticeFiltersFromValues({ status: ['untrusted', 'needs_review'] })).toEqual({
      status: ['untrusted'],
      needs_review: true,
      date_from: undefined,
      date_to: undefined,
    });
    expect(noticeFiltersFromValues({ status: [] }).needs_review).toBeUndefined();
  });

  it('conserva estado, fechas, búsqueda y página al volver del pago', () => {
    const { page, api, router } = inbox(true, {
      status: ['untrusted', 'needs_review'],
      date_from: '2026-12-01T08:00',
      search: 'ana',
      page: '2',
    });
    expect(api.notices).toHaveBeenCalledOnceWith({
      status: ['untrusted'],
      needs_review: true,
      date_from: '2026-12-01T08:00',
      date_to: undefined,
      search: 'ana',
      page: 2,
      limit: 20,
    });
    expect(page.initialSearch).toBe('ana');

    page.onFilterChange({ status: ['needs_review'] });
    expect(router.navigate.calls.mostRecent().args[1]?.queryParams).toEqual({
      search: 'ana',
      status: ['needs_review'],
      date_from: null,
      date_to: null,
      page: null,
    });
  });

  it('a partially read notice shows its label and reason and can still be linked by hand', () => {
    const { page } = inbox(true);
    expect(page.rows()[0].display_status).toBe('Sin leer / revisar');
    expect(page.usageText(partial)).toBe('No se pudo leer la cuenta de destino con seguridad: revisa el aviso y enlázalo a mano');
    const link = page.actions.find((a) => a.label === 'Enlazar a un pago')!;
    expect(link.show!(partial)).toBeTrue();
  });

  it('a notice set aside until someone says its store does not claim to be counted already (QUI-1467)', () => {
    const { page } = inbox(true);
    const copy = { ...partial, status: 'discarded', trust: { reason: 'duplicate_source' }, duplicate_of_notice_id: null } as BankNotice;
    expect(page.usageText(copy)).toContain('no se usa mientras no se diga de cuál es');
    expect(page.usageText({ ...copy, duplicate_of_notice_id: 5 })).toContain('cuenta una sola vez');
  });

  it('«Descargar original» shows only with permission to validate and while the original exists', () => {
    const { page } = inbox(true);
    const download = page.actions.find((a) => a.label === 'Descargar original')!;
    expect(download.show!(partial)).toBeTrue();
    expect(download.show!({ ...partial, raw: { available: false, expires_at: null } })).toBeFalse();
    TestBed.resetTestingModule();
    const readOnly = inbox(false).page;
    expect(readOnly.actions.find((a) => a.label === 'Descargar original')!.show!(partial)).toBeFalse();
  });

  it('a failed download tells the person and frees the actions', () => {
    const { page, api, toast } = inbox(true);
    page.downloadRaw(partial);
    expect(api.noticeRaw).toHaveBeenCalledWith(7);
    expect(toast.error).toHaveBeenCalled();
    expect(page.working()).toBeFalse();
  });

  it('the needs_review filter counts as an active filter for the empty state', () => {
    const { page } = inbox(true);
    page.onFilterChange({ status: ['needs_review'] });
    expect(page.filters().needs_review).toBeTrue();
    expect(page.hasActiveFilters()).toBeTrue();
  });
});

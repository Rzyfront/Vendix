import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { PaymentCenterItem } from '../interfaces/payment-center.interface';
import { PaymentActionsService } from '../services/payment-actions.service';
import { PaymentCenterService } from '../services/payment-center.service';
import { PaymentExportService } from '../services/payment-export.service';
import { backRouteFromState } from './payment-detail-page/payment-detail-page.component';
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

function providers(api: jasmine.SpyObj<PaymentCenterService>, router: jasmine.SpyObj<Router>) {
  return [
    { provide: PaymentCenterService, useValue: api },
    { provide: Router, useValue: router },
    { provide: PaymentActionsService, useValue: jasmine.createSpyObj('PaymentActionsService', ['validate', 'reject']) },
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

  beforeEach(() => {
    router = jasmine.createSpyObj<Router>('Router', ['navigate', 'navigateByUrl']);
  });

  function queue(assistantOn: boolean) {
    const api = apiWith(assistantOn);
    TestBed.configureTestingModule({ imports: [PaymentsQueuePageComponent], providers: providers(api, router) }).overrideComponent(
      PaymentsQueuePageComponent,
      { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } },
    );
    const fixture = TestBed.createComponent(PaymentsQueuePageComponent);
    fixture.detectChanges();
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

  it('queue with the assistant on: column, badge and verified rows for the batch', () => {
    const page = queue(true);
    expect(page.columns().map((c) => c.key)).toContain('match');
    expect(page.cardConfig().badgeKey).toBe('match');
    expect(page.verified().length).toBe(1);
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

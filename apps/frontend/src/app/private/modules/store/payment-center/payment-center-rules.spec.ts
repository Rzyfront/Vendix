import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { NoticeCandidate, PaymentCenterItem, orderStateLabel, rowNoticeId } from './interfaces/payment-center.interface';
import { paymentFiltersFromValues } from './pages/payments-list-page/payments-list-page.component';
import { isBatchValidatable } from './pages/payments-queue-page/payments-queue-page.component';
import { refLabel } from './pages/payment-notices-page/payment-notices-page.component';
import { EXPORT_MAX_ROWS, PaymentExportService } from './services/payment-export.service';
import { PaymentCenterService } from './services/payment-center.service';
import { listMatchText } from './utils/payment-center-view.util';

const candidate = (overrides: Partial<NoticeCandidate> = {}): NoticeCandidate => ({
  notice_id: 4,
  payment_ref: 'order_payment:10',
  score: 90,
  band: 'verified',
  explanation: 'Valor exacto',
  ambiguous: false,
  trusted: true,
  ...overrides,
});

const item = (overrides: Partial<PaymentCenterItem> = {}): PaymentCenterItem =>
  ({
    ref: 'order_payment:10',
    source_type: 'order_payment',
    source_id: 10,
    amount: 1000,
    validation_state: 'pending',
    match: null,
    ...overrides,
  }) as PaymentCenterItem;

describe('Pagos · filtros del listado (E9)', () => {
  it('maps amount ranges, receipt, numeric accounts and sort', () => {
    const f = paymentFiltersFromValues({
      amount_range: '100k_500k',
      has_receipt: 'false',
      bank_account_id: ['3', '7'],
      sort: 'amount_desc',
      date_from: '2026-12-01',
    });
    expect(f).toEqual(
      jasmine.objectContaining({
        amount_min: 100_000.01,
        amount_max: 500_000,
        has_receipt: false,
        bank_account_id: [3, 7],
        sort_by: 'amount',
        sort_order: 'desc',
        date_from: '2026-12-01',
      }),
    );
  });

  it('defaults: no range, any receipt, most recent first, empty lists omitted', () => {
    const f = paymentFiltersFromValues({ state: [], amount_range: '' });
    expect(f.amount_min).toBeNull();
    expect(f.amount_max).toBeNull();
    expect(f.has_receipt).toBeNull();
    expect(f.state).toBeUndefined();
    expect(f.sort_by).toBe('created_at');
    expect(f.sort_order).toBe('desc');
    expect(paymentFiltersFromValues({ amount_range: 'over_2m' })).toEqual(
      jasmine.objectContaining({ amount_min: 2_000_000.01, amount_max: null }),
    );
  });

  it('range borders are exclusive at the bottom: $100.000 belongs only to «Hasta $100.000»', () => {
    const inRange = (key: string, amount: number) => {
      const f = paymentFiltersFromValues({ amount_range: key });
      return (f.amount_min == null || amount >= f.amount_min) && (f.amount_max == null || amount <= f.amount_max);
    };
    const keys = ['up_to_100k', '100k_500k', '500k_2m', 'over_2m'];
    for (const amount of [100_000, 500_000, 2_000_000, 100_000.01]) {
      expect(keys.filter((k) => inRange(k, amount)).length).withContext(String(amount)).toBe(1);
    }
  });

  it('«Pagado» also sends captured', () => {
    expect(paymentFiltersFromValues({ state: ['succeeded'] }).state).toEqual(['succeeded', 'captured']);
    expect(paymentFiltersFromValues({ state: ['pending'] }).state).toEqual(['pending']);
  });
});

describe('Pagos · reglas de la cola (ticket 10, P2-2)', () => {
  it('batch only takes verified, unambiguous and trusted suggestions', () => {
    expect(isBatchValidatable(item({ match: candidate() }))).toBeTrue();
    expect(isBatchValidatable(item({ match: candidate({ band: 'review' }) }))).toBeFalse();
    expect(isBatchValidatable(item({ match: candidate({ ambiguous: true }) }))).toBeFalse();
    expect(isBatchValidatable(item({ match: candidate({ trusted: false }) }))).toBeFalse();
    expect(isBatchValidatable(item({ match: null }))).toBeFalse();
  });

  it('a row uses its notice only for a non-ambiguous Verificado or Revisar suggestion', () => {
    expect(rowNoticeId(candidate())).toBe(4);
    expect(rowNoticeId(candidate({ band: 'review' }))).toBe(4);
    expect(rowNoticeId(candidate({ band: 'alert' }))).toBeUndefined();
    expect(rowNoticeId(candidate({ band: 'no_match' }))).toBeUndefined();
    expect(rowNoticeId(candidate({ ambiguous: true }))).toBeUndefined();
    expect(rowNoticeId(null)).toBeUndefined();
  });
});

describe('Pagos · textos', () => {
  it('assistant column of the list shows the band only on pending rows', () => {
    expect(listMatchText(item({ match: candidate() }))).toBe('Verificado · 90');
    expect(listMatchText(item({ match: null }))).toBe('Sin aviso');
    expect(listMatchText(item({ validation_state: 'validated', match: null }))).toBe('—');
  });

  it('order states in Spanish and notice usage labels', () => {
    expect(orderStateLabel('created')).toBe('Creada');
    expect(orderStateLabel('pending_payment')).toBe('Pago pendiente');
    expect(orderStateLabel(null)).toBe('');
    expect(refLabel('payment_request:9')).toBe('anticipo #9');
    expect(refLabel('order_payment:12')).toBe('#12 de una orden');
  });
});

describe('PaymentExportService (E4)', () => {
  function setup(total: number) {
    const api = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['list']);
    api.list.and.callFake((filters) => {
      const start = (filters.page - 1) * filters.limit;
      const count = Math.max(0, Math.min(filters.limit, total - start));
      const data = Array.from({ length: count }, (_, i) => item({ ref: `order_payment:${start + i}` }));
      return of({ data, total, page: filters.page, limit: filters.limit, totalPages: Math.ceil(total / filters.limit) });
    });
    TestBed.configureTestingModule({
      providers: [
        { provide: PaymentCenterService, useValue: api },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    const service = TestBed.inject(PaymentExportService);
    const write = spyOn(service as unknown as { write: (rows: PaymentCenterItem[]) => Promise<void> }, 'write').and.resolveTo();
    return { service, api, write };
  }

  it('walks the pages with the applied filters, 100 rows each', async () => {
    const { service, api, write } = setup(250);
    const result = await service.export({ page: 3, limit: 20, state: ['pending'] });
    expect(result).toEqual({ rows: 250, truncated: false });
    expect(api.list.calls.allArgs().map(([f]) => [f.page, f.limit, f.state, f.include_match])).toEqual([
      [1, 100, ['pending'], false],
      [2, 100, ['pending'], false],
      [3, 100, ['pending'], false],
    ]);
    expect(write.calls.mostRecent().args[0].length).toBe(250);
  });

  it(`stops at ${EXPORT_MAX_ROWS} rows and says it was cut`, async () => {
    const { service, api } = setup(EXPORT_MAX_ROWS + 300);
    const result = await service.export({ page: 1, limit: 20 });
    expect(result).toEqual({ rows: EXPORT_MAX_ROWS, truncated: true });
    expect(api.list.calls.count()).toBe(EXPORT_MAX_ROWS / 100);
  });

  it('sheet rows carry the amount as a number and the labels in Spanish', () => {
    const { service } = setup(0);
    const [row] = service.toSheetRows([item({ amount: 1500, has_receipt: true, state: 'succeeded' } as Partial<PaymentCenterItem>)]);
    expect(row['Valor']).toBe(1500);
    expect(row['Comprobante']).toBe('Sí');
    expect(row['Verificación']).toBe('Por verificar');
  });
});

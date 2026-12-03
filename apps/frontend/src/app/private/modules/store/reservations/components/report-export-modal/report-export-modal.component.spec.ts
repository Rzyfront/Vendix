import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { ReportExportModalComponent } from './report-export-modal.component';
import { ReservationsService } from '../../services/reservations.service';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';

/** QUI-975 — export modal: default range (H1), no double request (H4), status placeholder (H5). */
describe('ReportExportModalComponent (QUI-975)', () => {
  let exportBookingsReport: jasmine.Spy;
  let pending: Subject<unknown>;

  const create = (defaults: { from?: string; to?: string } = {}) => {
    pending = new Subject<unknown>();
    exportBookingsReport = jasmine
      .createSpy('exportBookingsReport')
      .and.returnValue(pending.asObservable());
    TestBed.configureTestingModule({
      imports: [ReportExportModalComponent],
      providers: [
        // `app-input` injects the currency formatter (HttpClient + NgRx store).
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
          },
        },
        {
          provide: ReservationsService,
          useValue: {
            exportBookingsReport,
            getProviders: () => of([]),
            getBookableServices: () => of([]),
          },
        },
        {
          provide: ToastService,
          useValue: { error: () => undefined, success: () => undefined },
        },
      ],
    });
    const fixture = TestBed.createComponent(ReportExportModalComponent);
    if (defaults.from !== undefined) {
      fixture.componentRef.setInput('defaultDateFrom', defaults.from);
    }
    if (defaults.to !== undefined) {
      fixture.componentRef.setInput('defaultDateTo', defaults.to);
    }
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    TestBed.tick();
    return fixture;
  };

  it('opens with the range the parent passes (the visible calendar week) (H1)', () => {
    const c = create({ from: '2026-11-16', to: '2026-11-22' }).componentInstance;

    expect(c.dateFrom()).toBe('2026-11-16');
    expect(c.dateTo()).toBe('2026-11-22');
  });

  it('falls back to today when the parent passes an empty range (list without filters) (H1)', () => {
    const c = create({ from: '', to: '' }).componentInstance;
    const today = toLocalDateString(new Date());

    expect(c.dateFrom()).toBe(today);
    expect(c.dateTo()).toBe(today);
  });

  it('sends a single request when Descargar is clicked twice in the same frame (H4)', () => {
    const c = create({ from: '2026-11-16', to: '2026-11-22' }).componentInstance;

    c.onDownload();
    c.onDownload();

    expect(exportBookingsReport).toHaveBeenCalledTimes(1);
    expect(c.exporting()).toBeTrue();
  });

  it('allows a new download once the previous one finished (H4)', () => {
    const c = create({ from: '2026-11-16', to: '2026-11-22' }).componentInstance;

    c.onDownload();
    pending.error({ error: '' });
    c.onDownload();

    expect(exportBookingsReport).toHaveBeenCalledTimes(2);
  });

  it('shows «Todos los estados» in Estado on open and sends no status (H5)', async () => {
    const fixture = create({ from: '2026-11-16', to: '2026-11-22' });
    const c = fixture.componentInstance;
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(c.status()).toBeNull();
    const roots: ParentNode[] = [fixture.nativeElement, document.body];
    const statusSelect = roots
      .flatMap((root) => Array.from(root.querySelectorAll('select')))
      .find((el) =>
        Array.from(el.options).some((o) => o.textContent?.trim() === 'Pendiente'),
      );
    expect(statusSelect).toBeDefined();
    expect(statusSelect!.selectedIndex).toBeGreaterThanOrEqual(0);
    expect(statusSelect!.options[statusSelect!.selectedIndex].textContent?.trim()).toBe(
      'Todos los estados',
    );

    c.onDownload();

    const params = exportBookingsReport.calls.mostRecent().args[0];
    expect(params.status).toBeUndefined();
    expect(params.date_from).toBe('2026-11-16');
    expect(params.date_to).toBe('2026-11-22');
  });
});

import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';

import { ToastService } from '../components/toast/toast.service';
import { reportFileName } from '../utils/report-file-name.util';
import { storeToday } from '../utils/date.util';
import { ReportDownloadService } from './report-download.service';
import { STORE_TIMEZONE } from './store-timezone.token';

const TZ = 'America/Bogota';
const RANGE = { start_date: '2026-12-01T08:00', end_date: '2026-12-12T18:30' };

describe('ReportDownloadService (QUI-1354)', () => {
  let service: ReportDownloadService;
  let toast: jasmine.SpyObj<ToastService>;
  let names: string[];

  beforeEach(() => {
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: toast },
        { provide: STORE_TIMEZONE, useValue: () => TZ },
      ],
    });
    service = TestBed.inject(ReportDownloadService);
    names = [];
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
  });

  it('nombra el archivo con el reporte y el rango con hora', () => {
    service.download(of(new Blob(['x'])), { base: 'ventas_por_producto', range: RANGE }, signal(false));
    expect(names).toEqual(['ventas_por_producto_2026-12-01_0800_a_2026-12-12_1830.xlsx']);
    expect(toast.success).toHaveBeenCalledOnceWith('Reporte descargado');
  });

  it('sin datos avisa y no descarga nada', async () => {
    const busy = signal(false);
    const body = new Blob([JSON.stringify({ error_code: 'REPORT_EXPORT_EMPTY' })], {
      type: 'application/json',
    });
    service.download(throwError(() => ({ status: 422, error: body })), { base: 'x' }, busy);
    expect(busy()).toBeTrue();
    // Leer el cuerpo del error es asíncrono: se espera el resultado, no un tiempo fijo.
    while (busy()) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(toast.warning).toHaveBeenCalledOnceWith(
      'No hay datos para descargar con los filtros seleccionados.',
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(names).toEqual([]);
    expect(busy()).toBeFalse();
  });

  it('un segundo toque mientras descarga no pide otro archivo', () => {
    const busy = signal(false);
    const first = new Subject<Blob>();
    const second = new Subject<Blob>();
    service.download(first, { base: 'x', range: RANGE }, busy);
    service.download(second, { base: 'x', range: RANGE }, busy);
    expect(second.observed).toBeFalse();
    first.next(new Blob(['x']));
    expect(names.length).toBe(1);
    expect(busy()).toBeFalse();
  });
});

describe('reportFileName', () => {
  it('un solo día no se repite; los reportes por día omiten la hora', () => {
    expect(reportFileName('a', { start_date: '2026-12-01', end_date: '2026-12-01' })).toBe('a_2026-12-01');
    expect(reportFileName('a', RANGE, { dayOnly: true })).toBe('a_2026-12-01_a_2026-12-12');
  });

  it('sin rango usa el día de hoy en la tienda', () => {
    expect(reportFileName('a', undefined, { timezone: TZ })).toBe(`a_${storeToday(TZ)}`);
  });
});

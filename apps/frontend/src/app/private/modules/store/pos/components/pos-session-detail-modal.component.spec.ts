import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { PosSessionDetailModalComponent } from './pos-session-detail-modal.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreSettingsService } from '../../settings/general/services/store-settings.service';

/**
 * QUI-1171 (ronda 1): con arqueo ciego, «Detalle de caja» de una sesión
 * abierta no debe dejar deducir el esperado antes del conteo (ventas,
 * reembolsos, movimientos ni el reporte con «Debe tener»).
 */
describe('PosSessionDetailModalComponent — arqueo ciego (QUI-1171)', () => {
  const pos = signal<unknown>(null);
  let getMovements: jasmine.Spy;
  let getCloseReport: jasmine.Spy;
  let getSettings: jasmine.Spy;

  const movements = [
    { id: 1, type: 'sale', amount: 987654, created_at: '2026-12-06T10:00:00Z', payment_method: 'cash' },
  ];

  const render = async (posSettings: unknown, status: string) => {
    pos.set(posSettings);
    getMovements = jasmine.createSpy('getMovements').and.returnValue(of(movements));
    // Sin reporte: el componente muestra el estado vacío y el test no depende
    // del reporte consolidado.
    getCloseReport = jasmine.createSpy('getCloseReport').and.returnValue(of(null));
    getSettings = jasmine.createSpy('getSettings').and.returnValue(of({}));
    await TestBed.configureTestingModule({
      imports: [PosSessionDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$ ${v}` },
        },
        { provide: PosCashRegisterService, useValue: { getMovements, getCloseReport } },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: StoreSettingsService, useValue: { getSettings } },
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosSessionDetailModalComponent);
    fixture.componentRef.setInput('session', { id: 7, status, opening_amount: 10000 });
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    host = fixture.nativeElement as HTMLElement;
    return fixture;
  };

  let host: HTMLElement;
  const pageText = () => host.textContent ?? '';

  it('sesión abierta con el ajuste apagado: sin cifras ni llamadas al reporte', async () => {
    const fixture = await render({ cash_register: { show_expected_cash_on_close: false } }, 'open');
    expect(host.querySelector('[data-testid="blind-count-detail-notice"]')).not.toBeNull();
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    expect(pageText()).not.toContain('987');
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(getSettings).toHaveBeenCalledWith({ forceRefresh: true });
    fixture.destroy();
  });

  it('sesión cerrada con el ajuste apagado: muestra el detalle completo', async () => {
    const fixture = await render({ cash_register: { show_expected_cash_on_close: false } }, 'closed');
    expect(host.querySelector('[data-testid="blind-count-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('987');
    expect(getMovements).toHaveBeenCalled();
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });

  it('sesión abierta sin el ajuste (tienda actual): muestra el detalle como hoy', async () => {
    const fixture = await render({ cash_register: { enabled: true } }, 'open');
    expect(host.querySelector('[data-testid="blind-count-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('987');
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });
});

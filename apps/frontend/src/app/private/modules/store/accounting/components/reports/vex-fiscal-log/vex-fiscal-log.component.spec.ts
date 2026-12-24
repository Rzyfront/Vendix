import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { ReportExportService } from '../../../../reports/services/report-export.service';
import { VEX_FISCAL_LOG_COPY, VexFiscalLogComponent } from './vex-fiscal-log.component';

/** FV0 · TV0.7: Registro de Vex con filtros y «Descargar Excel». */
describe('VexFiscalLogComponent (TV0.7)', () => {
  let http: HttpTestingController;
  const exporter = { downloadBlob: jasmine.createSpy('downloadBlob') };

  const page = {
    items: [
      {
        occurred_at: '2026-12-03T15:00:00Z',
        user_name: 'Laura Gómez',
        module_label: 'Contabilidad',
        action_label: 'Anular asiento',
        subject: 'Asiento AS-000123',
        responsibility_label: 'Contable',
        kind_label: 'Aplicar',
        before: 'Estado: Contabilizado',
        after: 'Estado: Anulado',
        fiscal_entity: 'Tienda Centro',
        fiscal_scope_label: 'La tienda',
      },
    ],
    total: 1,
    page: 1,
    limit: 100,
    options: {
      modules: [{ value: 'accounting', label: 'Contabilidad' }],
      users: [{ value: 3, label: 'Laura Gómez' }],
    },
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [VexFiscalLogComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: ReportExportService, useValue: exporter },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    })
      .overrideComponent(VexFiscalLogComponent, { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } })
      .compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('carga el registro y muestra el total legible', async () => {
    const fixture = TestBed.createComponent(VexFiscalLogComponent);
    http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log')).flush({ data: page });
    fixture.detectChanges();
    await fixture.whenStable();
    const c = fixture.componentInstance;
    expect(c.items().length).toBe(1);
    expect(c.userOptions()).toEqual([{ value: 3, label: 'Laura Gómez' }]);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(VEX_FISCAL_LOG_COPY.total(1));
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(VEX_FISCAL_LOG_COPY.title);
  });

  it('consulta con los filtros de módulo, usuario y fecha', () => {
    const fixture = TestBed.createComponent(VexFiscalLogComponent);
    http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log')).flush({ data: page });
    const c = fixture.componentInstance;
    c.module.set('payroll');
    c.userId.set(3);
    c.dateFrom.set('2026-12-01');
    c.dateTo.set('2026-12-03');
    c.load();
    const req = http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log'));
    expect(req.request.params.get('module')).toBe('payroll');
    expect(req.request.params.get('user_id')).toBe('3');
    expect(req.request.params.get('date_from')).toBe('2026-12-01');
    expect(req.request.params.get('date_to')).toBe('2026-12-03');
    req.flush({ data: page });
  });

  it('filtra por hora con un solo extremo, y el Excel lleva lo mismo que la pantalla', () => {
    const fixture = TestBed.createComponent(VexFiscalLogComponent);
    http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log')).flush({ data: page });
    const c = fixture.componentInstance;
    c.dateFrom.set('2026-12-01T08:30');
    c.load();
    c.download();
    for (const path of ['/store/vex-fiscal-log', '/store/vex-fiscal-log/export']) {
      const { params } = http.expectOne((r) => r.url.endsWith(path)).request;
      expect(params.get('date_from')).toBe('2026-12-01T08:30');
      expect(params.has('date_to')).toBeFalse();
    }
  });

  it('muestra la hora de la tienda, la misma con la que se filtra', () => {
    const fixture = TestBed.createComponent(VexFiscalLogComponent);
    http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log')).flush({ data: page });
    const column = fixture.componentInstance.columns.find((col) => col.key === 'occurred_at');
    expect(column?.transform?.('2026-12-03T15:00:00Z')).toBe('03/12/2026 10:00');
  });

  it('«Descargar Excel» pide el XLSX con los mismos filtros y lo descarga', () => {
    const fixture = TestBed.createComponent(VexFiscalLogComponent);
    http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log')).flush({ data: page });
    const c = fixture.componentInstance;
    c.module.set('accounting');
    c.download();
    const req = http.expectOne((r) => r.url.endsWith('/store/vex-fiscal-log/export'));
    expect(req.request.responseType).toBe('blob');
    expect(req.request.params.get('module')).toBe('accounting');
    req.flush(new Blob(['x']));
    expect(exporter.downloadBlob).toHaveBeenCalledWith(jasmine.any(Blob), 'registro-vex');
  });
});

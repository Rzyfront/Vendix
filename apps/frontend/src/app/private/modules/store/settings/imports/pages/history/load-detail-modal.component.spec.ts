import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { environment } from '../../../../../../../../environments/environment';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { LoadDetailModalComponent } from './load-detail-modal.component';

const LOADS = `${environment.apiUrl}/store/bulk-uploads`;

const load = (id: number, file_name: string): Record<string, unknown> => ({
  id,
  upload_type: 'customers',
  file_name,
  total_rows: 230,
  successful_rows: 228,
  created_rows: 200,
  failed_rows: 2,
  skipped_rows: 0,
  status: 'partial',
  result_reference: null,
  user_name: 'Luis',
  created_at: '2026-12-05T03:00:00.000Z',
});

/** Como encargado, en el Historial, quiero ver el detalle de la carga que abrí, y no el de la anterior. */
describe('Detalle de una carga con plantilla (u5-05, u5-04a)', () => {
  let fixture: ComponentFixture<LoadDetailModalComponent>;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [LoadDetailModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(LoadDetailModalComponent);
    open(31);
  });
  afterEach(() => http.verify({ ignoreCancelled: true }));

  const open = (id: number): void => {
    fixture.componentRef.setInput('loadId', id);
    fixture.detectChanges();
  };
  const text = (): string => (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');

  it('muestra los datos de la carga', () => {
    http.expectOne(`${LOADS}/31`).flush({ data: load(31, 'clientes.xlsx') });
    fixture.detectChanges();
    expect(text()).toContain('clientes.xlsx');
    expect(text()).toContain('Cargadas 228');
    expect(text()).toContain('Creadas 200');
  });

  it('abrir otra carga con la anterior en vuelo muestra solo la segunda', () => {
    const first = http.expectOne(`${LOADS}/31`);
    open(32);
    expect(first.cancelled).toBeTrue();
    http.expectOne(`${LOADS}/32`).flush({ data: load(32, 'proveedores.xlsx') });
    fixture.detectChanges();
    expect(text()).toContain('proveedores.xlsx');
    expect(text()).not.toContain('clientes.xlsx');
  });

  it('al cambiar de carga no deja a la vista los datos de la anterior', () => {
    http.expectOne(`${LOADS}/31`).flush({ data: load(31, 'clientes.xlsx') });
    fixture.detectChanges();
    open(32);
    expect(text()).not.toContain('clientes.xlsx');
    expect(text()).toContain('Cargando el detalle');
    http.expectOne(`${LOADS}/32`).flush(null, { status: 500, statusText: 'x' });
    fixture.detectChanges();
    expect(text()).toContain('No pudimos cargar el detalle; intenta de nuevo');
  });
});

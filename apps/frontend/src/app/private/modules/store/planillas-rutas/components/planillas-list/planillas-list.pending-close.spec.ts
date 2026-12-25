import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';

import { PlanillasListComponent } from './planillas-list.component';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * QUI-1124 — en el listado de Rutas se ve un aviso de "rutas pendientes de
 * cierre" que, al hacer clic, filtra solo esas rutas; sin pendientes no hay
 * aviso.
 */
describe('PlanillasListComponent — rutas pendientes de cierre (QUI-1124)', () => {
  let fixture: ComponentFixture<PlanillasListComponent>;
  let service: jasmine.SpyObj<PlanillasRutasService>;

  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const render = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const banner = () => host().querySelector('[data-testid="pending-close-banner"]');
  const toggle = () =>
    host().querySelector('[data-testid="pending-close-toggle"] button') as HTMLButtonElement | null;

  beforeEach(async () => {
    service = jasmine.createSpyObj<PlanillasRutasService>('PlanillasRutasService', ['list']);
    service.list.and.returnValue(
      of({ data: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 1 } }),
    );

    TestBed.configureTestingModule({
      imports: [PlanillasListComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PlanillasRutasService, useValue: service },
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
      ],
    });
    fixture = TestBed.createComponent(PlanillasListComponent);
  });

  afterEach(() => fixture?.destroy());

  it('sin rutas pendientes no muestra el aviso y el listado no se filtra', async () => {
    fixture.componentRef.setInput('pendingCloseCount', 0);
    await render();

    expect(banner()).toBeNull();
    expect(service.list.calls.mostRecent().args[0]?.pending_close).toBeUndefined();
  });

  it('muestra el contador y al hacer clic filtra solo las pendientes; otro clic vuelve a todas', async () => {
    fixture.componentRef.setInput('pendingCloseCount', 3);
    await render();

    expect(banner()?.textContent).toContain('3');
    expect(banner()?.textContent).toContain('rutas pendientes');
    expect(toggle()?.textContent).toContain('Ver pendientes');

    toggle()!.click();
    await render();
    expect(service.list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ page: 1, pending_close: true }),
    );
    expect(banner()?.textContent).toContain('Mostrando solo las rutas pendientes de cierre');
    expect(toggle()?.textContent).toContain('Ver todas');

    toggle()!.click();
    await render();
    expect(service.list.calls.mostRecent().args[0]?.pending_close).toBeUndefined();
  });

  it('limpiar filtros también quita el filtro de pendientes', async () => {
    fixture.componentRef.setInput('pendingCloseCount', 1);
    await render();
    toggle()!.click();
    await render();

    fixture.componentInstance.clearFilters();
    await render();

    expect(fixture.componentInstance.pendingCloseOnly()).toBeFalse();
    expect(service.list.calls.mostRecent().args[0]?.pending_close).toBeUndefined();
    expect(banner()?.textContent).toContain('1 ruta pendiente');
  });

  it('la fecha es la del día de la tienda, en la tabla y en la tarjeta del celular', () => {
    const list = fixture.componentInstance;
    const column = list.tableColumns.find((c) => c.key === 'planned_date')!;
    const detail = list.cardConfig.detailKeys!.find((d) => d.key === 'planned_date')!;
    for (const shown of [column.transform!, detail.transform!]) {
      // 25 de diciembre a las 8:30 p. m. en Colombia.
      expect(shown('2026-12-26T01:30:00.000Z')).toBe('25/12/2026');
      // Las rutas creadas solo con el día siguen mostrando ese día.
      expect(shown('2026-12-26T00:00:00.000Z')).toBe('26/12/2026');
    }
  });
});

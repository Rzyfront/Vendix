import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { OrgFiscalPeriodsComponent } from './fiscal-periods.component';
import { FiscalPeriodRow, OrgAccountingService } from '../../services/org-accounting.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * C1/C4 (Parte C, H13) — organization «Meses contables»: «Reabrir» only for
 * owner/admin with the shared reason modal, the closed-year badge and notice,
 * and the link to the closing checklist of Operación fiscal.
 */
describe('OrgFiscalPeriodsComponent — reabrir y año cerrado (C1 Parte C)', () => {
  const getFiscalPeriods = jasmine.createSpy('getFiscalPeriods');
  const reopenFiscalPeriod = jasmine.createSpy('reopenFiscalPeriod');
  let owner = false;
  let canOpenClose = true;
  let roles: string[] = [];
  let storeId: string | null = null;

  const closed: FiscalPeriodRow = {
    id: 5,
    name: 'Marzo 2026',
    status: 'closed',
    start_date: '2026-03-01T00:00:00.000Z',
    end_date: '2026-03-31T00:00:00.000Z',
  };
  const lockedMonth: FiscalPeriodRow = {
    id: 1,
    name: 'Diciembre 2025',
    status: 'closed',
    start_date: '2025-12-01T00:00:00.000Z',
    end_date: '2025-12-31T00:00:00.000Z',
    year_locked: true,
  };

  function create() {
    TestBed.configureTestingModule({
      imports: [OrgFiscalPeriodsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: OrgAccountingService, useValue: { getFiscalPeriods, reopenFiscalPeriod } },
        {
          provide: ApiErrorService,
          useValue: {
            humanize: (err: { error?: { message?: string } }, fallback: string) =>
              err?.error?.message ?? fallback,
          },
        },
        { provide: MenuFilterService, useValue: { canOpenFiscalRoute: () => canOpenClose } },
        { provide: AuthFacade, useValue: { isOwner: () => owner, userRoles: () => roles } },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(convertToParamMap(storeId ? { store_id: storeId } : {})),
          },
        },
      ],
    });
    TestBed.overrideComponent(OrgFiscalPeriodsComponent, {
      set: { schemas: [NO_ERRORS_SCHEMA] },
    });
    return TestBed.createComponent(OrgFiscalPeriodsComponent);
  }

  const reopenAction = (c: OrgFiscalPeriodsComponent) =>
    c.tableActions.find((a) => a.label === 'Reabrir')!;

  beforeEach(() => {
    TestBed.resetTestingModule();
    canOpenClose = true;
    getFiscalPeriods.calls.reset();
    reopenFiscalPeriod.calls.reset();
    getFiscalPeriods.and.returnValue(of({ data: [closed, lockedMonth] }));
    owner = false;
    roles = ['admin'];
    storeId = null;
  });

  it('admin y dueño ven «Reabrir» en meses cerrados; no en abiertos ni en año cerrado', () => {
    const c = create().componentInstance;
    expect(reopenAction(c).show!(closed)).toBeTrue();
    expect(reopenAction(c).show!({ ...closed, status: 'open' })).toBeFalse();
    expect(reopenAction(c).show!(lockedMonth)).toBeFalse();

    TestBed.resetTestingModule();
    owner = true;
    roles = [];
    expect(reopenAction(create().componentInstance).show!(closed)).toBeTrue();
  });

  it('quien no es dueño ni admin no ve «Reabrir»', () => {
    roles = ['manager'];
    const c = create().componentInstance;
    expect(reopenAction(c).show!(closed)).toBeFalse();
    c.onReopen(closed);
    expect(c.reopenOpen()).toBeFalse();
  });

  it('confirmar llama PATCH reopen con el motivo y la tienda, cierra el modal y recarga', () => {
    storeId = '7';
    reopenFiscalPeriod.and.returnValue(of({ data: {} }));
    const c = create().componentInstance;
    expect(getFiscalPeriods).toHaveBeenCalledTimes(1);

    c.onReopen(closed);
    expect(c.reopenOpen()).toBeTrue();
    c.confirmReopen('Ajuste de una factura registrada en marzo');

    expect(reopenFiscalPeriod).toHaveBeenCalledWith(
      5,
      'Ajuste de una factura registrada en marzo',
      { store_id: '7' },
    );
    expect(c.reopenOpen()).toBeFalse();
    expect(getFiscalPeriods).toHaveBeenCalledTimes(2);
  });

  it('H12: al reabrir con éxito muestra el aviso «Mes reabierto»', () => {
    reopenFiscalPeriod.and.returnValue(of({ data: {} }));
    const c = create().componentInstance;
    const success = spyOn(TestBed.inject(ToastService), 'success');
    c.onReopen(closed);
    c.confirmReopen('Ajuste de una factura registrada en marzo');
    expect(success).toHaveBeenCalledWith('Mes reabierto');
  });

  it('un error del backend queda visible y el modal sigue abierto', () => {
    reopenFiscalPeriod.and.returnValue(
      throwError(() => ({ error: { message: 'El año 2025 está cerrado' } })),
    );
    const c = create().componentInstance;
    c.onReopen(closed);
    c.confirmReopen('Ajuste de una factura registrada en marzo');
    expect(c.reopenError()).toBe('El año 2025 está cerrado');
    expect(c.reopenOpen()).toBeTrue();
  });

  it('muestra el aviso del art. 57, la insignia de año cerrado y el enlace al checklist', async () => {
    const fixture = create();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('[data-testid="year-locked-notice"]')!.textContent!.trim()).toBe(
      'Año 2025 cerrado: no se puede reabrir (C. Comercio art. 57)',
    );
    expect(
      fixture.componentInstance.tableColumns().find((col) => col.key === 'year_locked')!.template,
    ).toBeDefined();
    const link = root.querySelector('[data-testid="close-checklist-link"]') as HTMLAnchorElement;
    expect(link.textContent!.trim()).toBe('Ver qué falta para cerrar en Operación fiscal');
    expect(link.getAttribute('href')).toBe('/admin/fiscal/close');
    // QUI-1352: el nombre de la lista ya no se repite en pantalla; lo lee el lector de pantalla.
    expect(root.querySelector('h2')).toBeNull();
    expect(root.querySelector('app-list-search-bar')!.getAttribute('aria-label')).toBe(
      'Meses contables',
    );
  });

  it('H17: sin acceso a Cierre no se ofrece «Ver qué falta para cerrar»', async () => {
    canOpenClose = false;
    const fixture = create();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="close-checklist-link"]'),
    ).toBeNull();
  });

  it('H8: la columna de movimientos se llama «Movimientos contables»', () => {
    const fixture = create();
    const labels = fixture.componentInstance.tableColumns().map((c) => c.label);
    expect(labels).toContain('Movimientos contables');
    expect(labels).not.toContain('Asientos');
  });

  it('sin meses de año cerrado no hay aviso', async () => {
    getFiscalPeriods.and.returnValue(of({ data: [closed] }));
    const fixture = create();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="year-locked-notice"]'),
    ).toBeNull();
  });
});

import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Store } from '@ngrx/store';
import { of, throwError } from 'rxjs';

import { FiscalPeriodsComponent } from './fiscal-periods.component';
import { YEAR_LOCKED_TEXT, lockedYearsOf } from '../../../../../../shared/components/reopen-period-modal/reopen-period-modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AccountingService } from '../../services/accounting.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { selectFiscalPeriodsLoading } from '../../state/selectors/accounting.selectors';

describe('FiscalPeriodsComponent — reabrir (C1 Parte C)', () => {
  const dispatch = jasmine.createSpy('dispatch');
  const reopen = jasmine.createSpy('reopenFiscalPeriod');
  let owner = true;
  let canOpenClose = true;
  let roles: string[] = [];
  let periods: any[] = [];

  function create() {
    TestBed.configureTestingModule({
      imports: [FiscalPeriodsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: Store,
          useValue: {
            select: (sel: unknown) => of(sel === selectFiscalPeriodsLoading ? false : periods),
            dispatch,
          },
        },
        { provide: AccountingService, useValue: { reopenFiscalPeriod: reopen } },
        { provide: MenuFilterService, useValue: { canOpenFiscalRoute: () => canOpenClose } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => owner, userRoles: () => roles },
        },
      ],
    });
    TestBed.overrideComponent(FiscalPeriodsComponent, { set: { schemas: [NO_ERRORS_SCHEMA] } });
    return TestBed.createComponent(FiscalPeriodsComponent);
  }

  beforeEach(() => {
    TestBed.resetTestingModule();
    dispatch.calls.reset();
    reopen.calls.reset();
    owner = true;
    canOpenClose = true;
    roles = [];
    periods = [];
  });

  const closed = { id: 5, status: 'closed' } as any;
  const reopenAction = (c: FiscalPeriodsComponent) =>
    c.table_actions.find((a) => a.label === 'Reabrir')!;

  it('muestra Reabrir solo en meses cerrados para owner/admin', () => {
    const c = create().componentInstance;
    expect(reopenAction(c).show!(closed)).toBeTrue();
    expect(reopenAction(c).show!({ id: 1, status: 'open' } as any)).toBeFalse();
  });

  it('oculta Reabrir a quien no es owner ni admin', () => {
    owner = false;
    roles = ['manager'];
    const c = create().componentInstance;
    expect(reopenAction(c).show!(closed)).toBeFalse();
  });

  it('el rol de sistema admin puede reabrir', () => {
    owner = false;
    roles = ['admin'];
    expect(reopenAction(create().componentInstance).show!(closed)).toBeTrue();
  });

  it('r1 H17: un rol personalizado «Admin» u ORG_ADMIN (app_type) no reabre, igual que el backend', () => {
    owner = false;
    roles = ['Admin', 'ADMIN', 'ORG_ADMIN', 'org_admin'];
    expect(reopenAction(create().componentInstance).show!(closed)).toBeFalse();
  });

  it('con año cerrado no hay Reabrir', () => {
    const c = create().componentInstance;
    expect(reopenAction(c).show!({ ...closed, year_locked: true })).toBeFalse();
  });

  it('onReopen ignora un mes de año cerrado', () => {
    const c = create().componentInstance;
    c.onReopen({ ...closed, year_locked: true });
    expect(c.is_reopen_open()).toBeFalse();
  });

  it('el título de la tarjeta dice «Meses contables»', () => {
    const fixture = create();
    fixture.detectChanges();
    const title = (fixture.nativeElement as HTMLElement).querySelector('h2')!.textContent!;
    expect(title.trim()).toBe('Meses contables (0)');
  });

  it('H12: el enlace al cierre dice «Ver qué falta para cerrar»', () => {
    const fixture = create();
    fixture.detectChanges();
    const link = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="close-checklist-link"]',
    ) as HTMLAnchorElement;
    expect(link.textContent!.trim()).toBe('Ver qué falta para cerrar en Operación fiscal');
    expect(link.getAttribute('href')).toBe('/admin/fiscal/close');
  });

  it('H17: sin acceso a Cierre no se ofrece «Ver qué falta para cerrar»', () => {
    canOpenClose = false;
    const fixture = create();
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="close-checklist-link"]'),
    ).toBeNull();
  });

  it('el aviso del año cerrado usa el texto del art. 57 y lista los años', () => {
    expect(YEAR_LOCKED_TEXT).toBe('Año cerrado: no se puede reabrir (C. Comercio art. 57)');
    expect(
      lockedYearsOf([
        { start_date: '2025-12-01T00:00:00.000Z', year_locked: true },
        { start_date: '2025-01-01T00:00:00.000Z', year_locked: true },
        { start_date: '2026-01-01T00:00:00.000Z', year_locked: false },
      ] as any),
    ).toEqual([2025]);
  });

  it('un año cerrado se ve con insignia y aviso, sin aviso cuando no hay', async () => {
    let fixture = create();
    fixture.detectChanges();
    await fixture.whenStable();
    let root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="year-locked-notice"]')).toBeNull();

    TestBed.resetTestingModule();
    periods = [
      { id: 1, name: 'Enero 2025', status: 'closed', start_date: '2025-01-01T00:00:00.000Z', end_date: '2025-01-31T00:00:00.000Z', year_locked: true },
      { id: 2, name: 'Enero 2026', status: 'closed', start_date: '2026-01-01T00:00:00.000Z', end_date: '2026-01-31T00:00:00.000Z', year_locked: false },
    ];
    fixture = create();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="year-locked-notice"]')!.textContent!.trim()).toBe(
      'Año 2025 cerrado: no se puede reabrir (C. Comercio art. 57)',
    );
    expect(fixture.componentInstance.columns().find((col) => col.key === 'year_locked')!.template).toBeDefined();
  });

  it('confirmar envía el motivo y recarga el listado', () => {
    reopen.and.returnValue(of({ data: {} }));
    const c = create().componentInstance;
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(reopen).toHaveBeenCalledWith(5, 'Motivo con más de veinte caracteres');
    expect(c.is_reopen_open()).toBeFalse();
    expect(dispatch).toHaveBeenCalled();
  });

  it('H12: al reabrir con éxito muestra el aviso «Mes reabierto»', () => {
    reopen.and.returnValue(of({ data: {} }));
    const c = create().componentInstance;
    const success = spyOn(TestBed.inject(ToastService), 'success');
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(success).toHaveBeenCalledWith('Mes reabierto');
  });

  it('H12: si falla la reapertura no hay aviso de éxito', () => {
    reopen.and.returnValue(throwError(() => ({ error: { message: 'x' } })));
    const c = create().componentInstance;
    const success = spyOn(TestBed.inject(ToastService), 'success');
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(success).not.toHaveBeenCalled();
  });

  it('un error del backend queda visible y el modal sigue abierto', () => {
    reopen.and.returnValue(throwError(() => ({ error: { message: 'El año 2026 está cerrado' } })));
    const c = create().componentInstance;
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(c.reopen_error()).toBe('El año 2026 está cerrado');
    expect(c.is_reopen_open()).toBeTrue();
  });

  it('H12: un error sin mensaje se muestra humanizado, no crudo', () => {
    reopen.and.returnValue(throwError(() => ({ status: 0, error: null })));
    const c = create().componentInstance;
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(c.reopen_error()).toBe('Sin conexión al servidor. Verifica tu red e inténtalo de nuevo.');
  });
});

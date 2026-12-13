import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Store } from '@ngrx/store';
import { of, throwError } from 'rxjs';

import { FiscalPeriodsComponent } from './fiscal-periods.component';
import { AccountingService } from '../../services/accounting.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

describe('FiscalPeriodsComponent — reabrir (C1 Parte C)', () => {
  const dispatch = jasmine.createSpy('dispatch');
  const reopen = jasmine.createSpy('reopenFiscalPeriod');
  let owner = true;
  let roles: string[] = [];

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
          useValue: { select: () => of([]), dispatch },
        },
        { provide: AccountingService, useValue: { reopenFiscalPeriod: reopen } },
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
    roles = [];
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

  it('admin y ORG_ADMIN pueden reabrir', () => {
    owner = false;
    roles = ['ORG_ADMIN'];
    expect(reopenAction(create().componentInstance).show!(closed)).toBeTrue();
  });

  it('con año cerrado no hay Reabrir', () => {
    const c = create().componentInstance;
    expect(reopenAction(c).show!({ ...closed, year_locked: true })).toBeFalse();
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

  it('un error del backend queda visible y el modal sigue abierto', () => {
    reopen.and.returnValue(throwError(() => ({ error: { message: 'El año 2026 está cerrado' } })));
    const c = create().componentInstance;
    c.onReopen(closed);
    c.confirmReopen('Motivo con más de veinte caracteres');
    expect(c.reopen_error()).toBe('El año 2026 está cerrado');
    expect(c.is_reopen_open()).toBeTrue();
  });
});

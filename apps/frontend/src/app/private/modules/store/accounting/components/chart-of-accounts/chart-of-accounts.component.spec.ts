import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { ChartOfAccountsComponent } from './chart-of-accounts.component';
import { ChartAccount } from '../../interfaces/accounting.interface';
import { selectAccounts, selectAccountsLoading } from '../../state/selectors/accounting.selectors';
import { deleteAccount } from '../../state/actions/accounting.actions';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * Tienda › Contabilidad › Plan de cuentas: el PUC plano se muestra como árbol
 * con buscador y filtros; las tarjetas cuentan cada cuenta una sola vez.
 */
describe('ChartOfAccountsComponent (tienda) — plan de cuentas con buscador', () => {
  const account = (id: number, code: string, name: string, parent_id: number | undefined, extra: Partial<ChartAccount> = {}): ChartAccount => ({
    id,
    organization_id: 1,
    code,
    name,
    parent_id,
    account_type: 'asset',
    nature: 'debit',
    level: code.length,
    is_active: true,
    accepts_entries: false,
    created_at: '',
    updated_at: '',
    ...extra,
  });
  const accounts = [
    account(1, '1', 'Activo', undefined),
    account(2, '11', 'Disponible', 1),
    account(3, '1105', 'Caja', 2),
    account(4, '110505', 'Caja general', 3, { accepts_entries: true, has_movements: true }),
    account(5, '110510', 'Cajas menores', 3, { accepts_entries: true, is_active: false }),
  ];

  function setup() {
    sessionStorage.removeItem('vendix:accounting-finder:puc:store');
    const dispatch = jasmine.createSpy('dispatch');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
        {
          provide: Store,
          useValue: {
            select: (selector: unknown) =>
              selector === selectAccounts ? of(accounts) : selector === selectAccountsLoading ? of(false) : of(null),
            dispatch,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(ChartOfAccountsComponent);
    fixture.detectChanges();
    return { fixture, dispatch };
  }

  afterEach(() => sessionStorage.removeItem('vendix:accounting-finder:puc:store'));

  it('las tarjetas cuentan cada cuenta una vez', () => {
    const { fixture } = setup();
    expect(fixture.componentInstance.stats()).toEqual({ total: 5, active: 4, accepts_entries: 2, types: 1 });
  });

  it('muestra el árbol con buscador, filtros y el botón de nueva cuenta', async () => {
    const { fixture } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('vendix-puc-tree app-inputsearch')).not.toBeNull();
    expect(el.querySelector('vendix-puc-tree app-options-dropdown')).not.toBeNull();
    expect(el.textContent).toContain('Nueva Cuenta');
    expect(el.textContent).toContain('Activo');
  });

  it('eliminar desde el árbol pide confirmación y despacha la acción', async () => {
    const { fixture, dispatch } = setup();
    spyOn(window, 'confirm').and.returnValue(true);
    fixture.componentInstance.onDeleteAccount(accounts[4]);
    expect(dispatch).toHaveBeenCalledWith(deleteAccount({ id: 5 }));
  });
});

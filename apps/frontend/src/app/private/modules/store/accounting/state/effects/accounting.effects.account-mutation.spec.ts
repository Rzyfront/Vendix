import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AccountingService } from '../../services/accounting.service';
import * as AccountingActions from '../actions/accounting.actions';
import { AccountingEffects } from './accounting.effects';

/**
 * r9 H8 — Como contador, cuando creo, renombro o borro una cuenta del plan,
 * quiero que el aviso de «Partidas por Clasificar» de Contabilidad y la
 * pantalla de Mapeos reflejen el cambio sin recargar la página: tras la
 * mutación se recargan las cuentas y también los mapeos.
 */
describe('AccountingEffects · recarga tras mutar una cuenta (r9 H8)', () => {
  function setup() {
    const actions$ = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockActions(() => actions$),
        provideMockStore({}),
        { provide: AccountingService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        AccountingEffects,
      ],
    });
    return { effects: TestBed.inject(AccountingEffects), actions$ };
  }

  const account = { id: 1, code: '289590', name: 'Partidas por Clasificar' } as never;

  for (const [label, action] of [
    ['crear', AccountingActions.createAccountSuccess({ account })],
    ['editar', AccountingActions.updateAccountSuccess({ account })],
    ['borrar', AccountingActions.deleteAccountSuccess({ id: 1 })],
  ] as const) {
    it(`${label} una cuenta recarga las cuentas y los mapeos`, () => {
      const { effects, actions$ } = setup();
      const emitted: Action[] = [];
      const sub = effects.accountMutationSuccess$.subscribe((a) => emitted.push(a));
      actions$.next(action);
      sub.unsubscribe();
      expect(emitted).toEqual([
        AccountingActions.loadAccounts(),
        AccountingActions.loadAccountMappings({}),
      ]);
    });
  }
});

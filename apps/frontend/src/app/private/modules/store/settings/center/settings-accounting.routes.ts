import type { Routes } from '@angular/router';
import { provideEffects } from '@ngrx/effects';
import { provideState } from '@ngrx/store';

import { AccountMappingsComponent } from '../../accounting/components/account-mappings/account-mappings.component';
import { AccountingEffects } from '../../accounting/state/effects/accounting.effects';
import { accountingReducer } from '../../accounting/state/reducers/accounting.reducer';

/** Asientos automáticos with the state of the accounting module; loaded only when it opens. */
export const SETTINGS_ACCOUNTING_ROUTES: Routes = [
  {
    path: '',
    component: AccountMappingsComponent,
    providers: [
      provideState({ name: 'accounting', reducer: accountingReducer }),
      provideEffects(AccountingEffects),
    ],
  },
];

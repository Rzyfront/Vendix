import type { Routes } from '@angular/router';
import { provideEffects } from '@ngrx/effects';
import { provideState } from '@ngrx/store';

import { StoreUsersEffects } from '../users/state/effects/store-users.effects';
import { storeUsersReducer } from '../users/state/reducers/store-users.reducer';
import { StoreUsersSettingsComponent } from '../users/store-users-settings.component';

/** Usuarios with the state its own route provides; loaded only when it opens. */
export const SETTINGS_USERS_ROUTES: Routes = [
  {
    path: '',
    component: StoreUsersSettingsComponent,
    providers: [provideState('storeUsers', storeUsersReducer), provideEffects(StoreUsersEffects)],
  },
];

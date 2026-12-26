import { createReducer, on } from '@ngrx/store';
import { StoreUsersState, initialStoreUsersState } from '../store-users.state';
import * as StoreUsersActions from '../actions/store-users.actions';
import { pageSizeChanged } from '../../../../../../../core/store/auth/auth.actions';

export const storeUsersReducer = createReducer(
  initialStoreUsersState,

  // ── Load Users ──────────────────────────────────────────────────
  on(StoreUsersActions.loadUsers, (state) => ({
    ...state,
    users_loading: true,
    error: null,
  })),
  on(StoreUsersActions.loadUsersSuccess, (state, { users, meta }) => ({
    ...state,
    users,
    meta,
    users_loading: false,
    error: null,
  })),
  on(StoreUsersActions.loadUsersFailure, (state, { error }) => ({
    ...state,
    users_loading: false,
    error,
  })),

  // ── Load Stats ──────────────────────────────────────────────────
  on(StoreUsersActions.loadStats, (state) => ({
    ...state,
    stats_loading: true,
  })),
  on(StoreUsersActions.loadStatsSuccess, (state, { stats }) => ({
    ...state,
    stats,
    stats_loading: false,
  })),
  on(StoreUsersActions.loadStatsFailure, (state, { error }) => ({
    ...state,
    stats_loading: false,
    error,
  })),

  // ── Load User Detail ────────────────────────────────────────────
  on(StoreUsersActions.loadUserDetail, (state) => ({
    ...state,
    detail_loading: true,
    error: null,
  })),
  on(StoreUsersActions.loadUserDetailSuccess, (state, { user }) => ({
    ...state,
    selected_user_detail: user,
    detail_loading: false,
  })),
  on(StoreUsersActions.loadUserDetailFailure, (state, { error }) => ({
    ...state,
    detail_loading: false,
    error,
  })),
  on(StoreUsersActions.clearUserDetail, (state) => ({
    ...state,
    selected_user_detail: null,
    detail_loading: false,
  })),

  // ── Create User ─────────────────────────────────────────────────
  // QUI-554 — Las mutaciones mueven `user_saving`, NO `users_loading`: éste
  // último gobierna el spinner que reemplaza la tabla y pertenece sólo a
  // `loadUsers`. El refresh post-mutación lo dispara `mutationSuccess$`.
  on(StoreUsersActions.createUser, (state) => ({
    ...state,
    user_saving: true,
    error: null,
  })),
  on(StoreUsersActions.createUserSuccess, (state) => ({
    ...state,
    user_saving: false,
  })),
  on(StoreUsersActions.createUserFailure, (state, { error }) => ({
    ...state,
    user_saving: false,
    error,
  })),

  // ── Update User ─────────────────────────────────────────────────
  on(StoreUsersActions.updateUser, (state) => ({
    ...state,
    user_saving: true,
    error: null,
  })),
  on(StoreUsersActions.updateUserSuccess, (state) => ({
    ...state,
    user_saving: false,
  })),
  on(StoreUsersActions.updateUserFailure, (state, { error }) => ({
    ...state,
    user_saving: false,
    error,
  })),

  // ── Deactivate / Reactivate ─────────────────────────────────────
  on(StoreUsersActions.deactivateUser, StoreUsersActions.reactivateUser, (state) => ({
    ...state,
    user_saving: true,
    error: null,
  })),
  on(StoreUsersActions.deactivateUserSuccess, StoreUsersActions.reactivateUserSuccess, (state) => ({
    ...state,
    user_saving: false,
  })),
  on(StoreUsersActions.deactivateUserFailure, StoreUsersActions.reactivateUserFailure, (state, { error }) => ({
    ...state,
    user_saving: false,
    error,
  })),

  // ── Update Roles ────────────────────────────────────────────────
  on(StoreUsersActions.updateUserRoles, (state) => ({
    ...state,
    detail_loading: true,
    error: null,
  })),
  // QUI-1275 — La respuesta puede llegar con el modal cerrado o ya en otro
  // usuario: en ese caso no debe pisar el detalle que se está mostrando.
  on(StoreUsersActions.updateUserRolesSuccess, (state, { user }) =>
    state.selected_user_detail?.id === user.id
      ? { ...state, selected_user_detail: user, detail_loading: false }
      : state,
  ),
  on(StoreUsersActions.updateUserRolesFailure, (state, { error }) => ({
    ...state,
    detail_loading: false,
    error,
  })),

  // ── Update Panel UI ─────────────────────────────────────────────
  on(StoreUsersActions.updateUserPanelUI, (state) => ({
    ...state,
    detail_loading: true,
    error: null,
  })),
  on(StoreUsersActions.updateUserPanelUISuccess, (state, { user }) => ({
    ...state,
    selected_user_detail: user,
    detail_loading: false,
  })),
  on(StoreUsersActions.updateUserPanelUIFailure, (state, { error }) => ({
    ...state,
    detail_loading: false,
    error,
  })),

  // ── Reset Password ──────────────────────────────────────────────
  on(StoreUsersActions.resetPassword, (state) => ({
    ...state,
    detail_loading: true,
    error: null,
  })),
  on(StoreUsersActions.resetPasswordSuccess, (state) => ({
    ...state,
    detail_loading: false,
  })),
  on(StoreUsersActions.resetPasswordFailure, (state, { error }) => ({
    ...state,
    detail_loading: false,
    error,
  })),

  // ── Available Roles ─────────────────────────────────────────────
  on(StoreUsersActions.loadAvailableRoles, (state) => ({
    ...state,
    available_roles_loading: true,
    available_roles_error: null,
  })),
  on(StoreUsersActions.loadAvailableRolesSuccess, (state, { roles }) => ({
    ...state,
    available_roles: roles,
    available_roles_loading: false,
  })),
  on(StoreUsersActions.loadAvailableRolesFailure, (state, { error }) => ({
    ...state,
    available_roles_loading: false,
    available_roles_error: error,
  })),

  // ── Filters ─────────────────────────────────────────────────────
  on(StoreUsersActions.setSearch, (state, { search }) => ({
    ...state,
    search,
    page: 1,
  })),
  // QUI-1395: con otra cantidad por página, la guardada ya no apunta a lo mismo.
  on(pageSizeChanged, (state) => ({ ...state, page: 1 })),
  on(StoreUsersActions.setPage, (state, { page }) => ({
    ...state,
    page,
  })),
  on(StoreUsersActions.setStateFilter, (state, { state_filter }) => ({
    ...state,
    state_filter,
    page: 1,
  })),
);

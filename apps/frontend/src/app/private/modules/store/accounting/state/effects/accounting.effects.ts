import { advancedFiltersToQuery } from '../../components/journal-entries/journal-entry-advanced-filters/journal-entry-advanced-filters.model';
import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, switchMap, exhaustMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AccountingService } from '../../services/accounting.service';
import * as AccountingActions from '../actions/accounting.actions';
import { selectAccountingState } from '../selectors/accounting.selectors';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

/** Map API entry (accounting_entry_lines) → frontend interface (lines) */
function mapEntry(raw: any): any {
  if (!raw) return raw;
  return {
    ...raw,
    lines: (raw.accounting_entry_lines || raw.lines || []).map((l: any) => ({
      ...l,
      debit_amount: Number(l.debit_amount),
      credit_amount: Number(l.credit_amount),
    })),
    total_debit: Number(raw.total_debit),
    total_credit: Number(raw.total_credit),
  };
}

/** Whole PUC with the movements flag, for the chart-of-accounts screen. */
const FULL_CHART_QUERY = { limit: 1000, with_movements: true } as const;

@Injectable()
export class AccountingEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private accounting_service = inject(AccountingService);
  private toast = inject(ToastService);

  // ── Chart of Accounts ────────────────────────────────────────────
  loadAccounts$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadAccounts),
      switchMap(() =>
        this.accounting_service.getChartOfAccounts(FULL_CHART_QUERY).pipe(
          map((response) =>
            AccountingActions.loadAccountsSuccess({ accounts: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadAccountsFailure({
              error: error.error?.message || error.message || 'Error loading accounts',
            })),
          ),
        ),
      ),
    ),
  );

  createAccount$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.createAccount),
      switchMap(({ account }) =>
        this.accounting_service.createAccount(account).pipe(
          map((response) =>
            AccountingActions.createAccountSuccess({ account: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.createAccountFailure({
              error: error.error?.message || 'No se pudo crear la cuenta. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  updateAccount$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.updateAccount),
      switchMap(({ id, account }) =>
        this.accounting_service.updateAccount(id, account).pipe(
          // S13: the backend warns which concepts post to an account whose
          // name, type or nature changed (non-blocking).
          tap((response) => {
            const notice = (response.data as { mapping_notice?: string } | undefined)
              ?.mapping_notice;
            if (notice) this.toast.warning(notice);
          }),
          map((response) =>
            AccountingActions.updateAccountSuccess({ account: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.updateAccountFailure({
              error: error.error?.message || 'No se pudo guardar la cuenta. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  deleteAccount$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.deleteAccount),
      switchMap(({ id }) =>
        this.accounting_service.deleteAccount(id).pipe(
          map(() => AccountingActions.deleteAccountSuccess({ id })),
          catchError((error) =>
            of(AccountingActions.deleteAccountFailure({
              error: error.error?.message || 'No se pudo eliminar la cuenta. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  // Reload accounts after mutation. r9 H8: also the mappings, because
  // creating, renaming or deleting an account changes what each concept
  // posts to (equivalent or «Partidas por Clasificar») and the suspense
  // notice of Contabilidad counts from them.
  accountMutationSuccess$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AccountingActions.createAccountSuccess,
        AccountingActions.updateAccountSuccess,
        AccountingActions.deleteAccountSuccess,
      ),
      switchMap(() => [
        AccountingActions.loadAccounts(),
        AccountingActions.loadAccountMappings({}),
      ]),
    ),
  );

  // ── Journal Entries ──────────────────────────────────────────────
  loadEntries$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadEntries),
      withLatestFrom(this.store.select(selectAccountingState)),
      switchMap(([, state]) =>
        this.accounting_service.getJournalEntries({
          page: state.page,
          limit: initialPageSize(state.limit),
          search: state.search || undefined,
          sort_by: state.sort_by,
          sort_order: state.sort_order,
          status: state.status_filter || undefined,
          source_status: state.source_status_filter || undefined,
          source_document_type: state.source_document_type_filter || undefined,
          fiscal_period_id: state.period_filter || undefined,
          date_from: state.date_from || undefined,
          date_to: state.date_to || undefined,
          entry_type: state.entry_type_filter || undefined,
          ...advancedFiltersToQuery({ ...state.advanced_filters, date_from: '', date_to: '' }),
        }).pipe(
          map((response) =>
            AccountingActions.loadEntriesSuccess({
              entries: response.data.map(mapEntry),
              meta: response.meta,
            }),
          ),
          catchError((error) =>
            of(AccountingActions.loadEntriesFailure({
              error: error.error?.message || error.message || 'Error loading entries',
            })),
          ),
        ),
      ),
    ),
  );

  loadEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadEntry),
      switchMap(({ id }) =>
        this.accounting_service.getJournalEntry(id).pipe(
          map((response) =>
            AccountingActions.loadEntrySuccess({ entry: mapEntry(response.data) }),
          ),
          catchError((error) =>
            of(AccountingActions.loadEntryFailure({
              error: error.error?.message || error.message || 'Error loading entry',
            })),
          ),
        ),
      ),
    ),
  );

  createEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.createEntry),
      switchMap(({ entry }) =>
        this.accounting_service.createJournalEntry(entry).pipe(
          map((response) =>
            AccountingActions.createEntrySuccess({ entry: mapEntry(response.data) }),
          ),
          catchError((error) =>
            of(AccountingActions.createEntryFailure({
              error: error.error?.message || 'No se pudo crear el asiento. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  updateEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.updateEntry),
      switchMap(({ id, entry }) =>
        this.accounting_service.updateJournalEntry(id, entry).pipe(
          map((response) =>
            AccountingActions.updateEntrySuccess({ entry: mapEntry(response.data) }),
          ),
          catchError((error) =>
            of(AccountingActions.updateEntryFailure({
              error: error.error?.message || error.message || 'Error updating entry',
            })),
          ),
        ),
      ),
    ),
  );

  deleteEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.deleteEntry),
      switchMap(({ id }) =>
        this.accounting_service.deleteJournalEntry(id).pipe(
          map(() => AccountingActions.deleteEntrySuccess({ id })),
          catchError((error) =>
            of(AccountingActions.deleteEntryFailure({
              error: error.error?.message || error.message || 'Error deleting entry',
            })),
          ),
        ),
      ),
    ),
  );

  postEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.postEntry),
      switchMap(({ id }) =>
        this.accounting_service.postJournalEntry(id).pipe(
          map((response) =>
            AccountingActions.postEntrySuccess({ entry: mapEntry(response.data) }),
          ),
          catchError((error) =>
            of(AccountingActions.postEntryFailure({
              error: error.error?.message || error.message || 'Error posting entry',
            })),
          ),
        ),
      ),
    ),
  );

  voidEntry$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.voidEntry),
      switchMap(({ id }) =>
        this.accounting_service.voidJournalEntry(id).pipe(
          map((response) =>
            AccountingActions.voidEntrySuccess({ entry: mapEntry(response.data) }),
          ),
          catchError((error) =>
            of(AccountingActions.voidEntryFailure({
              error: error.error?.message || error.message || 'Error voiding entry',
            })),
          ),
        ),
      ),
    ),
  );

  // Surface the backend message (e.g. «Requiere decisión del contador: …», HTTP 409)
  // instead of failing silently after the detail modal closes.
  voidEntryFailure$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AccountingActions.voidEntryFailure),
        tap(({ error }) => this.toast.error(error)),
      ),
    { dispatch: false },
  );

  // QUI-1112 (FQ7): an invalid mapping is rejected before saving; the backend
  // message names the concept and the account, so show it as is.
  accountingWriteFailure$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AccountingActions.saveAccountMappingsFailure,
          AccountingActions.resetAccountMappingsFailure,
          // Same for the PUC (e.g. code locked by movements) and new entries
          // (e.g. «Nota de contabilidad» without concept): never fail silently.
          AccountingActions.createAccountFailure,
          AccountingActions.updateAccountFailure,
          AccountingActions.deleteAccountFailure,
          AccountingActions.createEntryFailure,
        ),
        // class-validator errors arrive as an array of messages.
        tap(({ error }) =>
          this.toast.error(Array.isArray(error) ? error.join('. ') : error),
        ),
      ),
    { dispatch: false },
  );

  closeFiscalPeriodFailure$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AccountingActions.closeFiscalPeriodFailure),
        tap(({ error }) => this.toast.error(error)),
      ),
    { dispatch: false },
  );

  // Cascade: filter change reloads entries
  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AccountingActions.setSearch,
        AccountingActions.setPage,
        AccountingActions.setSort,
        AccountingActions.setStatusFilter,
        AccountingActions.setSourceStatusFilter,
        AccountingActions.setSourceDocumentTypeFilter,
        AccountingActions.setPeriodFilter,
        AccountingActions.setDateRange,
        AccountingActions.setEntryTypeFilter,
        AccountingActions.setAdvancedFilters,
        AccountingActions.clearFilters,
      ),
      map(() => AccountingActions.loadEntries()),
    ),
  );

  // After entry mutation success, reload entries
  entryMutationSuccess$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AccountingActions.createEntrySuccess,
        AccountingActions.updateEntrySuccess,
        AccountingActions.deleteEntrySuccess,
        AccountingActions.postEntrySuccess,
        AccountingActions.voidEntrySuccess,
      ),
      map(() => AccountingActions.loadEntries()),
    ),
  );

  // ── Fiscal Periods ───────────────────────────────────────────────
  loadFiscalPeriods$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadFiscalPeriods),
      exhaustMap(() =>
        this.accounting_service.getFiscalPeriods().pipe(
          map((response) =>
            AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadFiscalPeriodsFailure({
              error: error.error?.message || error.message || 'Error loading fiscal periods',
            })),
          ),
        ),
      ),
    ),
  );

  createFiscalPeriod$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.createFiscalPeriod),
      switchMap(({ fiscal_period }) =>
        this.accounting_service.createFiscalPeriod(fiscal_period).pipe(
          map((response) =>
            AccountingActions.createFiscalPeriodSuccess({ fiscal_period: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.createFiscalPeriodFailure({
              error: error.error?.message || error.message || 'Error creating fiscal period',
            })),
          ),
        ),
      ),
    ),
  );

  closeFiscalPeriod$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.closeFiscalPeriod),
      switchMap(({ id }) =>
        this.accounting_service.closeFiscalPeriod(id).pipe(
          map((response) =>
            AccountingActions.closeFiscalPeriodSuccess({ fiscal_period: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.closeFiscalPeriodFailure({
              error: error.error?.message || error.message || 'Error closing fiscal period',
            })),
          ),
        ),
      ),
    ),
  );

  // ── Reports ──────────────────────────────────────────────────────
  loadTrialBalance$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadTrialBalance),
      switchMap(({ query }) =>
        this.accounting_service.getTrialBalance(query).pipe(
          map((response) =>
            AccountingActions.loadTrialBalanceSuccess({ report: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadTrialBalanceFailure({
              error: error.error?.message || error.message || 'Error loading trial balance',
            })),
          ),
        ),
      ),
    ),
  );

  loadBalanceSheet$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadBalanceSheet),
      switchMap(({ query }) =>
        this.accounting_service.getBalanceSheet(query).pipe(
          map((response) =>
            AccountingActions.loadBalanceSheetSuccess({ report: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadBalanceSheetFailure({
              error: error.error?.message || error.message || 'Error loading balance sheet',
            })),
          ),
        ),
      ),
    ),
  );

  loadIncomeStatement$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadIncomeStatement),
      switchMap(({ query }) =>
        this.accounting_service.getIncomeStatement(query).pipe(
          map((response) =>
            AccountingActions.loadIncomeStatementSuccess({ report: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadIncomeStatementFailure({
              error: error.error?.message || error.message || 'Error loading income statement',
            })),
          ),
        ),
      ),
    ),
  );

  loadGeneralLedger$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadGeneralLedger),
      switchMap(({ query }) =>
        this.accounting_service.getGeneralLedger(query).pipe(
          map((response) =>
            AccountingActions.loadGeneralLedgerSuccess({ report: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadGeneralLedgerFailure({
              error: error.error?.message || error.message || 'Error loading general ledger',
            })),
          ),
        ),
      ),
    ),
  );

  // ── Account Mappings ──────────────────────────────────────────────
  loadAccountMappings$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.loadAccountMappings),
      switchMap(({ prefix, store_id }) =>
        this.accounting_service.getAccountMappings({ prefix, store_id }).pipe(
          map((response) =>
            AccountingActions.loadAccountMappingsSuccess({ mappings: response.data }),
          ),
          catchError((error) =>
            of(AccountingActions.loadAccountMappingsFailure({
              error: error.error?.message || 'No se pudieron cargar los mapeos. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  saveAccountMappings$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.saveAccountMappings),
      switchMap(({ mappings, store_id }) =>
        this.accounting_service.updateAccountMappings({ mappings, store_id }).pipe(
          switchMap(() => [
            AccountingActions.saveAccountMappingsSuccess(),
            AccountingActions.loadAccountMappings({}),
          ]),
          catchError((error) =>
            of(AccountingActions.saveAccountMappingsFailure({
              error: error.error?.message || 'No se pudieron guardar los mapeos. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );

  resetAccountMappings$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AccountingActions.resetAccountMappings),
      switchMap(({ store_id }) =>
        this.accounting_service.resetAccountMappings({ store_id }).pipe(
          switchMap(() => [
            AccountingActions.resetAccountMappingsSuccess(),
            AccountingActions.loadAccountMappings({}),
          ]),
          catchError((error) =>
            of(AccountingActions.resetAccountMappingsFailure({
              error: error.error?.message || 'No se pudieron restablecer los mapeos. Intenta de nuevo.',
            })),
          ),
        ),
      ),
    ),
  );
}

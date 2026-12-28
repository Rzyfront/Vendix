import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideStore } from '@ngrx/store';
import { of, Subject } from 'rxjs';
import { BankAccountsComponent } from './bank-accounts.component';
import { BankAccountFormModalComponent } from './bank-account-form-modal.component';
import { ReconciliationListComponent } from './reconciliation-list.component';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import { AccountingService } from '../../services/accounting.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../shared/components';
import {
  BankAccount,
  BankAccountScopeContext,
} from '../../interfaces/accounting.interface';

describe('BankAccountsComponent & BankAccountFormModalComponent (QUI-1061)', () => {
  let reconciliationStub: jasmine.SpyObj<BankReconciliationService>;
  let accountingStub: jasmine.SpyObj<AccountingService>;
  let toastStub: jasmine.SpyObj<ToastService>;
  let dialogStub: jasmine.SpyObj<DialogService>;

  const makeAccount = (overrides: Partial<BankAccount> = {}): BankAccount => ({
    id: 1,
    name: 'Bancolombia Principal',
    account_number: '123456',
    bank_name: 'Bancolombia',
    currency: 'COP',
    opening_balance: 0,
    current_balance: 500000,
    status: 'active',
    store_id: 10,
    available_in_all_stores: true,
    can_edit: true,
    created_at: '2026-11-24T00:00:00Z',
    ...overrides,
  });

  const setup = (
    scopeContext: BankAccountScopeContext,
    accounts: BankAccount[] = [],
  ) => {
    reconciliationStub = jasmine.createSpyObj<BankReconciliationService>(
      'BankReconciliationService',
      [
        'getBankAccounts',
        'getBankAccountScopeContext',
        'getReconciliations',
        'getCapabilities',
        'createBankAccount',
        'updateBankAccount',
        'deleteBankAccount',
      ],
    );
    reconciliationStub.getBankAccountScopeContext.and.returnValue(
      of({ success: true, data: scopeContext }),
    );
    reconciliationStub.getBankAccounts.and.returnValue(
      of({ success: true, data: accounts }),
    );
    reconciliationStub.getReconciliations.and.returnValue(
      of({ success: true, data: [] }),
    );
    reconciliationStub.getCapabilities.and.returnValue(
      of({ success: true, data: { enabled: false, basis: null } }),
    );
    reconciliationStub.createBankAccount.and.returnValue(
      of({ success: true, data: makeAccount({ id: 99, store_id: null }) }),
    );
    reconciliationStub.updateBankAccount.and.returnValue(
      of({ success: true, data: makeAccount({ id: 1, store_id: null }) }),
    );

    accountingStub = jasmine.createSpyObj<AccountingService>(
      'AccountingService',
      ['getChartOfAccounts'],
    );
    accountingStub.getChartOfAccounts.and.returnValue(
      of({ success: true, data: [] }),
    );

    toastStub = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
    ]);
    dialogStub = jasmine.createSpyObj<DialogService>('DialogService', [
      'confirm',
    ]);

    TestBed.configureTestingModule({
      imports: [
        BankAccountsComponent,
        BankAccountFormModalComponent,
        ReconciliationListComponent,
      ],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideStore(),
        { provide: BankReconciliationService, useValue: reconciliationStub },
        { provide: AccountingService, useValue: accountingStub },
        { provide: ToastService, useValue: toastStub },
        { provide: DialogService, useValue: dialogStub },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
      ],
    });
  };

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('in scope STORE keeps standard behavior (canCreateAccount=true, no org warnings)', () => {
    setup(
      {
        fiscal_scope: 'STORE',
        can_manage_accounts: true,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [makeAccount()],
    );

    const cmp = TestBed.createComponent(BankAccountsComponent).componentInstance;
    expect(cmp.isOrgScope()).toBeFalse();
    expect(cmp.canCreateAccount()).toBeTrue();
    expect(cmp.duplicateWarnings()).toEqual([]);
  });

  it('in scope ORGANIZATION exposes duplicate warnings and availability labels for org admin', () => {
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: true,
        can_manage_organization_accounts: true,
        current_store_id: 10,
        stores: [
          { id: 10, name: 'Sucursal Norte', store_code: 'N', is_active: true },
          { id: 20, name: 'Sucursal Sur', store_code: 'S', is_active: true },
        ],
        duplicate_number_warnings: [
          {
            account_number: '123456',
            accounts: [
              {
                id: 1,
                name: 'Cuenta Norte',
                bank_name: 'Bancolombia',
                store_id: 10,
                store_name: 'Sucursal Norte',
                status: 'active',
              },
              {
                id: 2,
                name: 'Cuenta Sur',
                bank_name: 'Bancolombia',
                store_id: 20,
                store_name: 'Sucursal Sur',
                status: 'active',
              },
            ],
          },
        ],
      },
      [
        makeAccount({
          id: 10,
          store_id: null,
          available_in_all_stores: true,
        }),
        makeAccount({
          id: 11,
          store_id: null,
          available_in_all_stores: false,
          store_assignments: [
            { store_id: 10, store: { id: 10, name: 'Sucursal Norte' } },
          ],
        }),
      ],
    );

    const cmp = TestBed.createComponent(BankAccountsComponent).componentInstance;
    expect(cmp.isOrgScope()).toBeTrue();
    expect(cmp.canCreateAccount()).toBeTrue();
    expect(cmp.duplicateWarnings().length).toBe(1);
    expect(cmp.getAvailabilityLabel(cmp.accounts()[0])).toBe(
      'Todas las tiendas',
    );
    expect(cmp.getAvailabilityLabel(cmp.accounts()[1])).toBe('Sucursal Norte');
  });

  it('in scope ORGANIZATION disables creation/editing for store-only admins', () => {
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: false,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [makeAccount({ id: 10, store_id: null, can_edit: false })],
    );

    const cmp = TestBed.createComponent(BankAccountsComponent).componentInstance;
    expect(cmp.isOrgScope()).toBeTrue();
    expect(cmp.canCreateAccount()).toBeFalse();
    expect(cmp.canImportStatements()).toBeFalse();
    expect(cmp.editableAccounts()).toEqual([]);

    cmp.openCreateModal();
    expect(cmp.isFormModalOpen()).toBeFalse();

    cmp.openImportModal();
    expect(cmp.isImportModalOpen()).toBeFalse();

    cmp.editAccount(cmp.accounts()[0]);
    expect(cmp.isFormModalOpen()).toBeFalse();
  });

  it('una cuenta compartida sin saldo no se pinta ni se suma como cero', () => {
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: false,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [
        makeAccount({ opening_balance: null, current_balance: null }),
        makeAccount({ id: 2, current_balance: 300 }),
      ],
    );
    const cmp = TestBed.createComponent(BankAccountsComponent).componentInstance;
    expect(cmp.stats().total_balance).toBe(300);
    expect(cmp.stats().balance_hidden).toBeFalse();
    cmp.accounts.update((all) => all.slice(0, 1));
    expect(cmp.stats().balance_hidden).toBeTrue();
  });

  it('editar una cuenta sin saldo visible no lo manda como cero', () => {
    setup({
      fiscal_scope: 'STORE',
      can_manage_accounts: true,
      can_manage_organization_accounts: false,
      current_store_id: 10,
      stores: [],
      duplicate_number_warnings: [],
    });
    const fixture = TestBed.createComponent(BankAccountFormModalComponent);
    fixture.componentRef.setInput(
      'editAccount',
      makeAccount({ opening_balance: null }),
    );
    fixture.componentInstance.form = {
      name: 'Principal',
      bank_name: 'Nequi',
      account_number: '1',
      opening_balance: 0,
    };
    fixture.componentInstance.onSave();
    const [, dto] = reconciliationStub.updateBankAccount.calls.mostRecent().args;
    expect('opening_balance' in dto).toBeFalse();
  });

  it('keeps canCreateAccount false while scopeContext is loading (avoids button flicker)', () => {
    const scopeSubject = new Subject<{ success: boolean; data: BankAccountScopeContext }>();
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: false,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [],
    );
    reconciliationStub.getBankAccountScopeContext.and.returnValue(
      scopeSubject.asObservable(),
    );

    const cmp = TestBed.createComponent(BankAccountsComponent).componentInstance;
    expect(cmp.canCreateAccount()).toBeFalse();

    scopeSubject.next({
      success: true,
      data: {
        fiscal_scope: 'STORE',
        can_manage_accounts: true,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
    });
    expect(cmp.canCreateAccount()).toBeTrue();
  });

  it('form modal sends available_in_all_stores and store_ids in scope ORGANIZATION and blocks empty store selection', () => {
    setup({
      fiscal_scope: 'ORGANIZATION',
      can_manage_accounts: true,
      can_manage_organization_accounts: true,
      current_store_id: 10,
      stores: [
        { id: 10, name: 'Sucursal A', store_code: 'A', is_active: true },
        { id: 20, name: 'Sucursal B', store_code: 'B', is_active: true },
      ],
      duplicate_number_warnings: [],
    });

    const fixture = TestBed.createComponent(BankAccountFormModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('fiscalScope', 'ORGANIZATION');
    fixture.componentRef.setInput('orgStores', [
      { id: 10, name: 'Sucursal A', store_code: 'A', is_active: true },
      { id: 20, name: 'Sucursal B', store_code: 'B', is_active: true },
    ]);
    const modal = fixture.componentInstance;
    expect(modal.showStoreAssignment()).toBeTrue();

    modal.form['name'] = 'Cuenta Sucursal A';
    modal.form['bank_name'] = 'Bancolombia';
    modal.form['account_number'] = '999-888';
    modal.setAvailabilityMode(false);

    // Empty store selection blocked
    modal.onSave();
    expect(reconciliationStub.createBankAccount).not.toHaveBeenCalled();
    expect(toastStub.error).toHaveBeenCalled();

    // Selecting store 10 succeeds
    modal.toggleStoreSelection(10);
    modal.onSave();
    expect(reconciliationStub.createBankAccount).toHaveBeenCalledWith(
      jasmine.objectContaining({
        name: 'Cuenta Sucursal A',
        account_number: '999-888',
        available_in_all_stores: false,
        store_ids: [10],
      }),
    );
  });

  it('ReconciliationListComponent hides creation/deletion for store-only admins in scope ORGANIZATION and keeps editable legacy accounts selectable', () => {
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: false,
        can_manage_organization_accounts: false,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [makeAccount({ id: 10, store_id: null, can_edit: false })],
    );

    const cmp = TestBed.createComponent(
      ReconciliationListComponent,
    ).componentInstance;
    expect(cmp.canCreateReconciliation()).toBeFalse();
    expect(cmp.bankAccountOptions()).toEqual([]);
    cmp.openCreateModal();
    expect(cmp.isCreateModalOpen()).toBeFalse();
    expect(
      cmp.canDeleteReconciliation({
        id: 1,
        bank_account_id: 10,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        opening_balance: 0,
        statement_balance: 0,
        reconciled_balance: 0,
        difference: 0,
        status: 'draft',
        created_at: '2026-11-24T00:00:00Z',
      }),
    ).toBeFalse();
  });

  it('ReconciliationListComponent allows creation/deletion for org admins in scope ORGANIZATION', () => {
    setup(
      {
        fiscal_scope: 'ORGANIZATION',
        can_manage_accounts: true,
        can_manage_organization_accounts: true,
        current_store_id: 10,
        stores: [],
        duplicate_number_warnings: [],
      },
      [makeAccount({ id: 10, store_id: null, can_edit: true })],
    );

    const cmp = TestBed.createComponent(
      ReconciliationListComponent,
    ).componentInstance;
    expect(cmp.canCreateReconciliation()).toBeTrue();
    expect(cmp.bankAccountOptions().length).toBe(1);
    cmp.openCreateModal();
    expect(cmp.isCreateModalOpen()).toBeTrue();
  });

  it('QUI-1461: el formulario lee y guarda la llave Bre-B, y ofrece el texto viejo del banco como titular', () => {
    setup({
      fiscal_scope: 'STORE',
      can_manage_accounts: true,
      can_manage_organization_accounts: false,
      current_store_id: 10,
      stores: [],
      duplicate_number_warnings: [],
    });
    TestBed.overrideComponent(BankAccountFormModalComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(BankAccountFormModalComponent);
    fixture.componentRef.setInput('editAccount', makeAccount({ bank_name: 'Persona de Ejemplo', bre_b_key: '@vieja' }));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    const modal = fixture.componentInstance;
    expect(modal.form['bre_b_key']).toBe('@vieja');
    expect(modal.unknownBank()).toBe('Persona de Ejemplo');

    modal.chooseBank({ bank_name: 'Bancolombia', bank_code: null });
    expect(modal.form['name']).toBe('Bancolombia Principal');
    modal.useAsHolder('Persona de Ejemplo');
    modal.form['bre_b_key'] = ' @nueva ';
    modal.onSave();
    const [, dto] = reconciliationStub.updateBankAccount.calls.mostRecent().args;
    expect(dto).toEqual(
      jasmine.objectContaining({ name: 'Persona de Ejemplo', bank_name: 'Bancolombia', account_number: '123456', bre_b_key: '@nueva' }),
    );
  });
});

import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  barButtons,
  iconOf,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import type { BankAccount, BankAccountScopeContext } from '../../interfaces/accounting.interface';
import { AccountingService } from '../../services/accounting.service';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import { BankAccountsComponent } from './bank-accounts.component';

const SCOPE: BankAccountScopeContext = {
  fiscal_scope: 'STORE',
  can_manage_accounts: true,
  can_manage_organization_accounts: false,
  current_store_id: 3,
  stores: [],
  duplicate_number_warnings: [],
};
const ACCOUNT = {
  id: 1,
  name: 'Bancolombia Principal',
  account_number: '123456',
  bank_name: 'Bancolombia',
  currency: 'COP',
  opening_balance: 0,
  current_balance: 500000,
  status: 'active',
  store_id: 3,
  available_in_all_stores: true,
  can_edit: true,
  created_at: '2026-11-24T00:00:00Z',
} as BankAccount;

/**
 * Como contador de una tienda, en Bancos, quiero importar el extracto con el
 * importador nuevo o con la plantilla de siempre, con nombres distintos.
 */
describe('BankAccountsComponent · Importar y Carga con plantilla (u5-19)', () => {
  let fixture: ComponentFixture<BankAccountsComponent>;
  let restore: () => void = () => undefined;

  async function render(
    permissions = [IMPORTS_USE, 'store:accounting:bank_reconciliation:create'],
    account = ACCOUNT,
    scope = SCOPE,
  ): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [BankAccountsComponent],
      providers: [
        ...importEntryProviders(permissions),
        {
          provide: BankReconciliationService,
          useValue: {
            getBankAccounts: () => of({ success: true, data: [account] }),
            getBankAccountScopeContext: () => of({ success: true, data: scope }),
            getCapabilities: () => of({ success: true, data: { enabled: false, basis: null } }),
          },
        },
        { provide: Store, useValue: { select: () => of(null), dispatch: () => undefined } },
        { provide: AccountingService, useValue: { getChartOfAccounts: () => of({ success: true, data: [] }) } },
      ],
    });
    fixture = TestBed.createComponent(BankAccountsComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  const templateButton = (root: HTMLElement) =>
    root.querySelector<HTMLButtonElement>('button[aria-label="Carga con plantilla"]');

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy solo está la carga de siempre, llamada «Carga con plantilla»', async () => {
    const root = await render();
    expect(importButton(root)).toBeNull();
    expect(templateButton(root)).not.toBeNull();
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» queda justo a la izquierda de «Carga con plantilla»', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render();
    expect(barButtons(root).slice(0, 2)).toEqual(['Importar', 'Carga con plantilla']);
    expect(iconOf(importButton(root)!)).toBe('upload-cloud');
    expect(iconOf(templateButton(root)!)).toBe('file-spreadsheet');
    expect(importNotice(root)).not.toBeNull();
  });

  it('en el teléfono los dos quedan en solo icono, con su nombre para el lector de pantalla', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render();
    for (const button of [importButton(root)!, templateButton(root)!]) {
      const name = button.getAttribute('aria-label')!;
      const text = Array.from(button.querySelectorAll('span')).find(
        (span) => span.children.length === 0 && span.textContent!.trim() === name,
      )!;
      expect(text.className).withContext(name).toContain('hidden sm:inline');
    }
  });

  it('sin poder usar el importador queda solo «Carga con plantilla»', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render(['store:accounting:bank_reconciliation:create']);
    expect(importButton(root)).toBeNull();
    expect(templateButton(root)).not.toBeNull();
    expect(importNotice(root)).toBeNull();
  });

  it('sin una cuenta donde cargar, la plantilla sigue escondida como siempre', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render(
      undefined,
      { ...ACCOUNT, can_edit: false },
      { ...SCOPE, fiscal_scope: 'ORGANIZATION', can_manage_accounts: false },
    );
    expect(fixture.componentInstance.canImportStatements()).toBeFalse();
    expect(templateButton(root)).toBeNull();
    expect(importButton(root)).not.toBeNull();
  });

  it('«Importar» abre el importador y «Carga con plantilla», el modal de siempre', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importButton(root)!.click();
    await settle(fixture);
    expect(open).toHaveBeenCalledOnceWith({ target: 'bank_statement' });
    expect(fixture.componentInstance.isImportModalOpen()).toBeFalse();
    templateButton(root)!.click();
    await settle(fixture);
    expect(fixture.componentInstance.isImportModalOpen()).toBeTrue();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('no pregunta por importaciones en curso: la plantilla no las espera', async () => {
    restore = launchTargets(['bank_statement']);
    const root = await render();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(runningLine(root)).toBeNull();
  });
});

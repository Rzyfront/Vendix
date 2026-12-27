import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router, UrlTree } from '@angular/router';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom, Observable, of, Subject, throwError } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ChartAccountLookupService } from '../../../../../../shared/services/chart-account-lookup.service';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';
import {
  ReconciliationAdjustments,
  ReconciliationReview,
  StatementPreview,
} from '../../interfaces/accounting.interface';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import { newBankReconciliationMatch } from './bank-reconciliation-v2.guard';
import { ReconciliationListComponent } from './reconciliation-list.component';
import { ReconciliationAdjustmentsComponent } from './reconciliation-adjustments.component';
import { ReconciliationManualAdjustmentModalComponent } from './reconciliation-manual-adjustment-modal.component';
import { ReconciliationNoteModalComponent } from './reconciliation-note-modal.component';
import { ReconciliationMatchModalComponent } from './reconciliation-match-modal.component';
import { ReconciliationReviewComponent } from './reconciliation-review.component';
import { StatementImportModalComponent } from './statement-import-modal.component';
import { StatementFilesComponent } from './statement-files.component';
import { suggestColumnMapping } from './statement-columns.util';

const ok = <T>(data: T) => of({ success: true, data }) as Observable<any>;

const adjustments = (
  over: Partial<ReconciliationAdjustments> = {},
): ReconciliationAdjustments => ({
  can_adjust: true,
  ai: 'off',
  can_ask_ai: 0,
  causes: [],
  proposals: [],
  applied: [],
  ...over,
});

/** Extracto inventado: 100 + 50 = 150. */
const statementPreview = (
  over: Partial<StatementPreview['statement']> = {},
): StatementPreview => ({
  transactions: [
    {
      date: '2026-11-10T00:00:00.000Z',
      description: 'Pago inventado',
      amount: 50,
      type: 'credit',
    },
  ],
  total_parsed: 1,
  duplicates_found: 0,
  new_transactions: 1,
  errors: [],
  account_number: '0000001234',
  opening_balance: 100,
  closing_balance: 150,
  statement: {
    bank: { code: 'nequi', name: 'Nequi', tested: true },
    account_check: 'match',
    period_start: '2026-11-01',
    period_end: '2026-11-30',
    period_source: 'header',
    read_method: 'rules',
    credits: 50,
    debits: 0,
    gap: 0,
    break_at: null,
    similar: 0,
    problem: null,
    ...over,
  },
});

/** QUI-1330 — pantallas de la conciliación nueva y su interruptor. */
describe('Conciliación bancaria nueva (QUI-1330)', () => {
  let service: jasmine.SpyObj<BankReconciliationService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let settings: jasmine.SpyObj<StoreSettingsService>;
  const allowed = signal(true);
  /** Permisos que le faltan a quien mira. */
  const denied = signal<string[]>([]);
  const owner = signal(false);

  const setup = (enabled = true) => {
    allowed.set(true);
    denied.set([]);
    owner.set(false);
    service = jasmine.createSpyObj<BankReconciliationService>(
      'BankReconciliationService',
      [
        'getCapabilities',
        'getReconciliationReview',
        'getReconciliations',
        'getBankAccounts',
        'getBankAccountScopeContext',
        'createReconciliation',
        'createManualMatch',
        'createGroupMatch',
        'runAutoMatch',
        'unmatch',
        'updateStatementBalances',
        'getStatements',
        'getStatementFileUrl',
        'deleteStatementFile',
        'readStatementWithAi',
        'deleteTransaction',
        'deleteReconciliation',
        'completeReconciliation',
        'previewImport',
        'importStatement',
        'getAdjustments',
        'approveAdjustments',
        'createManualAdjustment',
        'discardAdjustment',
        'explainWithAi',
        'reopenReconciliation',
        'getClosingReport',
      ],
    );
    service.getCapabilities.and.returnValue(
      ok({ enabled, basis: enabled ? 'ledger' : null }),
    );
    service.getReconciliations.and.returnValue(ok([]));
    service.getBankAccounts.and.returnValue(ok([]));
    service.getBankAccountScopeContext.and.returnValue(ok(null));
    service.createReconciliation.and.returnValue(ok({ id: 9 }));
    service.runAutoMatch.and.returnValue(ok({ total_matched: 0 }));
    service.createGroupMatch.and.returnValue(ok({ matched: 1 }));
    service.getAdjustments.and.returnValue(ok(adjustments()));
    service.approveAdjustments.and.returnValue(ok({ entry_numbers: ['AE-9'] }));
    service.discardAdjustment.and.returnValue(ok(null));
    service.createManualAdjustment.and.returnValue(ok({ entry_numbers: ['AE-9'] }));
    settings = jasmine.createSpyObj<StoreSettingsService>(
      'StoreSettingsService',
      ['saveSettingsNow'],
    );
    settings.saveSettingsNow.and.returnValue(ok({}));
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
      'info',
      'warning',
    ]);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: BankReconciliationService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: StoreSettingsService, useValue: settings },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
        {
          provide: ChartAccountLookupService,
          useValue: {
            search: () => of({ items: [], total: 0, hasMore: false }),
            resolveById: (id: number) =>
              of({ id, code: '530505', name: 'Comisiones', accepts_entries: true }),
          },
        },
        { provide: AuthFacade, useValue: { isOwner: () => owner(), hasPermission: (p: string) => allowed() && !denied().includes(p) } },
        {
          provide: BulkUploadLogService,
          useValue: { confirmDuplicate: () => Promise.resolve(true) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => Promise.resolve(),
            format: (value: number) => `$${value}`,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '1' }) } },
        },
      ],
    });
  };

  describe('interruptor', () => {
    const matches = () =>
      firstValueFrom(
        TestBed.runInInjectionContext(
          () =>
            newBankReconciliationMatch({} as never, []) as Observable<boolean | UrlTree>,
        ),
      );

    const unreadable = () =>
      throwError(() => ({
        error: { error_code: 'BANK_RECONCILIATION_SETTINGS_UNREADABLE' },
      }));
    const notice =
      'No pudimos leer la configuración de la conciliación bancaria. Intenta de nuevo en un momento.';

    it('apagado usa la pantalla de siempre', async () => {
      setup(false);
      expect(await matches()).toBeFalse();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('si no se puede leer avisa y vuelve a la lista (QUI-1438)', async () => {
      setup();
      service.getCapabilities.and.returnValue(unreadable());
      expect(String(await matches())).toBe(
        '/admin/accounting/bank-reconciliation/reconciliations',
      );
      expect(toast.error).toHaveBeenCalledOnceWith(notice);
    });

    it('la lista avisa y no deja crear hasta poder leerlo', () => {
      setup();
      service.getBankAccountScopeContext.and.returnValue(
        ok({ can_manage_accounts: true }),
      );
      service.getCapabilities.and.returnValue(unreadable());
      const list = TestBed.createComponent(
        ReconciliationListComponent,
      ).componentInstance;
      expect(toast.error).toHaveBeenCalledOnceWith(notice);
      service.getCapabilities.and.returnValue(
        ok({ enabled: true, basis: 'ledger' }),
      );
      list.openCreateModal();
      expect(list.isCreateModalOpen()).toBeFalse();
      expect(list.newFlow()).toBeTrue();
      list.openCreateModal();
      expect(list.isCreateModalOpen()).toBeTrue();
    });

    it('encendido usa la nueva', async () => {
      setup();
      expect(await matches()).toBeTrue();
    });
  });

  describe('H1 · crear', () => {
    const create = (balance: string | null) => {
      const component = TestBed.createComponent(
        ReconciliationListComponent,
      ).componentInstance;
      const navigate = spyOn(
        TestBed.inject(Router),
        'navigate',
      ).and.resolveTo(true);
      component.newRecForm = {
        bank_account_id: 100,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        opening_balance: null,
        statement_balance: balance,
      };
      component.createReconciliation();
      return navigate;
    };

    it('pide el saldo del extracto y lo envía', () => {
      setup();
      create(null);
      expect(service.createReconciliation).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(
        'Escribe el saldo final del extracto',
      );
    });

    it('un saldo en cero es válido y abre la conciliación creada', () => {
      setup();
      const navigate = create('0');
      expect(service.createReconciliation).toHaveBeenCalledOnceWith({
        bank_account_id: 100,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        statement_balance: 0,
      });
      expect(navigate).toHaveBeenCalledWith([
        '/admin/accounting/bank-reconciliation/reconciliations',
        9,
      ]);
      expect(service.runAutoMatch).toHaveBeenCalledOnceWith(9);
    });

    it('si no se pudo cruzar sola, la abre igual', () => {
      setup();
      service.runAutoMatch.and.returnValue(throwError(() => new Error('x')));
      expect(create('0')).toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('apagado envía lo mismo que hoy', () => {
      setup(false);
      create('500');
      expect(service.createReconciliation).toHaveBeenCalledOnceWith({
        bank_account_id: 100,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
      });
      expect(service.runAutoMatch).not.toHaveBeenCalled();
    });
  });

  it('en el celular también se puede eliminar una abierta, no una completada', () => {
    setup();
    service.getBankAccountScopeContext.and.returnValue(
      ok({ can_manage_accounts: true }),
    );
    const rec = { bank_account_id: 100, statement_balance: 1, difference: 0 };
    service.getReconciliations.and.returnValue(
      ok([
        { ...rec, id: 1, status: 'draft' },
        { ...rec, id: 2, status: 'completed' },
      ]),
    );
    const fixture = TestBed.createComponent(ReconciliationListComponent);
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelectorAll(
        '[aria-label="Eliminar conciliación"]',
      ).length,
    ).toBe(1);
  });

  it('al eliminar dice por qué no se pudo y vuelve a cargar', async () => {
    setup();
    service.getBankAccountScopeContext.and.returnValue(
      ok({ can_manage_accounts: true }),
    );
    service.deleteReconciliation.and.returnValue(
      throwError(() => ({
        error: { error_code: 'BANK_RECONCILIATION_ALREADY_COMPLETED' },
      })),
    );
    dialog.confirm.and.resolveTo(true);
    const list = TestBed.createComponent(
      ReconciliationListComponent,
    ).componentInstance;
    list.onDelete({ id: 1 } as never, new MouseEvent('click'));
    await new Promise((done) => setTimeout(done));
    expect(toast.error).toHaveBeenCalledOnceWith(
      'Esta conciliación bancaria ya se completó y no se puede modificar.',
    );
    expect(service.getReconciliations).toHaveBeenCalledTimes(2);
  });

  it('P11 · permitir reabrir: solo con el interruptor y el permiso, y vuelve si falla', () => {
    setup();
    const list = TestBed.createComponent(
      ReconciliationListComponent,
    ).componentInstance;
    expect(list.canSetReopen()).toBeTrue();
    list.setAllowReopen(false);
    expect(settings.saveSettingsNow).toHaveBeenCalledOnceWith({
      bank_reconciliation: { allow_reopen: false },
    });
    expect(list.allowReopen()).toBeFalse();
    settings.saveSettingsNow.and.returnValue(throwError(() => new Error('x')));
    list.setAllowReopen(true);
    expect(list.allowReopen()).toBeFalse();
    TestBed.resetTestingModule();
    setup(false);
    expect(
      TestBed.createComponent(
        ReconciliationListComponent,
      ).componentInstance.canSetReopen(),
    ).toBeFalse();
  });

  it('unos centavos de diferencia se muestran, solo en la conciliación nueva', () => {
    const decimals = (difference: number) =>
      TestBed.createComponent(
        ReconciliationListComponent,
      ).componentInstance.differenceDecimals({ difference } as never);
    setup();
    expect(decimals(0.4)).toBe(2);
    expect(decimals(40)).toBe(0);
    TestBed.resetTestingModule();
    setup(false);
    expect(decimals(0.4)).toBe(0);
  });

  it('una diferencia desconocida no sale como descuadre', () => {
    setup();
    const list = TestBed.createComponent(
      ReconciliationListComponent,
    ).componentInstance;
    const classOf = (difference_to_explain: number | null) =>
      list.differenceClass({ difference_to_explain } as never);
    expect(classOf(null)).toBe('text-text-secondary');
    expect(classOf(0)).toBe('text-success');
    expect(classOf(5)).toBe('text-error');
  });

  describe('H2 · columnas del extracto', () => {
    it('reconoce tildes, débito y crédito separados, fecha y miles', () => {
      expect(
        suggestColumnMapping(
          ['Fecha', 'Descripción', 'Valor débito', 'Valor crédito'],
          [
            {
              Fecha: '10/11/2026',
              Descripción: 'Pago QR',
              'Valor débito': '',
              'Valor crédito': '20.000',
            },
          ],
        ),
      ).toEqual(
        jasmine.objectContaining({
          date_column: 'Fecha',
          description_column: 'Descripción',
          amount_column: '',
          debit_column: 'Valor débito',
          credit_column: 'Valor crédito',
          date_format: 'DD/MM/YYYY',
          decimal_separator: ',',
        }),
      );
    });

    it('el separador decimal sale de todas las filas, no de la primera', () => {
      const separator = (...values: string[]) =>
        suggestColumnMapping(
          ['Fecha', 'Concepto', 'Valor'],
          values.map((Valor) => ({ Fecha: '', Concepto: '', Valor })),
        ).decimal_separator;
      expect(separator('20000', '1234,5')).toBe(',');
      expect(separator('20,000', '1234.5')).toBe('.');
      expect(separator('20.000', '1234.5')).toBe('.');
      expect(separator('1.234.567')).toBe(',');
      expect(separator('-20.000')).toBe(',');
      expect(separator('20000')).toBe('.');
    });

    it('lee todas las filas del archivo para proponer las columnas', async () => {
      setup();
      const fixture = TestBed.createComponent(StatementImportModalComponent);
      fixture.componentRef.setInput('newFlow', true);
      const modal = fixture.componentInstance;
      const rows = Array.from({ length: 8 }, () => '10/11/2026;Pago;20000');
      modal.onFileSelected(
        new File(
          [['Fecha;Concepto;Valor', ...rows, '10/11/2026;Pago;1234,5'].join('\n')],
          'extracto.csv',
        ),
      );
      for (let i = 0; i < 50 && !modal.previewRows().length; i++) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(modal.columnMapping.decimal_separator).toBe(',');
    });

    it('usa lo guardado en la cuenta solo si el archivo trae esas columnas', () => {
      const saved = {
        date_column: 'Dia',
        description_column: 'Texto',
        amount_column: 'Total',
      };
      expect(
        suggestColumnMapping(['Dia', 'Texto', 'Total'], [], saved),
      ).toEqual(jasmine.objectContaining(saved));
      expect(
        suggestColumnMapping(['Fecha', 'Concepto', 'Valor'], [], saved),
      ).toEqual(
        jasmine.objectContaining({
          date_column: 'Fecha',
          amount_column: 'Valor',
        }),
      );
    });

    it('«Siguiente» se enciende y la elección viaja con el archivo', async () => {
      setup();
      service.previewImport.and.returnValue(ok(statementPreview()));
      service.importStatement.and.returnValue(
        ok({ imported: 1, duplicates_skipped: 0, errors: [] }),
      );
      const fixture = TestBed.createComponent(StatementImportModalComponent);
      fixture.componentRef.setInput('newFlow', true);
      const modal = fixture.componentInstance;
      expect(modal.canAdvanceStep0()).toBeFalse();

      const file = new File(['x'], 'extracto.csv');
      modal.selectedFile.set(file);
      modal.previewHeaders.set(['Fecha', 'Concepto', 'Valor']);
      modal.selectedAccountId = 100;
      modal.accountChosen.set(100);
      expect(modal.canAdvanceStep0()).toBeTrue();

      modal.goToStep1();
      expect(modal.canAdvanceStep1()).toBeTrue();
      await modal.readStatement();
      await modal.executeImport();

      expect(service.importStatement).toHaveBeenCalledOnceWith(
        100,
        file,
        jasmine.objectContaining({
          date_column: 'Fecha',
          description_column: 'Concepto',
          amount_column: 'Valor',
        }),
        { opening_balance: 100, closing_balance: 150 },
      );
    });
  });

  describe('E1 · extracto en PDF o Excel', () => {
    let fixture: ComponentFixture<StatementImportModalComponent>;
    const pdf = new File(['x'], 'extracto-inventado.pdf');
    const account = {
      id: 100,
      name: 'Principal',
      bank_name: 'Nequi',
      account_number: '0000001234',
      status: 'active',
    };
    const failure = (error_code: string, details?: object) =>
      throwError(() => ({ error: { error_code, details } }));

    const open = (preview?: StatementPreview) => {
      setup();
      if (preview) service.previewImport.and.returnValue(ok(preview));
      service.getStatements.and.returnValue(ok([]));
      service.importStatement.and.returnValue(
        ok({ imported: 1, duplicates_skipped: 0, errors: [] }),
      );
      fixture = TestBed.createComponent(StatementImportModalComponent);
      fixture.componentRef.setInput('newFlow', true);
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('bankAccounts', [account]);
      const modal = fixture.componentInstance;
      modal.selectedAccountId = 100;
      modal.onAccountChosen(100);
      modal.onFileSelected(pdf);
      return modal;
    };
    const screen = () => {
      fixture.detectChanges();
      return document.body.textContent!.replace(/\s+/g, ' ');
    };

    it('apagado no acepta PDF; encendido sí', () => {
      const modal = open();
      expect(modal.selectedFile()).toBe(pdf);
      fixture.componentRef.setInput('newFlow', false);
      modal.selectedFile.set(null);
      modal.onFileSelected(pdf);
      expect(modal.selectedFile()).toBeNull();
      expect(modal.accept()).toBe('.csv,.txt,.ofx,.qfx');
    });

    it('muestra banco, cuenta y periodo antes de cargar nada', async () => {
      const modal = open(statementPreview());
      await modal.readStatement();
      const seen = screen();
      expect(seen).toContain('Nequi');
      expect(seen).toContain('Termina en 1234');
      expect(seen).toContain('1/11/2026 – 30/11/2026');
      expect(seen).toContain('Cargar 1 movimiento');
      expect(service.importStatement).not.toHaveBeenCalled();
    });

    it('pide la clave, la manda y la olvida', async () => {
      const modal = open();
      service.previewImport.and.returnValue(
        failure('BANK_STATEMENT_PASSWORD_REQUIRED'),
      );
      await modal.readStatement();
      expect(screen()).toContain('Clave del PDF');
      expect(modal.canAdvanceStep0()).toBeFalse();

      modal.password.set('1234');
      service.previewImport.and.returnValue(
        failure('BANK_STATEMENT_PASSWORD_INCORRECT'),
      );
      await modal.readStatement();
      expect(modal.password()).toBe('');
      expect(modal.error()).toContain('clave');

      modal.password.set('5678');
      service.previewImport.and.returnValue(ok(statementPreview()));
      await modal.readStatement();
      expect(service.previewImport.calls.mostRecent().args[3]).toEqual({
        password: '5678',
      });
      await modal.executeImport();
      expect(service.importStatement.calls.mostRecent().args[3]).toEqual({
        password: '5678',
        opening_balance: 100,
        closing_balance: 150,
      });
      expect(modal.password()).toBe('');
    });

    it('no deja cargar si los saldos no cuadran y sí al corregirlos', async () => {
      const preview = statementPreview();
      const modal = open({ ...preview, closing_balance: 170.5 });
      await modal.readStatement();
      expect(screen()).toContain('No cuadra por $20.5');
      expect(modal.canImport()).toBeFalse();
      await modal.executeImport();
      expect(service.importStatement).not.toHaveBeenCalled();
      modal.closingBalance.set(null);
      expect(modal.canImport()).toBeFalse();
      modal.closingBalance.set('150');
      expect(modal.canImport()).toBeTrue();
    });

    it('no deja cargar el extracto de otra cuenta aunque cuadre', async () => {
      const preview = statementPreview({ problem: 'account_mismatch' });
      const modal = open(preview);
      await modal.readStatement();
      expect(screen()).toContain('El extracto es de otra cuenta');
      expect(modal.canImport()).toBeFalse();
    });

    it('los parecidos solo entran si la persona lo marca', async () => {
      const modal = open({
        ...statementPreview({ similar: 2 }),
        new_transactions: 0,
      });
      await modal.readStatement();
      expect(modal.canImport()).toBeFalse();
      expect(screen()).toContain('2 movimientos se parecen');
      modal.includeSimilar.set(true);
      expect(modal.importLabel()).toBe('Cargar 2 movimientos');
      await modal.executeImport();
      expect(service.importStatement.calls.mostRecent().args[3]).toEqual(
        jasmine.objectContaining({ include_similar: true, similar_seen: 2 }),
      );
    });

    it('con líneas sin leer no deja cambiar el saldo impreso', async () => {
      const modal = open({
        ...statementPreview({
          problem: 'balances_mismatch',
          gap: 20,
          balances_locked: { opening: false, closing: true },
        }),
        closing_balance: 170,
      });
      await modal.readStatement();
      screen();
      await fixture.whenStable();
      expect(screen()).toContain('Hay líneas sin leer');
      const locked = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          'vendix-statement-review-step input',
        ),
      ).filter((input) => input.disabled);
      expect(locked.length).toBe(1);
    });

    it('si el archivo nombra otro banco avisa, pero deja cargar', async () => {
      const modal = open(statementPreview({ other_bank: 'Davivienda' }));
      await modal.readStatement();
      expect(screen()).toContain('El archivo nombra a Davivienda');
      expect(modal.canImport()).toBeTrue();
    });

    it('ofrece la IA solo con formato desconocido y saldo disponible', async () => {
      const modal = open();
      for (const ai of ['off', 'no_quota']) {
        service.previewImport.and.returnValue(
          failure('BANK_STATEMENT_NOT_RECOGNIZED', { ai }),
        );
        await modal.readStatement();
        expect(screen()).not.toContain('Leer con IA');
      }
      service.previewImport.and.returnValue(
        failure('BANK_STATEMENT_NOT_RECOGNIZED', { ai: 'available' }),
      );
      await modal.readStatement();
      expect(screen()).toContain('Leer con IA');
      expect(service.readStatementWithAi).not.toHaveBeenCalled();

      service.readStatementWithAi.and.returnValue(of({}));
      service.previewImport.and.returnValue(
        ok(statementPreview({ read_method: 'ai' })),
      );
      await modal.readWithAi();
      expect(screen()).toContain('Lo leyó la IA');
      expect(service.importStatement).not.toHaveBeenCalled();
    });

    it('ignora lo que llega después de cerrar', async () => {
      const modal = open();
      const late = new Subject<any>();
      service.previewImport.and.returnValue(late);
      const pending = modal.readStatement();
      modal.onCancel();
      late.next({ data: statementPreview() });
      late.complete();
      await pending;
      expect(modal.preview()).toBeNull();
      expect(modal.currentStep()).toBe(0);
    });

    it('un error al cargar se ve y no pierde lo revisado', async () => {
      const modal = open(statementPreview());
      await modal.readStatement();
      service.importStatement.and.returnValue(
        failure('BANK_STATEMENT_NOT_CONFIRMED'),
      );
      await modal.executeImport();
      expect(screen()).toContain('no se puede cargar todavía');
      expect(modal.preview()).not.toBeNull();
      expect(modal.importing()).toBeFalse();
    });

    it('baja y borra el original; sin permiso no se puede borrar', async () => {
      const file = {
        id: 5,
        file_name: 'noviembre-inventado.pdf',
        period_start: '2026-11-01T00:00:00.000Z',
        period_end: '2026-11-30T00:00:00.000Z',
        has_file: true,
      };
      setup();
      service.getStatements.and.returnValue(
        ok([file, { ...file, id: 6, file_name: 'borrado.pdf', has_file: false }]),
      );
      service.getStatementFileUrl.and.returnValue(ok({ url: 'https://x.test/a' }));
      service.deleteStatementFile.and.returnValue(of(undefined));
      dialog.confirm.and.resolveTo(true);
      const files = TestBed.createComponent(StatementFilesComponent);
      files.componentRef.setInput('accountId', 100);
      const opened = spyOn(files.componentInstance, 'openUrl');
      files.detectChanges();
      const host = files.nativeElement as HTMLElement;
      expect(host.textContent).toContain('noviembre-inventado.pdf');
      expect(host.textContent).not.toContain('borrado.pdf');

      files.componentInstance.download(file);
      expect(opened).toHaveBeenCalledOnceWith('https://x.test/a');
      await files.componentInstance.remove(file);
      files.detectChanges();
      expect(service.deleteStatementFile).toHaveBeenCalledOnceWith(5);
      expect(host.textContent).not.toContain('noviembre-inventado.pdf');

      allowed.set(false);
      const other = TestBed.createComponent(StatementFilesComponent);
      other.componentRef.setInput('accountId', 100);
      other.detectChanges();
      expect(
        other.nativeElement.querySelector('[aria-label^="Descargar"]'),
      ).not.toBeNull();
      expect(
        other.nativeElement.querySelector('[aria-label^="Borrar"]'),
      ).toBeNull();
    });
  });

  describe('revisión', () => {
    let fixture: ComponentFixture<ReconciliationReviewComponent>;

    const review = (
      over: Partial<ReconciliationReview> = {},
    ): ReconciliationReview =>
      ({
        id: 1,
        bank_account_id: 100,
        period_start: '2026-11-01T00:00:00.000Z',
        period_end: '2026-11-30T00:00:00.000Z',
        status: 'draft',
        basis: 'ledger',
        opening_balance: 0,
        statement_balance: 100,
        reconciled_balance: 0,
        difference: 100,
        previous_method: false,
        can_operate: true,
        can_complete: false,
        books: { status: 'ok', balance: 70, difference: 30 },
        matches: [],
        bank_transactions: [
          {
            id: 1,
            description: 'Pago QR',
            amount: 100,
            type: 'credit',
            transaction_date: '2026-11-10T00:00:00.000Z',
            match_id: null,
            is_matched: false,
          },
        ],
        supports: [
          {
            kind: 'entry',
            id: 7,
            date: '2026-11-10',
            label: 'AE-7',
            description: '',
            amount: 100,
            type: 'credit',
            required: true,
            selectable: true,
          },
          {
            kind: 'entry',
            id: 8,
            date: '2026-11-20',
            label: 'AE-8',
            description: '',
            amount: 30,
            type: 'debit',
            required: true,
            selectable: true,
          },
        ],
        summary: {
          matched: 0,
          unmatched_bank: 1,
          unmatched_accounting: 2,
          difference: 100,
        },
        ...over,
      }) as ReconciliationReview;

    const render = (over: Partial<ReconciliationReview> = {}) => {
      setup();
      service.getReconciliationReview.and.returnValue(ok(review(over)));
      fixture = TestBed.createComponent(ReconciliationReviewComponent);
      fixture.detectChanges();
      return fixture.componentInstance;
    };
    const text = () =>
      (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    const all = (id: string) =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          `[data-testid="${id}"]`,
        ),
      );
    const button = (label: string) =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('button'),
      ).find((item) => item.textContent?.trim() === label);

    it('H3 y H5 · muestra los movimientos del banco y el saldo en libros', () => {
      render();
      expect(all('bank-line').length).toBe(1);
      expect(text()).toContain('Saldo en libros$70');
      expect(text()).toContain('Diferencia$30');
    });

    it('H4 · «Completar» se apaga si la cuenta no se puede comparar', () => {
      render({ can_complete: true });
      expect(button('Completar')?.disabled).toBeFalse();
      TestBed.resetTestingModule();
      render({
        books: {
          status: 'missing_ledger_account',
          balance: null,
          difference: null,
        },
      });
      expect(button('Completar')?.disabled).toBeTrue();
    });

    const suggestion = {
      line_ids: [1],
      supports: [{ kind: 'entry' as const, id: 7 }],
      confidence: 0.75,
      reason: 'Mismo valor y mismo día; hay otro igual',
    };
    const match = (id: number, over: object = {}) => ({
      id,
      match_type: 'auto',
      confidence_score: 0.75,
      supported: true,
      probable: false,
      group_key: `match:${id}`,
      match_reason: null,
      bank_transaction: { ...review().bank_transactions[0], id },
      supports: [
        {
          kind: 'entry',
          id,
          label: `AE-${id}`,
          description: '',
          amount: 100,
          type: 'credit',
        },
      ],
      ...over,
    });
    const tab = (name: string) => {
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          '[role="tab"]',
        ),
      )
        .find((item) => item.textContent!.includes(name))!
        .click();
      fixture.detectChanges();
    };

    it('E2 · reparte en Cruzados, Por revisar y Sin explicación', () => {
      const [line] = review().bank_transactions;
      render({
        matches: [match(5)] as never,
        bank_transactions: [
          { ...line, id: 5, match_id: 5, is_matched: true },
          { ...line, suggestions: [suggestion] },
          { ...line, id: 2, description: 'Cuota de manejo' },
        ],
      });
      expect(text()).toContain('Cruzados (1)');
      expect(text()).toContain('Por revisar (1)');
      // La cuota de manejo y AE-8; AE-7 ya se ve como candidato.
      expect(text()).toContain('Sin explicación (2)');
      expect(all('review-line').length).toBe(1);
      expect(all('suggestion')[0].textContent).toContain(suggestion.reason);
      tab('Sin explicación');
      expect(all('bank-line')[0].textContent).toContain('Cuota de manejo');
      expect(all('support').length).toBe(1);
    });

    it('E2 · un candidato se cruza con un toque', () => {
      const [line] = review().bank_transactions;
      render({ bank_transactions: [{ ...line, suggestions: [suggestion] }] });
      expect(service.createGroupMatch).not.toHaveBeenCalled();
      button('Cruzar')!.click();
      expect(service.createGroupMatch).toHaveBeenCalledOnceWith(1, {
        bank_transaction_ids: [1],
        supports: [{ kind: 'entry', id: 7 }],
      });
    });

    it('E2 · lo probable se distingue, se filtra y se deshace con un toque', () => {
      const component = render({
        bank_transactions: [],
        supports: [],
        matches: [
          match(1),
          match(2, { probable: true, match_reason: 'Mismo valor, 2 días' }),
        ] as never,
      });
      service.unmatch.and.returnValue(ok(null));
      expect(all('match').length).toBe(2);
      button('Probables (1)')!.click();
      fixture.detectChanges();
      expect(all('match').length).toBe(1);
      expect(all('match')[0].textContent).toContain('Probable');
      expect(all('match')[0].textContent).toContain('Mismo valor, 2 días');
      all('match')[0]
        .querySelector<HTMLElement>('[aria-label="Deshacer cruce"]')!
        .click();
      expect(service.unmatch).toHaveBeenCalledOnceWith(1, 2);
      expect(component.activeTab()).toBe('matched');
    });

    it('E2 · varios movimientos con un registro son un solo cruce', () => {
      const shared = { group_key: 'entry:9', supports: match(9).supports };
      render({
        bank_transactions: [],
        supports: [],
        matches: [match(1, shared), match(2, shared)] as never,
      });
      expect(all('match').length).toBe(1);
      expect(text()).toContain('Cruzados (1)');
      expect(text().match(/AE-9/g)?.length).toBe(1);
    });

    it('E2 · un cruce que dejó de valer pasa a Por revisar', () => {
      const [line] = review().bank_transactions;
      render({
        bank_transactions: [{ ...line, match_id: 1 }],
        matches: [match(1, { supported: false })] as never,
      });
      expect(text()).toContain('Por revisar (1)');
      expect(all('match')[0].textContent).toContain('ya no es válido');
    });

    it('H7 · a mano: uno a varios, solo con la suma exacta', () => {
      const [entry] = review().supports;
      const component = render({
        supports: [
          { ...entry, amount: 60.1 },
          { ...entry, id: 8, label: 'AE-8', amount: 39.9 },
          { ...entry, id: 9, label: 'AE-9', selectable: false },
        ],
      });
      button('Buscar registros')!.click();
      fixture.detectChanges();
      const options = () =>
        Array.from(
          document.querySelectorAll<HTMLInputElement>(
            '[data-testid="match-option"] input',
          ),
        );
      const left = () =>
        document
          .querySelector('[data-testid="remaining"]')!
          .textContent!.replace(/\s+/g, ' ');
      const modal = fixture.debugElement.query(
        By.directive(ReconciliationMatchModalComponent),
      ).componentInstance as ReconciliationMatchModalComponent;
      expect(options().length).toBe(2);
      expect(left()).toContain('Falta por explicar $100');
      options()[0].click();
      fixture.detectChanges();
      expect(left()).toContain('Falta por explicar $39.9');
      modal.confirm();
      expect(service.createGroupMatch).not.toHaveBeenCalled();
      options()[1].click();
      fixture.detectChanges();
      expect(left()).toContain('Suma exacta');
      modal.confirm();
      expect(service.createGroupMatch).toHaveBeenCalledOnceWith(1, {
        bank_transaction_ids: [1],
        supports: [
          { kind: 'entry', id: 7 },
          { kind: 'entry', id: 8 },
        ],
      });
      expect(component.picker()).toBeNull();
    });

    it('E2 · a mano: un registro con varios movimientos', () => {
      const [line] = review().bank_transactions;
      const [entry] = review().supports;
      const component = render({
        bank_transactions: [
          { ...line, amount: 40 },
          { ...line, id: 2, amount: 60 },
          { ...line, id: 3, blocked_by: 'other_reconciliation' },
        ],
      });
      component.openPicker({ support: entry });
      expect(component.pickerOptions().map((item) => item.key)).toEqual([
        '1',
        '2',
      ]);
      component.matchPicked(['1', '2']);
      expect(service.createGroupMatch).toHaveBeenCalledOnceWith(1, {
        bank_transaction_ids: [1, 2],
        supports: [{ kind: 'entry', id: 7 }],
      });
    });

    it('H12 · avisa si la cuenta no tiene cuenta contable', () => {
      render({
        books: {
          status: 'missing_ledger_account',
          balance: null,
          difference: null,
        },
      });
      expect(text()).toContain('no tiene cuenta contable asignada');
      expect(button('Cruce automático')?.disabled).toBeTrue();
    });

    it('avisa si las cifras del extracto no cuadran, también al completar', async () => {
      const component = render({ can_complete: true, statement_gap: -50 });
      expect(all('notice').length).toBe(1);
      expect(text()).toContain('hay $50 de diferencia');
      dialog.confirm.and.resolveTo(false);
      await component.complete();
      expect(dialog.confirm.calls.mostRecent().args[0].message).toContain(
        'hay $50 de diferencia',
      );
    });

    it('deja corregir los saldos desde el aviso, sin rehacer la conciliación', () => {
      const component = render({ statement_gap: 500 });
      service.updateStatementBalances.and.returnValue(ok({ id: 1 }));
      button('Corregir saldos')!.click();
      expect(component.balancesOpen()).toBeTrue();
      expect(component.openingBalance()).toBe(0);
      component.openingBalance.set('');
      expect(component.balancesReady()).toBeFalse();
      component.openingBalance.set('-500.5');
      component.saveBalances();
      expect(service.updateStatementBalances).toHaveBeenCalledOnceWith(1, {
        opening_balance: -500.5,
        statement_balance: 100,
      });
      expect(component.balancesOpen()).toBeFalse();
    });

    it('en lo cerrado no se corrigen saldos ni se eliminan movimientos', () => {
      render({ status: 'completed', statement_gap: 500 });
      expect(all('bank-line').length).toBe(1);
      expect(button('Corregir saldos')).toBeUndefined();
      expect(
        fixture.nativeElement.querySelector('[aria-label="Eliminar movimiento"]'),
      ).toBeNull();
    });

    it('un movimiento sin cruzar se elimina con confirmación', async () => {
      const component = render();
      service.deleteTransaction.and.returnValue(ok(null));
      const [line] = review().bank_transactions;
      expect(
        fixture.nativeElement.querySelector('[aria-label="Eliminar movimiento"]'),
      ).not.toBeNull();
      dialog.confirm.and.resolveTo(false);
      await component.removeLine(line);
      expect(service.deleteTransaction).not.toHaveBeenCalled();
      dialog.confirm.and.resolveTo(true);
      await component.removeLine(line);
      expect(service.deleteTransaction).toHaveBeenCalledOnceWith(1);
    });

    it('un movimiento de $0 no sale como pendiente', () => {
      const [line] = review().bank_transactions;
      render({ bank_transactions: [{ ...line, amount: 0 }] });
      expect(all('bank-line').length).toBe(0);
      tab('Cruzados');
      expect(all('zero-line')[0].textContent).toContain('No requiere cruce');
    });

    it('dice cuando un registro es de un periodo ya conciliado', () => {
      const [entry] = review().supports;
      render({ supports: [{ ...entry, closed_period: true }] });
      expect(text()).toContain('De un periodo ya conciliado');
    });

    it('sin nada que advertir no muestra avisos', () => {
      render({ statement_gap: 0 });
      expect(all('notice').length).toBe(0);
    });

    it('avisa si hay registros que la tienda no ve: abierta, al completar y cerrada', async () => {
      const warning = 'otra tienda que no se suman aquí';
      const books = {
        status: 'ok' as const,
        balance: 100,
        difference: 0,
        partial: true,
      };
      const component = render({ can_complete: true, books });
      expect(text()).toContain(warning);
      dialog.confirm.and.resolveTo(false);
      await component.complete();
      expect(dialog.confirm.calls.mostRecent().args[0].message).toContain(
        warning,
      );

      TestBed.resetTestingModule();
      render({ status: 'completed', books });
      expect(text()).toContain(warning);
    });

    it('un movimiento que ya usa otra conciliación se ve, pero no se elige', () => {
      const [line] = review().bank_transactions;
      render({
        bank_transactions: [{ ...line, blocked_by: 'other_reconciliation' }],
      });
      expect(text()).toContain('En otra conciliación');
      expect(all('review-line')[0].querySelector('button')).toBeNull();
    });

    it('la reversión de otro periodo se ve, pero no se elige', () => {
      const [entry] = review().supports;
      render({
        supports: [
          { ...entry, selectable: false, blocked_by: 'other_period_reversal' },
        ],
      });
      expect(text()).toContain('Anula un registro de otro periodo');
      expect(all('support')[0].querySelector('button')).toBeNull();
    });

    it('H16 · distingue automático y manual, y muestra 75 %', () => {
      render({
        bank_transactions: [],
        supports: [],
        matches: [
          match(1),
          match(2, { match_type: 'manual', confidence_score: 1 }),
        ] as never,
      });
      const [auto, manual] = all('match').map((item) => item.textContent);
      expect(auto).toContain('Automático · 75 % de confianza');
      expect(manual).toContain('Manual');
      expect(manual).not.toContain('Automático');
    });

    it('sin contabilidad nunca habla de libros', () => {
      render({ basis: 'sales', books: null });
      expect(text()).toContain('Ventas y gastos');
      expect(text()).not.toMatch(/libros|asiento/i);
    });

    it('cerrada con el método anterior: lo dice y no ofrece acciones', () => {
      render({
        status: 'completed',
        previous_method: true,
        basis: null,
        books: null,
      });
      expect(text()).toContain('Método anterior');
      expect(button('Completar')).toBeUndefined();
      expect(button('Cruce automático')).toBeUndefined();
    });

    it('quien no concilia la cuenta compartida no ve saldos ni acciones', () => {
      render({
        can_operate: false,
        statement_balance: null,
        reconciled_balance: null,
        difference: null,
        books: null,
      });
      expect(all('balances').length).toBe(0);
      expect(button('Completar')).toBeUndefined();
    });

    it('completar pide confirmación', async () => {
      const component = render({ can_complete: true });
      service.completeReconciliation.and.returnValue(ok({}));
      dialog.confirm.and.resolveTo(false);
      await component.complete();
      expect(service.completeReconciliation).not.toHaveBeenCalled();
      dialog.confirm.and.resolveTo(true);
      await component.complete();
      expect(service.completeReconciliation).toHaveBeenCalledOnceWith(
        1,
        undefined,
      );
    });

    const child = <T>(type: new (...args: never[]) => T): T =>
      fixture.debugElement.query(By.directive(type)).componentInstance as T;
    const fee = (over: object = {}) => ({
      key: 'bank_fee',
      concept: 'bank_fee',
      label: 'Comisión del banco',
      reason: 'La descripción dice comisión',
      source: 'rules' as const,
      confidence: 0.95,
      amount: -30,
      bank_transaction_ids: [1, 2],
      supports: [],
      account: { id: 50, code: '530505', name: 'Comisiones' },
      account_fixed: false,
      ...over,
    });
    const feeLines = [1, 2].map((id) => ({
      ...review().bank_transactions[0],
      id,
      description: `Cuota ${id}`,
      amount: id * 10,
      type: 'debit' as const,
    }));
    const renderAdjustments = (over: Partial<ReconciliationAdjustments>) => {
      const component = render({ bank_transactions: feeLines });
      service.getAdjustments.and.returnValue(ok(adjustments(over)));
      component.load();
      fixture.detectChanges();
      return component;
    };

    it('E4 · con pendientes se cierra con una nota y se ve qué queda', async () => {
      const component = render();
      service.completeReconciliation.and.returnValue(ok({}));
      await component.complete();
      fixture.detectChanges();
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(all('pending-item').length).toBe(3);
      const modal = child(ReconciliationNoteModalComponent);
      modal.confirm();
      expect(service.completeReconciliation).not.toHaveBeenCalled();
      modal.text.set('  Llegan en diciembre ');
      modal.confirm();
      expect(service.completeReconciliation).toHaveBeenCalledOnceWith(
        1,
        'Llegan en diciembre',
      );
      fixture.detectChanges();
      expect(component.noteFor()).toBeNull();
    });

    it('E4 · si el cierre falla, la nota no se pierde', async () => {
      const component = render();
      service.completeReconciliation.and.returnValue(
        throwError(() => new Error('x')),
      );
      await component.complete();
      fixture.detectChanges();
      const modal = child(ReconciliationNoteModalComponent);
      modal.text.set('Nota');
      modal.confirm();
      fixture.detectChanges();
      expect(child(ReconciliationNoteModalComponent).text()).toBe('Nota');
    });

    it('E4 · la nota no tapa un cruce que ya no es válido', async () => {
      const component = render({ has_invalid_matches: true });
      await component.complete();
      expect(component.noteFor()).toBeNull();
      expect(component.activeTab()).toBe('review');
      expect(toast.warning).toHaveBeenCalled();
    });

    const closed: Partial<ReconciliationReview> = {
      status: 'completed',
      can_reopen: true,
      bank_transactions: [],
      supports: [],
      closing_pending: {
        bank: [{ date: '2026-11-29', description: 'Abono suelto', amount: 80 }],
        records: [
          { date: '2026-11-30', label: 'AE-3', description: '', amount: -20 },
        ],
      },
      closings: [
        {
          id: 4,
          closed_at: '2026-12-02T15:00:00.000Z',
          closed_by: 'Persona inventada',
          note: 'Llegan en diciembre',
          reopened_at: null,
          reopened_by: null,
          reopen_reason: null,
        },
      ],
    };

    it('E4 · lo cerrado muestra su nota y lo que quedó pendiente', () => {
      render(closed);
      expect(all('closing')[0].textContent).toContain('Llegan en diciembre');
      tab('Sin explicación (2)');
      expect(all('closed-pending').length).toBe(2);
      expect(button('Completar')).toBeUndefined();
      expect(all('balances')[0].textContent).toMatch(/Sin cruzar\s*2/);
    });

    it('E4 · reabrir pide un motivo; sin permiso no aparece', () => {
      const component = render(closed);
      service.reopenReconciliation.and.returnValue(ok({}));
      button('Reabrir')!.click();
      fixture.detectChanges();
      const modal = child(ReconciliationNoteModalComponent);
      modal.text.set('uno');
      modal.confirm();
      expect(service.reopenReconciliation).not.toHaveBeenCalled();
      modal.text.set('Faltó un pago');
      modal.confirm();
      expect(service.reopenReconciliation).toHaveBeenCalledOnceWith(
        1,
        'Faltó un pago',
      );
      expect(component.noteFor()).toBeNull();

      TestBed.resetTestingModule();
      render({ ...closed, can_reopen: false });
      expect(button('Reabrir')).toBeUndefined();
      TestBed.resetTestingModule();
      render(closed);
      allowed.set(false);
      fixture.componentInstance.review.set(review(closed));
      fixture.detectChanges();
      expect(button('Reabrir')).toBeUndefined();
    });

    it('E4 · dos toques descargan un solo informe', () => {
      const component = render(closed);
      const blob = new Subject<Blob>();
      service.getClosingReport.and.returnValue(blob);
      component.downloadReport(4);
      component.downloadReport(4);
      expect(service.getClosingReport.calls.allArgs()).toContain([1, 4]);
      expect(component.downloading()).toBeTrue();
      blob.error(new Error('x'));
    });

    it('E3 · un ajuste por concepto: detalle, dejar por fuera y aprobar', async () => {
      renderAdjustments({ proposals: [fee()] });
      tab('Ajustes (1)');
      expect(all('proposal-amount')[0].textContent).toContain('-$30');
      const list = child(ReconciliationAdjustmentsComponent);
      list.toggleOpen('bank_fee');
      list.toggleLine(1);
      fixture.detectChanges();
      expect(all('proposal-amount')[0].textContent).toContain('-$20');
      dialog.confirm.and.resolveTo(false);
      await list.approve(list.cards());
      expect(service.approveAdjustments).not.toHaveBeenCalled();
      dialog.confirm.and.resolveTo(true);
      await list.approve(list.cards());
      expect(service.approveAdjustments).toHaveBeenCalledOnceWith(1, [
        {
          key: 'bank_fee',
          bank_transaction_ids: [2],
          account_id: 50,
          amount: -20,
        },
      ]);
    });

    it('E3 · lo que se dejó por fuera sigue por fuera aunque quede solo', async () => {
      renderAdjustments({ proposals: [fee()] });
      tab('Ajustes');
      const list = child(ReconciliationAdjustmentsComponent);
      list.toggle('bank_fee');
      list.toggleLine(1);
      service.getAdjustments.and.returnValue(
        ok(
          adjustments({ proposals: [fee({ bank_transaction_ids: [1], amount: -10 })] }),
        ),
      );
      (fixture.componentInstance as any).load();
      fixture.detectChanges();
      const [card] = list.cards();
      expect(card.ready).toBeFalse();
      expect(list.chosen()).toEqual([]);
      dialog.confirm.and.resolveTo(true);
      await list.approve([card]);
      expect(service.approveAdjustments).not.toHaveBeenCalled();
      list.toggleLine(1);
      expect(list.cards()[0].ready).toBeTrue();
    });

    it('E3 · un traslado muestra los dos movimientos sin abrir nada', () => {
      renderAdjustments({
        proposals: [
          fee({
            key: 'transfer:1:9',
            concept: 'transfer',
            bank_transaction_ids: [1],
            amount: -10,
            account_fixed: true,
            counterpart: {
              bank_account_name: 'Davivienda',
              date: '2026-11-11',
              description: 'TRANSFERENCIA DE CLIENTE',
            },
          }),
        ],
      });
      tab('Ajustes');
      const text = all('proposal')[0].textContent;
      expect(text).toContain('Cuota 1');
      expect(text).not.toContain('1 movimiento');
      const other = all('counterpart')[0].textContent;
      expect(other).toContain('TRANSFERENCIA DE CLIENTE');
      expect(other).toContain('Davivienda · 11/11/2026');
      expect(other).toContain('+$10');
    });

    it('E3 · un gasto ya registrado se ve junto al movimiento del banco sin abrir nada', () => {
      renderAdjustments({
        proposals: [
          fee({
            key: 'expense:1202',
            concept: 'recorded_expense',
            bank_transaction_ids: [1],
            amount: -10,
            account_fixed: true,
            recorded: [
              {
                id: 1202,
                label: 'Gasto #12',
                description: 'Cuota de manejo',
                date: '2026-11-06',
                amount: 10,
              },
            ],
          }),
        ],
      });
      tab('Ajustes');
      const text = all('proposal')[0].textContent;
      expect(text).toContain('Cuota 1');
      expect(text).not.toContain('1 movimiento');
      const expense = all('recorded')[0].textContent;
      expect(expense).toContain('Cuota de manejo');
      expect(expense).toContain('Gasto #12 · 06/11/2026');
      expect(all('notice').length).toBe(0);
    });

    it('E3 · avisa de un gasto por el mismo valor', () => {
      renderAdjustments({
        proposals: [fee({ notice: 'Mismo valor que Gasto #12 · Taxi (06/11/2026)' })],
      });
      tab('Ajustes');
      expect(all('notice')[0].textContent).toContain('Gasto #12 · Taxi');
    });

    it('E3 · doble toque en aprobar envía una sola vez', async () => {
      renderAdjustments({ proposals: [fee()] });
      tab('Ajustes');
      const answer = new Subject<any>();
      service.approveAdjustments.and.returnValue(answer);
      dialog.confirm.and.resolveTo(true);
      const list = child(ReconciliationAdjustmentsComponent);
      await Promise.all([list.approve(list.cards()), list.approve(list.cards())]);
      fixture.detectChanges();
      await list.approve(list.cards());
      expect(dialog.confirm).toHaveBeenCalledTimes(1);
      expect(service.approveAdjustments).toHaveBeenCalledTimes(1);
      answer.complete();
    });

    it('E3 · en bloque: solo los que tienen cuenta', async () => {
      renderAdjustments({
        proposals: [
          fee(),
          fee({ key: 'gmf', label: '4×1000', bank_transaction_ids: [2], amount: -20 }),
          fee({ key: 'rounding', bank_transaction_ids: [], amount: 5, account: null }),
        ],
      });
      tab('Ajustes (3)');
      const list = child(ReconciliationAdjustmentsComponent);
      list.toggleAll();
      fixture.detectChanges();
      expect(button('Aprobar (2)')).toBeDefined();
      list.setAccount('rounding', 77);
      list.toggleAll();
      expect(list.chosen().map((card) => card.account_id)).toEqual([50, 50, 77]);
    });

    it('E3 · en bloque: lo que tiene aviso se elige aparte', () => {
      renderAdjustments({
        proposals: [
          fee({ notice: 'Mismo valor que Gasto #12' }),
          fee({ key: 'gmf', label: '4×1000', bank_transaction_ids: [2], amount: -20 }),
        ],
      });
      tab('Ajustes (2)');
      expect(text()).toContain('Elegir los que no tienen aviso');
      const list = child(ReconciliationAdjustmentsComponent);
      const keys = () => list.chosen().map((card) => card.proposal.key);
      list.toggleAll();
      expect(keys()).toEqual(['gmf']);
      expect(list.allSelected()).toBeTrue();
      list.toggle(list.cards()[0].proposal.key);
      expect(keys().length).toBe(2);
      list.toggleAll();
      expect(keys()).toEqual([]);
    });

    it('E3 · el descuento del datáfono se reparte según el soporte', async () => {
      const part = (concept: string, label: string, account: object | null) =>
        ({ concept, label, account }) as any;
      const card = (id: number) =>
        fee({
          key: `card_fee:${id}`,
          concept: 'card_fee',
          label: 'Descuentos de tarjetas o pasarela',
          amount: -30,
          bank_transaction_ids: [id],
          account: null,
          parts: [
            part('card_fee', 'Comisión', { id: 50, code: '530515', name: 'Comisiones' }),
            part('withholding_source', 'Retención en la fuente', null),
          ],
        });
      renderAdjustments({ proposals: [card(1), card(2)] });
      tab('Ajustes (2)');
      const list = child(ReconciliationAdjustmentsComponent);
      // «Elegir todos» no lo toma como comisión por su cuenta.
      expect(list.selectable()).toEqual([]);
      expect(all('left')[0].textContent).toContain('Falta $30');

      list.setPart('card_fee:1', 'card_fee', 20);
      list.setPart('card_fee:1', 'withholding_source', 10);
      fixture.detectChanges();
      expect(list.cards()[0].left).toBe(0);
      expect(list.cards()[0].ready).toBeFalse();
      list.setPartAccount('withholding_source', 60);
      // Una retención sin decir quién la practicó no se aprueba.
      expect(all('withheld-by').length).toBe(1);
      expect(list.cards()[0].ready).toBeFalse();
      list.setWithheldBy('card_fee:1', { name: 'Bancolombia' });
      for (const wrong of ['', '890903', '890.903.938-1', '8909039388']) {
        list.setWithheldBy('card_fee:1', { tax_id: wrong });
        expect(list.cards()[0].ready).withContext(wrong).toBeFalse();
      }
      list.setWithheldBy('card_fee:1', { tax_id: '890.903.938-8' });
      expect(list.cards()[0].ready).toBeTrue();
      // El siguiente abono trae lo último escrito; se puede cambiar.
      expect(list.cards()[1].withheld_by).toBeNull();
      list.setPart('card_fee:2', 'withholding_source', 5);
      expect(list.cards()[1].withheld_by?.name).toBe('Bancolombia');
      list.setWithheldBy('card_fee:2', { name: 'Redeban' });
      expect(list.cards()[0].withheld_by?.name).toBe('Bancolombia');
      list.setPart('card_fee:1', 'card_fee', 25);
      expect(list.cards()[0].ready).toBeFalse();
      list.setPart('card_fee:1', 'card_fee', 20);

      dialog.confirm.and.resolveTo(true);
      await list.approve([list.cards()[0]]);
      expect(service.approveAdjustments).toHaveBeenCalledOnceWith(1, [
        {
          key: 'card_fee:1',
          bank_transaction_ids: [1],
          amount: -30,
          parts: [
            { concept: 'card_fee', account_id: 50, amount: 20 },
            { concept: 'withholding_source', account_id: 60, amount: 10 },
          ],
          withheld_by: { tax_id: '890.903.938-8', name: 'Bancolombia' },
        },
      ]);
    });

    describe('E3 · quién retuvo en un abono ya revisado no cambia por otro', () => {
      const bancolombia = { name: 'Bancolombia', tax_id: '890.903.938-8' };
      const redeban = { name: 'Redeban', tax_id: '830070527' };
      const names = (list: ReconciliationAdjustmentsComponent) =>
        list.cards().map((card) => card.withheld_by?.name);
      const open = () => {
        renderAdjustments({
          proposals: [1, 2, 3].map((id) =>
            fee({
              key: `card_fee:${id}`,
              concept: 'card_fee',
              amount: -30,
              bank_transaction_ids: [id],
              account: null,
              parts: [
                {
                  concept: 'withholding_source',
                  label: 'Retención en la fuente',
                  account: { id: 60, code: '135515', name: 'Retención' },
                },
              ] as any,
            }),
          ),
        });
        tab('Ajustes (3)');
        return child(ReconciliationAdjustmentsComponent);
      };
      const withhold = (list: ReconciliationAdjustmentsComponent, id: number) =>
        list.setPart(`card_fee:${id}`, 'withholding_source', 30);

      it('abono por abono', async () => {
        const list = open();
        withhold(list, 1);
        list.setWithheldBy('card_fee:1', bancolombia);
        withhold(list, 2);
        withhold(list, 3);
        list.setWithheldBy('card_fee:3', redeban);
        expect(names(list)).toEqual(['Bancolombia', 'Bancolombia', 'Redeban']);

        dialog.confirm.and.resolveTo(true);
        await list.approve(list.cards());
        const [, items] = service.approveAdjustments.calls.mostRecent().args as any;
        expect(items.map((item: any) => item.withheld_by)).toEqual([
          bancolombia,
          bancolombia,
          redeban,
        ]);
      });

      it('con todas las retenciones escritas primero', () => {
        const list = open();
        [1, 2, 3].forEach((id) => withhold(list, id));
        list.setWithheldBy('card_fee:1', { name: bancolombia.name });
        list.setWithheldBy('card_fee:1', { tax_id: bancolombia.tax_id });
        expect(names(list)).toEqual(['Bancolombia', 'Bancolombia', 'Bancolombia']);
        list.setWithheldBy('card_fee:3', redeban);
        expect(names(list)).toEqual(['Bancolombia', 'Bancolombia', 'Redeban']);
      });

      it('si ya se eligió, tampoco al corregir el primero', () => {
        const list = open();
        [1, 2, 3].forEach((id) => withhold(list, id));
        list.setWithheldBy('card_fee:1', bancolombia);
        list.toggle('card_fee:2');
        list.setWithheldBy('card_fee:1', redeban);
        expect(names(list)).toEqual(['Redeban', 'Bancolombia', 'Redeban']);
      });
    });

    it('E3 · en bloque dice aparte lo que entra y lo que sale', async () => {
      renderAdjustments({
        proposals: [fee(), fee({ key: 'interest', amount: 12, bank_transaction_ids: [2] })],
      });
      tab('Ajustes');
      dialog.confirm.and.resolveTo(false);
      const list = child(ReconciliationAdjustmentsComponent);
      await list.approve(list.cards());
      expect(dialog.confirm.calls.mostRecent().args[0].message).toContain(
        'Suman +$12 y -$30.',
      );
    });

    it('E3 · un movimiento con sugerencia también se puede ajustar', () => {
      const [line] = review().bank_transactions;
      render({
        bank_transactions: [
          {
            ...line,
            suggestions: [
              {
                line_ids: [1],
                supports: [{ kind: 'entry', id: 7 }],
                confidence: 0.6,
                reason: 'Mismo valor',
              },
            ],
          },
        ],
        later_matched: 40,
      });
      expect(all('review-line').length).toBe(1);
      expect(button('Registrar ajuste')).toBeDefined();
      expect(all('later-matched')[0].textContent).toContain('$40');
    });

    it('E3 · sin permiso de contabilizar se ve, pero no se aprueba', () => {
      renderAdjustments({ proposals: [fee()] });
      allowed.set(false);
      fixture.componentInstance.adjustments.set(
        adjustments({ proposals: [fee()] }),
      );
      tab('Ajustes');
      expect(all('proposal').length).toBe(1);
      expect(button('Aprobar')).toBeUndefined();
      expect(button('Descartar')).toBeUndefined();
    });

    it('T37.7 · quien contabiliza pero no aprueba cruza, ve los ajustes y sabe quién aprueba', () => {
      const component = renderAdjustments({ proposals: [fee()] });
      denied.set(['store:accounting:bank_reconciliation:approve_adjustments']);
      fixture.detectChanges();
      expect(component.canMatch()).toBeTrue();
      tab('Ajustes');
      expect(all('proposal').length).toBe(1);
      expect(text()).toContain('Solo el dueño o el contador pueden aprobar ajustes.');
      expect(button('Aprobar')).toBeUndefined();
      expect(button('Descartar')).toBeUndefined();
      expect(button('Registrar ajuste')).toBeUndefined();
    });

    it('T37.7 · el dueño aprueba siempre y no ve el aviso', () => {
      renderAdjustments({ proposals: [fee()] });
      denied.set(['store:accounting:bank_reconciliation:approve_adjustments']);
      owner.set(true);
      tab('Ajustes');
      expect(button('Aprobar')).toBeDefined();
      expect(all('needs-approver').length).toBe(0);
    });

    it('E3 · sin contabilidad no hay ajustes ni aunque lleguen', () => {
      render({ basis: 'sales', books: null });
      expect(text()).not.toContain('Ajustes');
      expect(button('Registrar ajuste')).toBeUndefined();
    });

    it('E3 · muestra la causa y las ventas posibles, con enlace', () => {
      const component = render({ supports: [] });
      component.adjustments.set(
        adjustments({
          causes: [
            {
              bank_transaction_id: 1,
              kind: 'unrecorded_payment',
              label: 'Pago sin registrar',
              reason: 'Hay una venta por este valor',
              source: 'rules',
              candidates: [{ kind: 'order', id: 12, label: 'Venta 12 por cobrar' }],
            },
          ],
        }),
      );
      tab('Sin explicación');
      expect(all('cause')[0].textContent).toContain('Pago sin registrar');
      expect(all('cause')[0].querySelector('a')!.getAttribute('href')).toBe(
        '/admin/orders/12',
      );
    });

    it('E3 · el gasto del mismo valor se ve en el movimiento y al registrar el ajuste', () => {
      const component = render({ supports: [] });
      component.adjustments.set(
        adjustments({
          causes: [
            {
              bank_transaction_id: 1,
              kind: 'unknown',
              label: 'No sé',
              reason: 'No reconocemos este movimiento',
              notice: 'Mismo valor que Gasto #12',
              source: 'rules',
              candidates: [],
            },
          ],
        }),
      );
      tab('Sin explicación');
      expect(all('cause')[0].textContent).toContain('Mismo valor que Gasto #12');
      button('Registrar ajuste')!.click();
      fixture.detectChanges();
      expect(all('manual-notice')[0].textContent).toContain('Mismo valor que Gasto #12');
    });

    it('E3 · un movimiento sin reconocer se ajusta a mano', () => {
      const component = render();
      tab('Sin explicación');
      button('Registrar ajuste')!.click();
      fixture.detectChanges();
      const modal = child(ReconciliationManualAdjustmentModalComponent);
      modal.confirm();
      expect(service.createManualAdjustment).not.toHaveBeenCalled();
      modal.account.set(50);
      modal.confirm();
      expect(service.createManualAdjustment).toHaveBeenCalledOnceWith(1, {
        bank_transaction_ids: [1],
        account_id: 50,
      });
      expect(component.manualLine()).toBeNull();
    });

    it('E3 · la IA solo se ofrece si está disponible y hay qué preguntar', () => {
      const component = render();
      service.explainWithAi.and.returnValue(ok({ asked: 2, recognized: 0 }));
      tab('Sin explicación');
      for (const over of [
        { ai: 'off' as const, can_ask_ai: 2 },
        { ai: 'no_quota' as const, can_ask_ai: 2 },
        { ai: 'available' as const, can_ask_ai: 0 },
      ]) {
        component.adjustments.set(adjustments(over));
        expect(component.canAskAi()).toBeFalse();
      }
      component.adjustments.set(adjustments({ ai: 'available', can_ask_ai: 2 }));
      fixture.detectChanges();
      expect(service.explainWithAi).not.toHaveBeenCalled();
      button('Pedir ayuda a la IA (2)')!.click();
      expect(service.explainWithAi).toHaveBeenCalledOnceWith(1);
      expect(toast.info).toHaveBeenCalled();
    });

    it('distingue lo que viene de antes y el saldo inicial', () => {
      const component = render();
      const [line] = review().bank_transactions;
      const [support] = review().supports;
      expect(component.lineOption({ ...line, carried: true }).detail).toBe(
        'De un periodo anterior',
      );
      expect(component.supportOption({ ...support, opening: true }).detail).toBe(
        'Saldo inicial',
      );
    });
  });
});

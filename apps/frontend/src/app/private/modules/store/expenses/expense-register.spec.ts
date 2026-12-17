import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { Subject, of, throwError } from 'rxjs';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { toLocalDateString } from '../../../../shared/utils/date.util';
import { AiScanJobService } from '../../../../core/services/ai-scan-job.service';
import { ExpenseCreateComponent } from './components/expense-create/expense-create.component';
import { ExpenseScannerModalComponent } from './components/expense-scanner/expense-scanner-modal.component';
import { ExpensesListComponent } from './components/expenses-list/expenses-list.component';
import { ExpenseScannerService } from './services/expense-scanner.service';
import { ExpensesService } from './services/expenses.service';
import * as ExpensesActions from './state/actions/expenses.actions';
import { initialExpensesState } from './state/expenses.state';
import { describeExpenseError } from './utils/expense-feedback.util';

/**
 * QUI-1270 — Como dueño o administrador de una tienda quiero registrar un gasto
 * y saber si quedó guardado, en qué estado, o por qué no se pudo.
 */
describe('Registrar un gasto (QUI-1270)', () => {
  const PENDING_MESSAGE = /^Gasto registrado\..*pendiente.*Total Gastos/;
  const forbidden = {
    error: { error_code: 'AUTH_PERM_001', message: 'Access denied' },
  };
  let service: jasmine.SpyObj<ExpensesService>;
  let scanner: jasmine.SpyObj<ExpenseScannerService>;
  let toast: jasmine.SpyObj<ToastService>;
  let store: MockStore;
  let dispatch: jasmine.Spy;

  function setup(expenses = initialExpensesState): void {
    service = jasmine.createSpyObj('ExpensesService', [
      'createExpense',
      'approveExpense',
      'payExpense',
      'uploadReceipt',
    ]);
    service.createExpense.and.returnValue(of({ success: true, data: { id: 7 } } as any));
    service.approveExpense.and.returnValue(of({ success: true, data: { id: 7 } } as any));
    service.payExpense.and.returnValue(of({ success: true, data: { id: 7 } } as any));
    scanner = jasmine.createSpyObj('ExpenseScannerService', [
      'scanInvoiceAsync',
      'resumeScan',
      'forgetScan',
    ]);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({ initialState: { expenses } }),
        { provide: ExpensesService, useValue: service },
        { provide: ExpenseScannerService, useValue: scanner },
        { provide: ToastService, useValue: toast },
        { provide: AiScanJobService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { format: String } },
      ],
    });
    for (const c of [
      ExpenseCreateComponent,
      ExpenseScannerModalComponent,
      ExpensesListComponent,
    ]) {
      TestBed.overrideComponent(c as any, {
        set: { template: '', templateUrl: undefined, imports: [] },
      });
    }
    store = TestBed.inject(MockStore);
    dispatch = spyOn(store, 'dispatch').and.callThrough();
  }

  describe('escáner de facturas', () => {
    let fixture: ComponentFixture<ExpenseScannerModalComponent>;
    let modal: ExpenseScannerModalComponent;

    function scan(patch: Record<string, unknown> = {}): void {
      scanner.scanInvoiceAsync.and.returnValue(
        of({
          scan: {
            supplier_name: 'Energía S.A.',
            invoice_number: 'F-1',
            invoice_date: '2026-12-15',
            currency: 'COP',
            line_items: [{ description: 'Luz', quantity: 1, unit_price: 5000, amount: 5000 }],
            total: 5000,
            confidence: 90,
            ...patch,
          },
          matched_category: null,
        } as any),
      );
      modal.selectedFile.set(new File(['x'], 'f.pdf', { type: 'application/pdf' }));
      modal.startScan();
      modal.aiAck.set(true);
    }

    beforeEach(() => {
      setup();
      service.uploadReceipt.and.returnValue(of({ key: 'k', url: 'u' }));
      fixture = TestBed.createComponent(ExpenseScannerModalComponent);
      modal = fixture.componentInstance;
    });

    it('guarda y avisa que quedó pendiente; la lista se recarga sin filtros', () => {
      scan();
      modal.onSubmit('pending');
      expect(service.createExpense).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ amount: 5000, expense_date: '2026-12-15', receipt_url: 'k' }),
      );
      expect(toast.success.calls.mostRecent().args[0]).toMatch(PENDING_MESSAGE);
      expect(dispatch).toHaveBeenCalledWith(ExpensesActions.clearFilters());
    });

    it('si no se puede crear, muestra el motivo y conserva lo escrito', () => {
      scan();
      service.createExpense.and.returnValue(throwError(() => forbidden));
      modal.onSubmit('pending');
      expect(toast.error).toHaveBeenCalledOnceWith(
        'No tiene permisos para realizar esta acción.',
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(modal.currentStep()).toBe(2);
      expect(modal.submitting()).toBeFalse();
    });

    it('si falla aprobar, no dice que todo salió bien', () => {
      scan();
      service.approveExpense.and.returnValue(throwError(() => forbidden));
      modal.onSubmit('paid');
      expect(toast.success).not.toHaveBeenCalled();
      expect(service.payExpense).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledOnceWith(
        'Gasto registrado, pero no se pudo aprobar: No tiene permisos para realizar esta acción.',
      );
    });

    it('si falla pagar, dice que quedó aprobado sin pagar', () => {
      scan();
      service.payExpense.and.returnValue(throwError(() => forbidden));
      modal.onSubmit('paid');
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledOnceWith(
        'Gasto registrado y aprobado, pero no se pudo marcar como pagado: No tiene permisos para realizar esta acción.',
      );
    });

    it('si no sube el comprobante, avisa y registra el gasto sin él', () => {
      scan();
      service.uploadReceipt.and.returnValue(throwError(() => new Error('x')));
      modal.onSubmit('pending');
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(service.createExpense.calls.mostRecent().args[0].receipt_url).toBeUndefined();
    });

    it('cerrar mientras sube el comprobante no crea un gasto vacío', () => {
      const upload$ = new Subject<{ key: string; url: string }>();
      service.uploadReceipt.and.returnValue(upload$);
      scan();
      modal.onSubmit('pending');
      modal.onCancel();
      upload$.next({ key: 'k', url: 'u' });
      const sent = service.createExpense.calls.mostRecent().args[0];
      expect(sent.amount).toBe(5000);
      expect(sent.description).toContain('Energía S.A.');
      expect(sent.items?.length).toBe(1);
    });

    it('una fecha ilegible queda en blanco, se avisa y no se envía', () => {
      scan({ invoice_date: '15/12/2026' });
      expect(modal.editInvoiceDate()).toBe('');
      expect(modal.scanWarnings()[0]).toContain('15/12/2026');
      modal.onSubmit('pending');
      expect(service.createExpense).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnceWith('Elige la fecha de la factura');
    });

    it('una fecha con hora se usa como día y sin fecha se usa hoy', () => {
      scan({ invoice_date: '2026-12-15T10:00:00' });
      expect(modal.editInvoiceDate()).toBe('2026-12-15');
      scan({ invoice_date: null });
      expect(modal.editInvoiceDate()).toBe(toLocalDateString());
      scan({ invoice_date: '2026-02-30' });
      expect(modal.editInvoiceDate()).toBe('');
    });

    it('la descripción armada con ítems largos cabe en lo que acepta el servidor', () => {
      const line = { description: 'x'.repeat(600), quantity: 1, unit_price: 1, amount: 1 };
      scan({ line_items: [line, line] });
      expect(modal.editDescription().length).toBe(500);
      expect(modal.editableItems()[0].description.length).toBe(500);
    });
  });

  describe('formulario manual', () => {
    let form: ExpenseCreateComponent;

    beforeEach(() => {
      setup();
      form = TestBed.createComponent(ExpenseCreateComponent).componentInstance;
      form.expenseForm.patchValue({ description: 'Arriendo', amount: 1000 });
    });

    it('guarda sin categoría ni comprobante y avisa que quedó pendiente', () => {
      form.onSubmit('pending');
      expect(service.createExpense.calls.mostRecent().args[0].category_id).toBeUndefined();
      expect(toast.success.calls.mostRecent().args[0]).toMatch(PENDING_MESSAGE);
      expect(dispatch).toHaveBeenCalledWith(ExpensesActions.clearFilters());
    });

    it('dice cuando quedó pagado', () => {
      form.onSubmit('paid');
      expect(toast.success.calls.mostRecent().args[0]).toBe(
        'Gasto registrado, aprobado y pagado',
      );
    });

    it('no deja seguir con una descripción o un monto que el servidor rechaza', () => {
      form.expenseForm.patchValue({ description: 'x'.repeat(501) });
      expect(form.canAdvance()).toBeFalse();
      form.expenseForm.patchValue({ description: 'Arriendo', amount: 10000000000 });
      expect(form.canAdvance()).toBeFalse();
    });

    it('muestra el motivo de validación del servidor', () => {
      service.createExpense.and.returnValue(
        throwError(() => ({
          error: {
            error_code: 'SYS_VALIDATION_001',
            message: 'Validation failed',
            details: {
              validationErrors: ['La fecha del gasto no es válida. Elígela de nuevo.'],
            },
          },
        })),
      );
      form.onSubmit('pending');
      expect(toast.error).toHaveBeenCalledOnceWith(
        'La fecha del gasto no es válida. Elígela de nuevo.',
      );
    });
  });

  describe('describeExpenseError', () => {
    const body = (validationErrors: string[]) => ({
      error: {
        error_code: 'SYS_VALIDATION_001',
        message: 'Validation failed',
        details: { validationErrors },
      },
    });

    it('nombra el ítem y no repite mensajes', () => {
      const m = 'items.1.quantity: La cantidad debe ser un número.';
      expect(describeExpenseError(body([m, m]))).toBe('Ítem 2: La cantidad debe ser un número.');
    });

    it('no muestra textos técnicos en inglés', () => {
      expect(describeExpenseError(body(['property foo should not exist']))).toBe(
        'Los datos ingresados no son válidos.',
      );
    });
  });

  describe('lista', () => {
    it('muestra los filtros que siguen activos y los quita al limpiarse', async () => {
      const filtered = { ...initialExpensesState, search: 'luz', stateFilter: 'approved' };
      setup(filtered);
      const fixture = TestBed.createComponent(ExpensesListComponent);
      const list = fixture.componentInstance;
      await fixture.whenStable();
      expect(list.searchTerm()).toBe('luz');
      expect(list.filterValues()).toEqual({ state: 'approved' });

      store.setState({ expenses: initialExpensesState });
      await fixture.whenStable();
      expect(list.searchTerm()).toBe('');
      expect(list.filterValues()).toEqual({});
    });
  });
});

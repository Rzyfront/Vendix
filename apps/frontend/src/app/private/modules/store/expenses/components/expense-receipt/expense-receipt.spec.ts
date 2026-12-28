import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { Subject, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { WorkflowEntityLinkComponent } from '../../../workflows/components/workflow-entity-link/workflow-entity-link.component';
import { AccountingEntriesPanelComponent } from '../../../accounting/components/journal-entries/accounting-entries-panel/accounting-entries-panel.component';
import { ExpensesService } from '../../services/expenses.service';
import { refundExpense } from '../../state/actions/expenses.actions';
import { initialExpensesState } from '../../state/expenses.state';
import { ExpenseEditComponent } from '../expense-edit/expense-edit.component';
import { ExpensesListComponent } from '../expenses-list/expenses-list.component';
import { ExpenseReceiptCardComponent } from './expense-receipt-card.component';
import { ExpenseReceiptModalComponent } from './expense-receipt-modal.component';

/**
 * QUI-1369 — Como administrador quiero abrir el comprobante de un gasto y
 * verlo sin salir de la pantalla.
 */
describe('Comprobante del gasto (QUI-1369)', () => {
  const KEY = 'organizations/o-1/stores/t-1/receipts/1766500000000-luz.webp';
  const PIXEL =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const image = {
    kind: 'image',
    name: 'luz.webp',
    content_type: 'image/webp',
    size_bytes: 1,
    url: PIXEL,
    download_url: 'https://signed/luz?download',
    external: false,
    expires_at: null,
  };
  const pdf = { ...image, kind: 'pdf', name: 'luz.pdf', url: 'https://signed/luz.pdf' };
  const expense = (patch: Record<string, unknown> = {}) =>
    ({
      id: 7,
      state: 'approved',
      description: 'Luz',
      amount: 1000,
      expense_date: '2026-12-23',
      receipt_url: KEY,
      ...patch,
    }) as any;
  const fail = (status: number, error_code: string | null) =>
    throwError(() => ({ status, error: { error_code, message: 'x' } }));

  let service: jasmine.SpyObj<ExpensesService>;

  beforeEach(() => {
    service = jasmine.createSpyObj('ExpensesService', [
      'getReceipt',
      'getReceiptPage',
      'uploadReceipt',
      'getPaymentSources',
    ]);
    service.getReceipt.and.returnValue(of({ success: true, data: image } as any));
    service.getReceiptPage.and.callFake((_id: number, page: number) =>
      of({ success: true, data: { page, page_count: 3, image: PIXEL } } as any),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({ initialState: { expenses: initialExpensesState } }),
        { provide: ExpensesService, useValue: service },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['warning']) },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: String,
          },
        },
      ],
    });
    TestBed.overrideComponent(ExpenseEditComponent, {
      remove: { imports: [WorkflowEntityLinkComponent, AccountingEntriesPanelComponent] },
      add: { schemas: [NO_ERRORS_SCHEMA] },
    });
  });

  const root = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
  const button = (f: ComponentFixture<unknown>, text: string) =>
    Array.from(root(f).querySelectorAll('button')).find((b) => b.textContent?.trim() === text);

  describe('visor', () => {
    async function open(): Promise<ComponentFixture<ExpenseReceiptModalComponent>> {
      const fixture = TestBed.createComponent(ExpenseReceiptModalComponent);
      fixture.componentRef.setInput('expenseId', 7);
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      return fixture;
    }

    it('cerrado no pide nada; al abrir muestra la imagen con zoom, sin pestaña nueva', async () => {
      const closed = TestBed.createComponent(ExpenseReceiptModalComponent);
      closed.componentRef.setInput('expenseId', 7);
      await closed.whenStable();
      expect(service.getReceipt).not.toHaveBeenCalled();

      const fixture = await open();
      expect(root(fixture).querySelector('img')?.src).toBe(PIXEL);
      expect(root(fixture).textContent).toContain('luz.webp');
      root(fixture).querySelector<HTMLElement>('[aria-label="Acercar"]')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('1.5x');
      expect(root(fixture).querySelector('a[target="_blank"]')).toBeNull();
    });

    it('un PDF se pasa página por página y no repite las ya vistas', async () => {
      service.getReceipt.and.returnValue(of({ success: true, data: pdf } as any));
      const fixture = await open();
      expect(root(fixture).textContent).toContain('Página 1 de 3');
      button(fixture, 'Siguiente')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('Página 2 de 3');
      button(fixture, 'Anterior')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('Página 1 de 3');
      expect(service.getReceiptPage.calls.allArgs()).toEqual([
        [7, 1],
        [7, 2],
      ]);
    });

    it('cada página del PDF abre sin zoom, también una ya vista', async () => {
      service.getReceipt.and.returnValue(of({ success: true, data: pdf } as any));
      service.getReceiptPage.and.callFake((_id: number, page: number) =>
        of({ success: true, data: { page, page_count: 3, image: `${PIXEL}#${page}` } } as any),
      );
      const fixture = await open();
      button(fixture, 'Siguiente')!.click();
      await fixture.whenStable();
      root(fixture).querySelector<HTMLElement>('[aria-label="Acercar"]')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('1.5x');
      button(fixture, 'Anterior')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('Página 1 de 3');
      expect(root(fixture).textContent).not.toContain('1.5x');
    });

    it('si no carga avisa y «Reintentar» lo trae', async () => {
      service.getReceipt.and.returnValues(
        fail(503, 'EXP_RECEIPT_UNAVAILABLE_001'),
        of({ success: true, data: image } as any),
      );
      const fixture = await open();
      expect(root(fixture).querySelector('[data-testid="receipt-error"]')).not.toBeNull();
      button(fixture, 'Reintentar')!.click();
      await fixture.whenStable();
      expect(root(fixture).querySelector('[data-testid="receipt-error"]')).toBeNull();
      expect(root(fixture).querySelector('img')).not.toBeNull();
    });

    it('si la foto no se pinta ofrece reintentar', async () => {
      const fixture = await open();
      root(fixture).querySelector('img')!.dispatchEvent(new Event('error'));
      await fixture.whenStable();
      const again = new Subject<any>();
      service.getReceipt.and.returnValue(again);
      button(fixture, 'Reintentar')!.click();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('Cargando comprobante');
      again.next({ success: true, data: image });
      await fixture.whenStable();
      expect(service.getReceipt).toHaveBeenCalledTimes(2);
      expect(root(fixture).querySelector('img')).not.toBeNull();
    });

    it('si el archivo ya no existe lo dice, sin ofrecer reintentar', async () => {
      service.getReceipt.and.returnValue(fail(404, 'EXP_RECEIPT_NOT_FOUND_001'));
      const fixture = await open();
      expect(root(fixture).textContent).toContain('ya no está disponible');
      expect(button(fixture, 'Reintentar')).toBeUndefined();
    });

    it('un PDF que no se puede dibujar deja descargarlo', async () => {
      service.getReceipt.and.returnValue(of({ success: true, data: pdf } as any));
      service.getReceiptPage.and.returnValue(fail(422, 'EXP_RECEIPT_PREVIEW_001'));
      const fixture = await open();
      expect(root(fixture).textContent).toContain('Descárgalo');
      expect(button(fixture, 'Descargar')).toBeDefined();
      expect(button(fixture, 'Reintentar')).toBeUndefined();
    });

    it('«Descargar» usa un enlace recién pedido', async () => {
      const fixture = await open();
      const save = spyOn(fixture.componentInstance as any, 'saveFile');
      service.getReceipt.and.returnValue(
        of({ success: true, data: { ...image, download_url: 'https://signed/nuevo' } } as any),
      );
      button(fixture, 'Descargar')!.click();
      expect(save).toHaveBeenCalledOnceWith('https://signed/nuevo', 'luz.webp');
    });

    it('cambiar de gasto no deja ver el comprobante del anterior', async () => {
      const slow = new Subject<any>();
      service.getReceipt.and.returnValues(slow, of({ success: true, data: { ...image, name: 'otro' } } as any));
      const fixture = await open();
      fixture.componentRef.setInput('expenseId', 8);
      await fixture.whenStable();
      slow.next({ data: image });
      await fixture.whenStable();
      expect(fixture.componentInstance.receipt()?.name).toBe('otro');
    });
  });

  describe('detalle del gasto', () => {
    async function detail(patch = {}): Promise<ComponentFixture<ExpenseEditComponent>> {
      const fixture = TestBed.createComponent(ExpenseEditComponent);
      fixture.componentRef.setInput('expense', expense(patch));
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      return fixture;
    }

    it('reembolso con varias cajas ajenas: deja elegir y envía la elegida', async () => {
      const box = (id: number, is_own = false) => ({
        id,
        name: `Caja ${id}`,
        opened_by_name: 'Luis',
        is_own,
      });
      const sources = (sessions: unknown[]) =>
        service.getPaymentSources.and.returnValue(
          of({ data: { cash: { register_enabled: true, sessions }, bank_accounts: [] } } as any),
        );
      const fixture = await detail({ state: 'paid', payment_source: 'cash' });
      const edit = fixture.componentInstance;

      sources([box(5, true), box(6)]);
      edit.openRefund();
      await fixture.whenStable();
      expect(root(fixture).textContent).not.toContain('Caja que recibe el dinero');

      sources([box(5), box(6)]);
      edit.openRefund();
      await fixture.whenStable();
      expect(root(fixture).textContent).toContain('Caja que recibe el dinero');

      const dispatch = spyOn(TestBed.inject(MockStore), 'dispatch');
      edit.refundSessionId.set(6);
      edit.refundReason.set('Devuelto');
      edit.onRefund();
      expect(dispatch).toHaveBeenCalledOnceWith(
        refundExpense({ id: 7, reason: 'Devuelto', cash_session_id: 6 }),
      );
    });

    // Causa: la llave guardada se usaba como enlace → «ruta no encontrada».
    it('no deja ningún enlace con la llave del archivo', async () => {
      const fixture = await detail();
      const hrefs = Array.from(root(fixture).querySelectorAll('a')).map((a) =>
        a.getAttribute('href'),
      );
      expect(hrefs).not.toContain(KEY);
    });

    for (const state of ['pending', 'approved', 'paid']) {
      it(`${state}: miniatura, nombre y «Ver comprobante» abre el visor`, async () => {
        const fixture = await detail({ state });
        const card = root(fixture).querySelector('[data-testid="expense-receipt-card"]')!;
        expect(card.getAttribute('data-tone')).toBe('attached');
        expect(card.textContent).toContain('luz.webp');
        expect(card.querySelector('img')?.src).toBe(PIXEL);
        button(fixture, 'Ver comprobante')!.click();
        await fixture.whenStable();
        expect(root(fixture).textContent).toContain('Comprobante del gasto');
        // Fuera del modal del gasto: dentro quedaría recortado.
        const wrappers = root(fixture).querySelectorAll('[data-vendix-modal-wrapper]');
        expect(wrappers.length).toBe(2);
        expect(wrappers[0].contains(wrappers[1])).toBeFalse();
      });
    }

    it('sin comprobante se nota que falta y no pide nada', async () => {
      const fixture = await detail({ receipt_url: null });
      expect(root(fixture).textContent).toContain('Falta el comprobante');
      expect(button(fixture, 'Ver comprobante')).toBeUndefined();
      expect(service.getReceipt).not.toHaveBeenCalled();
    });

    it('si el archivo se borró lo dice; si falla la conexión, «Ver comprobante» sigue', async () => {
      service.getReceipt.and.returnValue(fail(404, 'EXP_RECEIPT_NOT_FOUND_001'));
      const gone = await detail();
      expect(root(gone).textContent).toContain('El archivo ya no está disponible');
      service.getReceipt.and.returnValue(fail(0, null));
      const offline = await detail();
      expect(button(offline, 'Ver comprobante')).toBeDefined();
    });
  });

  it('lista: señala cuáles tienen comprobante y lo abre sin entrar al gasto', async () => {
    const fixture = TestBed.createComponent(ExpensesListComponent);
    const list = fixture.componentInstance;
    const edit = jasmine.createSpy('edit');
    list.edit.subscribe(edit);
    fixture.componentRef.setInput('expenses', [expense(), expense({ id: 8, receipt_url: null })]);
    await fixture.whenStable();

    const column = list.columns().find((c) => c.key === 'receipt_url')!;
    const cell = (row: unknown) => {
      const view = column.template!.createEmbeddedView({ $implicit: row });
      view.detectChanges();
      const host = document.createElement('div');
      host.append(...view.rootNodes);
      return host;
    };
    expect(cell(expense({ receipt_url: null })).textContent).toContain('Falta');
    cell(expense()).querySelector('button')!.click();
    await fixture.whenStable();
    expect(service.getReceipt).toHaveBeenCalledOnceWith(7);
    expect(edit).not.toHaveBeenCalled();
    // Celular: tarjeta con «Adjunto» / «Falta» y botón solo si hay archivo.
    const cards = root(fixture).querySelectorAll('.item-card');
    expect(cards[0].textContent).toContain('Adjunto');
    expect(cards[1].textContent).toContain('Falta');
    const open = list.mobileActions[1];
    expect(open.show!(expense())).toBeTrue();
    expect(open.show!(expense({ receipt_url: null }))).toBeFalse();
  });

  it('tarjeta: un archivo recién elegido muestra su nombre y miniatura', async () => {
    const fixture = TestBed.createComponent(ExpenseReceiptCardComponent);
    fixture.componentRef.setInput('file', new File(['x'], 'foto.png', { type: 'image/png' }));
    await fixture.whenStable();
    expect(root(fixture).textContent).toContain('foto.png');
    expect(root(fixture).querySelector('img')?.src).toContain('blob:');
  });
});

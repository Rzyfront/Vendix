import { NO_ERRORS_SCHEMA, Type, provideZonelessChangeDetection } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ReceivablesComponent } from './receivables.component';
import { ReceivableDetailModalComponent } from './receivable-detail-modal.component';
import { CarteraService } from '../../services/cartera.service';
import { AccountReceivable, AgreementInstallment } from '../../interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService, ToastService } from '../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * Como cajero en Cartera, quiero leer en español una venta a crédito cancelada
 * y no ver acciones de cobro sobre ella, para no cobrarla otra vez.
 */
describe('Cartera de la tienda: cuenta cancelada', () => {
  const receivable = (status: string, over: Partial<AccountReceivable> = {}) =>
    ({
      id: 1,
      document_number: 'POS-2026-0682',
      source_type: 'credit_sale',
      original_amount: 11900,
      paid_amount: 0,
      balance: 0,
      due_date: '2027-01-24',
      issue_date: '2026-12-24',
      days_overdue: 0,
      status,
      ...over,
    }) as AccountReceivable;
  const installment = (n: number, state: string) =>
    ({ id: n, installment_number: n, amount: 3967, due_date: `2027-0${n}-24`, state }) as AgreementInstallment;

  const service = {
    getReceivables: () => of({ data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 0 } }),
    getArDashboard: () => of({ data: null }),
    getReceivable: (_id: number) => of({ data: current }),
  };
  let current: AccountReceivable;

  function setup<T>(component: Type<T>): ComponentFixture<T> {
    TestBed.configureTestingModule({
      imports: [component],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
        { provide: CarteraService, useValue: service },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    }).overrideComponent(component, { set: { imports: [DatePipe], schemas: [NO_ERRORS_SCHEMA] } });
    return TestBed.createComponent(component);
  }

  async function openDetail(row: AccountReceivable): Promise<string> {
    current = row;
    const fixture = setup(ReceivableDetailModalComponent);
    fixture.componentRef.setInput('receivable', row);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  }

  const offered = (list: ReceivablesComponent, status: string) =>
    list.table_actions
      .filter((a) => (a.show ? a.show(receivable(status)) : true))
      .map((a) => a.label);

  it('la lista dice «Cancelada» y «Vencida» en la tabla y en la tarjeta', () => {
    const list = setup(ReceivablesComponent).componentInstance;
    const column = list.columns.find((c) => c.key === 'status')!;
    expect(column.transform!('cancelled')).toBe('Cancelada');
    expect(column.transform!('overdue')).toBe('Vencida');
    expect(list.card_config.badgeTransform!('cancelled')).toBe('Cancelada');
  });

  it('la lista no ofrece cobrar ni castigar una cuenta cancelada', () => {
    const list = setup(ReceivablesComponent).componentInstance;
    expect(offered(list, 'cancelled')).toEqual(['Ver Detalle']);
  });

  it('en las demás cuentas la lista ofrece lo mismo que antes', () => {
    const list = setup(ReceivablesComponent).componentInstance;
    for (const status of ['open', 'partial', 'overdue']) {
      expect(offered(list, status)).toEqual(['Ver Detalle', 'Registrar Pago', 'Castigar']);
    }
    for (const status of ['paid', 'written_off']) {
      expect(offered(list, status)).toEqual(['Ver Detalle']);
    }
  });

  it('el detalle de una cancelada está en español, con sus cuotas, y sin acciones', async () => {
    const text = await openDetail(
      receivable('cancelled', {
        order_installments: [
          installment(1, 'cancelled'),
          installment(2, 'overdue'),
          installment(3, 'forgiven'),
        ],
      }),
    );
    expect(text.match(/Cancelada/g)?.length).toBe(2);
    expect(text).toContain('Vencida');
    expect(text).toContain('Condonada');
    expect(text).not.toMatch(/cancelled|overdue|forgiven/i);
    expect(text).not.toContain('Castigar');
    expect(text).not.toMatch(/Registrar (Pago|Cobro)/);
  });

  it('un abono devuelto en parte dice cuánto se devolvió; los demás no cambian (QUI-1397)', async () => {
    const abono = { id: 1, accounts_receivable_id: 1, amount: 50000, payment_date: '2026-12-24' };
    const text = await openDetail(
      receivable('partial', { ar_payments: [{ ...abono, given_back_amount: 20000 }, { ...abono, id: 2 }] }),
    );
    expect(text.match(/Devuelto/g)?.length).toBe(1);
    expect(text).toMatch(/Devuelto:\s*20000/);
  });

  it('el detalle de una vencida sigue ofreciendo cobrar y castigar', async () => {
    const text = await openDetail(receivable('overdue', { balance: 11900 }));
    expect(text).toContain('Vencida');
    expect(text).toContain('Castigar');
    expect(text).toMatch(/Registrar (Pago|Cobro)/);
  });
});

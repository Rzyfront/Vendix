import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ExpensePaymentSources } from '../../interfaces/expense.interface';
import { ExpensesService } from '../../services/expenses.service';
import { ExpensePaymentSourceComponent } from './expense-payment-source.component';

/**
 * QUI-1423 — Como administrador quiero decir de dónde salió el dinero de un
 * gasto, para que la caja y la contabilidad coincidan.
 */
describe('¿De dónde salió el dinero? (QUI-1423)', () => {
  const mine = { id: 4, name: 'Caja 1', opened_by_name: 'Ana', is_own: true };
  const other = { id: 5, name: 'Caja 2', opened_by_name: 'Luis', is_own: false };
  const bank = { id: 9, name: 'Ahorros', bank_name: 'Bancolombia', last4: '1234' };
  let service: jasmine.SpyObj<ExpensesService>;
  let fixture: ComponentFixture<ExpensePaymentSourceComponent>;
  let ask: ExpensePaymentSourceComponent;

  async function open(
    sessions: ExpensePaymentSources['cash']['sessions'],
    bank_accounts: ExpensePaymentSources['bank_accounts'] = [],
    register_enabled = true,
  ): Promise<void> {
    service.getPaymentSources.and.returnValue(
      of({ success: true, data: { cash: { register_enabled, sessions }, bank_accounts } } as any),
    );
    fixture = TestBed.createComponent(ExpensePaymentSourceComponent);
    ask = fixture.componentInstance;
    await fixture.whenStable();
  }

  beforeEach(() => {
    service = jasmine.createSpyObj('ExpensesService', ['getPaymentSources']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ExpensesService, useValue: service },
      ],
    });
  });

  it('no responde nada por la persona', async () => {
    await open([mine], [bank]);
    expect(ask.value()).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('[role="radio"]').length).toBe(3);
  });

  it('caja: usa la propia aunque haya otras abiertas', async () => {
    await open([mine, other]);
    ask.choose('cash');
    expect(ask.value()).toEqual({ payment_source: 'cash', cash_session_id: 4 });
  });

  it('caja: con varias ajenas hay que elegir una', async () => {
    await open([other, { ...other, id: 6 }]);
    ask.choose('cash');
    expect(ask.value()).toBeNull();
    ask.chooseSession(6);
    expect(ask.value()).toEqual({ payment_source: 'cash', cash_session_id: 6 });
  });

  it('caja: sin una abierta avisa y no deja seguir', async () => {
    await open([]);
    ask.choose('cash');
    await fixture.whenStable();
    expect(ask.value()).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('No tienes una caja abierta');
  });

  it('caja: la tienda que no usa cajas puede pagar en efectivo', async () => {
    await open([], [], false);
    ask.choose('cash');
    expect(ask.value()).toEqual({ payment_source: 'cash' });
  });

  it('banco: pide la cuenta solo si hay varias', async () => {
    await open([], [bank, { ...bank, id: 10 }]);
    ask.choose('bank');
    expect(ask.value()).toBeNull();
    ask.chooseBank(10);
    expect(ask.value()).toEqual({ payment_source: 'bank', bank_account_id: 10 });
    ask.choose('other');
    expect(ask.value()).toEqual({ payment_source: 'other' });
  });

  it('si no puede cargar, lo dice y deja reintentar', async () => {
    service.getPaymentSources.and.returnValue(throwError(() => new Error('x')));
    fixture = TestBed.createComponent(ExpensePaymentSourceComponent);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Reintentar');
    expect(fixture.componentInstance.value()).toBeNull();
  });
});

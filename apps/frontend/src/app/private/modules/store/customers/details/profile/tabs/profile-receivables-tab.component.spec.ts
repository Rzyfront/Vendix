import { Component, input, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CarteraService } from '../../../../accounting/services/cartera.service';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerWalletComponent } from './customer-wallet.component';
import { ProfileReceivablesTabComponent } from './profile-receivables-tab.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

@Component({ selector: 'app-customer-wallet', standalone: true, template: '<span>wallet-stub</span>' })
class WalletStubComponent {
  readonly customerId = input.required<number>();
}

describe('ProfileReceivablesTabComponent', () => {
  let fixture: ComponentFixture<ProfileReceivablesTabComponent>;
  let getReceivables: jasmine.Spy;

  async function create(allowed: boolean, pendingBalance: number | null = 700) {
    getReceivables = jasmine.createSpy('getReceivables').and.returnValue(
      of({
        data: [
          { id: 1, document_number: 'FV-9', status: 'overdue', balance: 700, original_amount: 1000, issue_date: '2026-01-01', due_date: '2026-01-15', days_overdue: 12 },
        ],
        meta: { total: 1, page: 1, limit: 10, totalPages: 1 },
      }),
    );
    TestBed.overrideComponent(ProfileReceivablesTabComponent, {
      remove: { imports: [CustomerWalletComponent] },
      add: { imports: [WalletStubComponent] },
    });
    TestBed.configureTestingModule({
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        { provide: CarteraService, useValue: { getReceivables } },
        { provide: CustomerProfileStore, useValue: { indicators: signal({ pending_balance: pendingBalance }) } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (p: string) => allowed && p === 'store:accounts_receivable:read',
          },
        },
      ],
    });
    fixture = TestBed.createComponent(ProfileReceivablesTabComponent);
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sends the customer filter, renders the rows and the wallet below', async () => {
    await create(true);
    expect(getReceivables).toHaveBeenCalledWith({ customer_id: 7, page: 1, limit: 10 });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('FV-9');
    expect(text).toContain('Vencida');
    expect(text).toContain('12 días de mora');
    expect(text).toContain('wallet-stub');
  });

  it('does not query without the receivables permission', async () => {
    await create(false);
    expect(getReceivables).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('No tienes acceso a la cartera.');
  });

  it('ignores a stale page response that arrives after a newer one (H15)', async () => {
    await create(true);
    const component = fixture.componentInstance;
    const older = new Subject<unknown>();
    const newer = new Subject<unknown>();
    getReceivables.and.returnValues(older, newer);
    component.onPageChange(2);
    component.onPageChange(3);
    newer.next({ data: [{ id: 2 }], meta: { total: 2, page: 3, limit: 10, totalPages: 3 } });
    older.next({ data: [{ id: 1 }], meta: { total: 1, page: 2, limit: 10, totalPages: 3 } });
    expect(component.receivables().map((row: { id: number }) => row.id)).toEqual([2]);
    expect(component.total()).toBe(2);
  });

  it('r2 H9 · while the next customer loads, the previous rows are not added up', async () => {
    await create(true, null);
    const component = fixture.componentInstance;
    expect(component.pendingTotal()).toBe(700);
    getReceivables.and.returnValue(new Subject<unknown>());
    fixture.componentRef.setInput('customerId', 8);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.receivables()).toEqual([]);
    expect(component.pendingTotal()).toBe(0);
  });
});

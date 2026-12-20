import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { InvoicingService } from '../../../../invoicing/services/invoicing.service';
import { ProfileInvoicesTabComponent } from './profile-invoices-tab.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

describe('ProfileInvoicesTabComponent', () => {
  let fixture: ComponentFixture<ProfileInvoicesTabComponent>;
  let getInvoices: jasmine.Spy;

  async function create(allowed: boolean) {
    getInvoices = jasmine.createSpy('getInvoices').and.returnValue(
      of({
        data: [
          { id: 3, invoice_number: 'FV-100', invoice_type: 'sales_invoice', status: 'accepted', total_amount: 9000, issue_date: '2026-01-02T00:00:00.000Z' },
          { id: 4, invoice_number: '', invoice_type: 'sales_invoice', status: 'draft', total_amount: 100, issue_date: '2026-01-03T00:00:00.000Z' },
        ],
        meta: { total: 2, page: 1, limit: 10, totalPages: 1 },
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: InvoicingService, useValue: { getInvoices } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => allowed && p === 'invoicing:read' },
        },
      ],
    });
    fixture = TestBed.createComponent(ProfileInvoicesTabComponent);
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sends the customer filter and renders the rows', async () => {
    await create(true);
    expect(getInvoices).toHaveBeenCalledWith({ customer_id: 7, page: 1, limit: 10 });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('FV-100');
    expect(text).toContain('Aceptada');
    expect(text).toContain('Borrador');
  });

  it('does not query and explains the missing access without invoicing:read', async () => {
    await create(false);
    expect(getInvoices).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('No tienes acceso a facturación.');
  });

  it('ignores a stale page response that arrives after a newer one (H15)', async () => {
    await create(true);
    const component = fixture.componentInstance;
    const older = new Subject<unknown>();
    const newer = new Subject<unknown>();
    getInvoices.and.returnValues(older, newer);
    component.onPageChange(2);
    component.onPageChange(3);
    newer.next({ data: [{ id: 2, invoice_number: "FV-2" }], meta: { total: 2, page: 3, limit: 10, totalPages: 3 } });
    older.next({ data: [{ id: 1, invoice_number: "FV-1" }], meta: { total: 1, page: 2, limit: 10, totalPages: 3 } });
    expect(component.invoices().map((row: { id: number }) => row.id)).toEqual([2]);
    expect(component.total()).toBe(2);
  });
});

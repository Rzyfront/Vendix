import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import type { Customer } from '../../models/customer.model';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CustomersService } from '../../services/customers.service';
import { CustomerHolderCompletionModalComponent } from './customer-holder-completion-modal.component';
import type { HolderIssue } from './holder-issue.model';

/** QUI-1262: the backend keeps a name that is not sent; only '' clears it. */
describe('CustomerHolderCompletionModalComponent · cleared names', () => {
  // POS holder-check: no `current`, the modal loads the customer record.
  const issue: HolderIssue = {
    customer_id: 260,
    customer_name: 'Juan Pérez',
    issue_code: 'missing_document_number',
    missing_fields: ['document_number'],
    message: 'Al cliente Juan Pérez le falta el número de documento.',
    cf_overridable: true,
    cf_blocker: null,
    current: null,
  };
  let customers: jasmine.SpyObj<CustomersService>;
  let fixture: ComponentFixture<CustomerHolderCompletionModalComponent>;

  async function open(): Promise<void> {
    fixture = TestBed.createComponent(CustomerHolderCompletionModalComponent);
    fixture.componentRef.setInput('issue', issue);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
  }

  /** The cashier turns the customer into a company and leaves the names empty. */
  function saveAsCompany(): Record<string, unknown> {
    fixture.componentInstance['form'].patchValue({
      document_type: 'NIT',
      document_number: '900123456',
      legal_name: 'Acme SAS',
      first_name: '',
      last_name: '',
    });
    fixture.componentInstance['onSave']();
    expect(customers.updateCustomer).toHaveBeenCalledTimes(1);
    return customers.updateCustomer.calls.mostRecent().args[1] as Record<string, unknown>;
  }

  beforeEach(() => {
    customers = jasmine.createSpyObj<CustomersService>('CustomersService', [
      'getCustomer',
      'updateCustomer',
    ]);
    customers.updateCustomer.and.returnValue(of({} as Customer));
    TestBed.configureTestingModule({
      imports: [CustomerHolderCompletionModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomersService, useValue: customers },
        // Only used by currency inputs; this form has none.
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
  });

  it('sends loaded names that were cleared as empty strings', async () => {
    customers.getCustomer.and.returnValue(
      of({ first_name: 'Juan', last_name: 'Pérez' } as Customer),
    );
    await open();
    expect(fixture.componentInstance['form'].getRawValue().first_name).toBe('Juan');

    const payload = saveAsCompany();
    expect(payload['first_name']).toBe('');
    expect(payload['last_name']).toBe('');
  });

  it('does not send empty names when the customer could not be loaded', async () => {
    customers.getCustomer.and.returnValue(throwError(() => new Error('network')));
    await open();
    expect(fixture.componentInstance.loadFailed()).toBeTrue();

    const payload = saveAsCompany();
    expect('first_name' in payload).toBeFalse();
    expect('last_name' in payload).toBeFalse();
    expect(payload['legal_name']).toBe('Acme SAS');
  });
});

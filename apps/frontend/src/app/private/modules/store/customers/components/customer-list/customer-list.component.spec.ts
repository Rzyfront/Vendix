import { provideZonelessChangeDetection } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
import { CrmSegmentsService } from '../../crm/shared/crm-segments.service';
import { CrmService } from '../../crm/shared/crm.service';
import { Customer } from '../../models/customer.model';
import { CustomerListComponent } from './customer-list.component';

/** QUI-1263: «Teléfono» of the list, in the table and in the mobile cards. */
describe('CustomerListComponent · Teléfono', () => {
  const customer = (id: number, contact: Partial<Customer>): Customer => ({
    id,
    first_name: 'Cliente',
    last_name: `${id}`,
    email: `c${id}@correo.co`,
    ...contact,
  });

  async function render(customers: Customer[]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [CustomerListComponent],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: String } },
        { provide: CrmService, useValue: { memberships: () => of([]) } },
        { provide: CrmSegmentsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        {
          provide: DianMunicipalityLookupService,
          useValue: { listDepartments: () => of([]), listByDepartment: () => of([]) },
        },
      ],
    });
    const fixture = TestBed.createComponent(CustomerListComponent);
    fixture.componentRef.setInput('customers', customers);
    fixture.componentRef.setInput('totalItems', customers.length);
    fixture.detectChanges();
    await fixture.whenStable();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const cases: Array<[string, Partial<Customer>, string, string[]]> = [
    ['solo usuario: muestra su @usuario', { phone: null, whatsapp_username: 'laura.g' }, '@laura.g', ['—']],
    ['teléfono vacío y usuario: muestra su @usuario', { phone: '', whatsapp_username: 'laura.g' }, '@laura.g', ['—']],
    ['teléfono y usuario: muestra el teléfono', { phone: '3001234567', whatsapp_username: 'laura.g' }, '3001234567', ['@laura.g']],
    ['ninguno: muestra «—»', { phone: null, whatsapp_username: null }, '—', ['@', 'Sin teléfono']],
  ];
  for (const [name, contact, shown, hidden] of cases) {
    it(name, async () => {
      const host = await render([customer(1, contact)]);
      const column = Array.from(host.querySelectorAll('app-table thead th')).findIndex(
        (th) => th.textContent?.trim() === 'Teléfono',
      );
      const cell = host.querySelectorAll('app-table tbody tr:first-child td')[column];
      const card = Array.from(host.querySelectorAll('app-item-list .detail-item')).find((item) =>
        item.textContent?.includes('Teléfono'),
      );
      for (const place of [cell, card]) {
        expect(place?.textContent).toContain(shown);
        for (const text of hidden) expect(place?.textContent).not.toContain(text);
      }
    });
  }
});

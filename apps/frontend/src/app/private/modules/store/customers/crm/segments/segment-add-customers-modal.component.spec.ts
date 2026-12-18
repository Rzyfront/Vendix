import { Signal, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CustomersService } from '../../services/customers.service';
import { Customer } from '../../models/customer.model';
import { CrmService } from '../shared/crm.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { SegmentAddCustomersModalComponent } from './segment-add-customers-modal.component';

const SEGMENT = { id: 7, name: 'Clientes VIP', is_dynamic: false } as CrmSegment;

const customer = (id: number, first_name: string): Customer =>
  ({ id, first_name, last_name: 'Prueba', email: `c${id}@example.test`, phone: null }) as Customer;

const ANAS = [customer(1, 'Ana'), customer(2, 'Ana María'), customer(3, 'Anabel'), customer(4, 'Ana Lucía')];
const LUISES = [customer(11, 'Luis'), customer(12, 'Luisa')];

interface Row {
  id: number;
  member: boolean;
  checked: boolean;
}

interface Internals {
  rows: Signal<Row[]>;
  selectedCount: Signal<number>;
  onSearch(term: string): void;
  load(reset: boolean): Promise<void>;
  toggle(row: Row): void;
  submit(): Promise<void>;
}

describe('SegmentAddCustomersModalComponent (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentAddCustomersModalComponent>;
  let modal: Internals;
  let customersApi: jasmine.SpyObj<CustomersService>;
  let crmApi: jasmine.SpyObj<CrmService>;
  let segmentsApi: jasmine.SpyObj<CrmSegmentsService>;
  let toast: jasmine.SpyObj<ToastService>;

  const page = (data: Customer[]) => of({ data, meta: { total: data.length, page: 1, limit: 20, totalPages: 1 } });

  /** Waits for the search and the «Ya está» lookup to settle. */
  const search = async (term: string) => {
    modal.onSearch(term);
    await modal.load(true);
    fixture.detectChanges();
  };
  const row = (id: number) => modal.rows().find((r) => r.id === id)!;

  beforeEach(async () => {
    customersApi = jasmine.createSpyObj<CustomersService>('CustomersService', ['getCustomers']);
    customersApi.getCustomers.and.callFake((_page, _limit, filters) => {
      const term = filters?.search ?? '';
      if (term === 'Ana') return page(ANAS);
      if (term === 'Luis') return page(LUISES);
      return page([]);
    });
    crmApi = jasmine.createSpyObj<CrmService>('CrmService', ['memberships']);
    // Ana Lucía (4) is already in the segment; Luis is in another one.
    crmApi.memberships.and.callFake((ids: number[]) =>
      of(
        ids.map((id) => ({
          customer_id: id,
          tags: [],
          segments:
            id === 4
              ? [{ id: 7, name: 'Clientes VIP', is_dynamic: false, via: 'manual' as const }]
              : id === 11
                ? [{ id: 99, name: 'Otro', is_dynamic: false, via: 'manual' as const }]
                : [],
        })),
      ),
    );
    segmentsApi = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['addSegmentMembers']);
    segmentsApi.addSegmentMembers.and.callFake((_id: number, ids: number[]) =>
      of({ added: ids.length, already: 0, not_found: [], total: ids.length }),
    );
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);

    await TestBed.configureTestingModule({
      imports: [SegmentAddCustomersModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CustomersService, useValue: customersApi },
        { provide: CrmService, useValue: crmApi },
        { provide: CrmSegmentsService, useValue: segmentsApi },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SegmentAddCustomersModalComponent);
    modal = fixture.componentInstance as unknown as Internals;
    fixture.componentRef.setInput('segment', SEGMENT);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('keeps the selection across searches and adds the 5 customers at once', async () => {
    const added: number[] = [];
    fixture.componentInstance.added.subscribe((n) => added.push(n));

    await search('Ana');
    [1, 2, 3].forEach((id) => modal.toggle(row(id)));
    await search('Luis');
    [11, 12].forEach((id) => modal.toggle(row(id)));
    expect(modal.selectedCount()).toBe(5);

    await modal.submit();

    expect(segmentsApi.addSegmentMembers).toHaveBeenCalledOnceWith(7, [1, 2, 3, 11, 12]);
    expect(toast.success).toHaveBeenCalledWith('Se agregaron 5 clientes');
    expect(added).toEqual([5]);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('shows «Ya está» for a customer already in the segment and does not pick it', async () => {
    await search('Ana');
    const member = row(4);
    expect(member.member).toBeTrue();
    expect(row(1).member).toBeFalse();

    modal.toggle(member);
    expect(modal.selectedCount()).toBe(0);

    const label = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="add-customer-4"]')!;
    expect(label.textContent).toContain('Ya está');
    expect((label.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled).toBeTrue();
  });

  it('only marks membership of this segment, not of others', async () => {
    await search('Luis');
    expect(row(11).member).toBeFalse();
  });

  it('searches by the typed text with the store customer search', async () => {
    await search('Ana');
    expect(customersApi.getCustomers).toHaveBeenCalledWith(1, 20, { search: 'Ana' });
    expect(crmApi.memberships).toHaveBeenCalledWith([1, 2, 3, 4]);
  });

  it('cannot add with nothing selected', async () => {
    await modal.submit();
    expect(segmentsApi.addSegmentMembers).not.toHaveBeenCalled();
  });

  it('says how many picked customers could not be added', async () => {
    segmentsApi.addSegmentMembers.and.returnValue(of({ added: 1, already: 1, not_found: [3], total: 9 }));
    await search('Ana');
    [1, 2, 3].forEach((id) => modal.toggle(row(id)));
    await modal.submit();
    expect(toast.success).toHaveBeenCalledWith('Se agregaron 1 cliente · 1 ya estaban · 1 no se pudo agregar');
  });
});

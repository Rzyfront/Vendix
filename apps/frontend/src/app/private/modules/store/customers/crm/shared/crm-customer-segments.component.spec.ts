import { CUSTOM_ELEMENTS_SCHEMA, Signal, WritableSignal, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CrmService } from './crm.service';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegment } from './crm-segments.interface';
import { CustomerCrmMemberships } from './crm.interface';
import { CrmCustomerSegmentsComponent } from './crm-customer-segments.component';

const segment = (id: number, name: string, is_dynamic = false): CrmSegment =>
  ({
    id,
    name,
    description: null,
    filter: { op: 'and', rules: [] },
    filter_version: 1,
    is_dynamic,
    last_count: null,
    last_counted_at: null,
    created_by_user_id: null,
    created_at: '2026-11-01T00:00:00Z',
  }) as unknown as CrmSegment;

interface Internals {
  options: Signal<{ value: string | number; label: string }[]>;
  pick: WritableSignal<number | null>;
  add(): Promise<void>;
  remove(id: number): Promise<void>;
}

describe('CrmCustomerSegmentsComponent — segment a customer from the pipeline (QUI-1135)', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<CrmCustomerSegmentsComponent>;
  let memberships: CustomerCrmMemberships;

  const internals = () => fixture.componentInstance as unknown as Internals;
  const html = () => fixture.nativeElement as HTMLElement;

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    memberships = {
      customer_id: 4,
      tags: [],
      segments: [
        { id: 1, name: 'VIP', is_dynamic: false, via: 'manual' },
        { id: 2, name: 'Frecuentes', is_dynamic: true, via: 'rule' },
      ],
    };
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'customerSegments',
      'addToSegment',
      'removeFromSegment',
    ]);
    crm.customerSegments.and.callFake(() => of(memberships));
    crm.addToSegment.and.callFake((customerId: number, segmentId: number) =>
      of({
        ...memberships,
        segments: [...memberships.segments, { id: segmentId, name: 'Mayoristas', is_dynamic: false, via: 'manual' as const }],
      }),
    );
    crm.removeFromSegment.and.callFake(() =>
      of({ ...memberships, segments: memberships.segments.filter((row) => row.id !== 1) }),
    );
    await TestBed.configureTestingModule({
      imports: [CrmCustomerSegmentsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        {
          provide: CrmSegmentsService,
          useValue: {
            segments: () =>
              of([segment(1, 'VIP'), segment(2, 'Frecuentes', true), segment(3, 'Mayoristas')]),
          },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    })
      .overrideComponent(CrmCustomerSegmentsComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CrmCustomerSegmentsComponent);
    fixture.componentRef.setInput('customerId', 4);
    fixture.componentRef.setInput('origin', { source: 'pipeline', opportunity_id: 30 });
    fixture.detectChanges();
    await settle();
  });

  it('shows the current segments and offers only the ones the customer is not in', () => {
    expect(crm.customerSegments).toHaveBeenCalledWith(4);
    expect(html().textContent).toContain('VIP');
    expect(html().textContent).toContain('Frecuentes');
    expect(internals().options()).toEqual([{ value: 3, label: 'Mayoristas (manual)' }]);
  });

  it('only a manual membership can be removed from here', () => {
    const buttons = html().querySelectorAll('button[aria-label^="Quitar del segmento"]');
    expect(buttons.length).toBe(1);
    expect(buttons[0].getAttribute('aria-label')).toBe('Quitar del segmento VIP');
  });

  it('adding sends the opportunity as origin and the customer appears as a member', async () => {
    const changed: CustomerCrmMemberships[] = [];
    fixture.componentInstance.changed.subscribe((row) => changed.push(row));
    internals().pick.set(3);
    await internals().add();
    await settle();
    expect(crm.addToSegment).toHaveBeenCalledOnceWith(4, 3, { source: 'pipeline', opportunity_id: 30 });
    expect(html().textContent).toContain('Mayoristas');
    expect(internals().options()).toEqual([]);
    expect(changed.length).toBe(1);
  });

  it('removing sends the opportunity as origin too', async () => {
    await internals().remove(1);
    expect(crm.removeFromSegment).toHaveBeenCalledOnceWith(4, 1, {
      source: 'pipeline',
      opportunity_id: 30,
    });
  });
});

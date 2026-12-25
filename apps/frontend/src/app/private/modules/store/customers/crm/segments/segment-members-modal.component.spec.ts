import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { SegmentMembersModalComponent } from './segment-members-modal.component';

const segment = (is_dynamic: boolean) => ({ id: 7, name: 'VIP', is_dynamic }) as CrmSegment;

describe('SegmentMembersModalComponent — «Agregar clientes» (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentMembersModalComponent>;

  const open = async (value: CrmSegment, canManage: boolean) => {
    const api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segmentCustomers']);
    api.segmentCustomers.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    await TestBed.configureTestingModule({
      imports: [SegmentMembersModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CrmSegmentsService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SegmentMembersModalComponent);
    fixture.componentRef.setInput('segment', value);
    fixture.componentRef.setInput('canManage', canManage);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const addButton = () =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Agregar clientes'),
    );

  it('shows «Agregar clientes» on a manual segment for whoever manages segments', async () => {
    await open(segment(false), true);
    expect(addButton()).toBeTruthy();
  });

  it('hides it on an automatic segment and explains why', async () => {
    await open(segment(true), true);
    expect(addButton()).toBeUndefined();
    const note = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="dynamic-add-note"]');
    expect(note?.textContent).toContain('se arma solo con sus reglas');
  });

  it('hides it without permission to manage segments', async () => {
    await open(segment(false), false);
    expect(addButton()).toBeUndefined();
  });
});

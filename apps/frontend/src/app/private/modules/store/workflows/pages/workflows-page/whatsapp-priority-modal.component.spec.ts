import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { WhatsappPriorityModalComponent, moveFlow, priorityFlows } from './whatsapp-priority-modal.component';
import { WorkflowDefinitionRow } from '../../interfaces/workflow.interfaces';

describe('WhatsappPriorityModalComponent', () => {
  let fixture: ComponentFixture<WhatsappPriorityModalComponent>;
  let component: WhatsappPriorityModalComponent;
  let api: jasmine.SpyObj<WorkflowsApiService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    api = jasmine.createSpyObj('WorkflowsApiService', ['listDefinitions', 'setDefinitionsPriority']);
    api.listDefinitions.and.returnValue(
      of({
        data: [
          { id: 1, name: 'Ventas', status: 'active' },
          { id: 2, name: 'Soporte', status: 'active' },
          { id: 3, name: 'Viejo', status: 'archived' },
        ],
        meta: { total: 3 },
      }) as never,
    );
    api.setDefinitionsPriority.and.returnValue(of([]));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [WhatsappPriorityModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: WorkflowsApiService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    });
    fixture = TestBed.createComponent(WhatsappPriorityModalComponent);
    component = fixture.componentInstance;
  });

  const open = async () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };

  it('loads the flows in the owner order (sort=priority) without archived ones', async () => {
    await open();
    expect(api.listDefinitions).toHaveBeenCalledWith({ sort: 'priority', limit: 100 });
    expect(component.flows().map((f) => f.name)).toEqual(['Ventas', 'Soporte']);
  });

  it('moving a flow down and saving sends the full ids order', async () => {
    await open();
    component.move(0, 1);
    component.save();
    expect(api.setDefinitionsPriority).toHaveBeenCalledWith([2, 1]);
    expect(toast.success).toHaveBeenCalled();
    expect(component.isOpen()).toBeFalse();
  });

  it('H14 · lists only WhatsApp flows the caller can design', () => {
    const def = (extra: Partial<WorkflowDefinitionRow>): WorkflowDefinitionRow =>
      ({ id: 1, name: 'A', status: 'active', ...extra }) as WorkflowDefinitionRow;
    expect(
      priorityFlows([
        def({ id: 1, name: 'Ventas', listens_whatsapp: true, can_design: true }),
        def({ id: 2, name: 'Compras', listens_whatsapp: false, can_design: true }),
        def({ id: 3, name: 'Ajeno', listens_whatsapp: true, can_design: false }),
        def({ id: 4, name: 'Viejo', status: 'archived', listens_whatsapp: true }),
        def({ id: 5, name: 'Sin datos' }),
      ]).map((f) => f.name),
    ).toEqual(['Ventas', 'Sin datos']);
  });

  it('H16 · the empty list is a <li> inside the <ol>', async () => {
    api.listDefinitions.and.returnValue(of({ data: [], meta: { total: 0 } }) as never);
    await open();
    const empty = document.querySelector('[data-testid="priority-empty"]');
    expect(empty?.tagName).toBe('LI');
    expect(empty?.parentElement?.tagName).toBe('OL');
    expect(document.querySelector('[data-testid="priority-list"] > p')).toBeNull();
  });

  it('moveFlow ignores moves out of range', () => {
    expect(moveFlow([1, 2], 0, -1)).toEqual([1, 2]);
    expect(moveFlow([1, 2, 3], 2, -1)).toEqual([1, 3, 2]);
  });
});

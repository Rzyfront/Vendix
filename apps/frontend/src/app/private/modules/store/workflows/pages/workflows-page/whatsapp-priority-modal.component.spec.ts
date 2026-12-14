import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { WhatsappPriorityModalComponent, moveFlow } from './whatsapp-priority-modal.component';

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

  it('moveFlow ignores moves out of range', () => {
    expect(moveFlow([1, 2], 0, -1)).toEqual([1, 2]);
    expect(moveFlow([1, 2, 3], 2, -1)).toEqual([1, 3, 2]);
  });
});

import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { PlanPaywallService } from '../../../../../../../core/services/plan-paywall.service';
import {
  WorkflowDefinitionV1,
  WorkflowStageDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowAiPlanService } from '../../../services/workflow-ai-plan.service';
import { WorkflowsApiService } from '../../../services/workflows-api.service';
import { WorkflowEditorStore } from '../../workflow-editor.store';
import { NODE_LIBRARY_STORAGE, WorkflowNodeLibraryService } from '../library/workflow-node-library.service';
import { WorkflowCanvasComponent } from './workflow-canvas.component';

const inicio = {
  key: 'atender',
  name: 'Atender',
  type: 'form',
  start: true,
  assignee: { kind: 'role', role: 'manager' },
  transitions: [{ on: 'submit', to: 'fin' }],
} as unknown as WorkflowStageDef;
const fin = { key: 'fin', name: 'Fin', type: 'end', outcome: 'approved' } as unknown as WorkflowStageDef;

describe('QUI-1252 · WorkflowCanvasComponent con disparadores', () => {
  let fixture: ComponentFixture<WorkflowCanvasComponent>;
  let store: WorkflowEditorStore;
  const el = () => fixture.nativeElement as HTMLElement;
  const q = (testid: string) => el().querySelector<HTMLElement>(`[data-testid="${testid}"]`);

  beforeEach(async () => {
    const definition = {
      key: 'ventas',
      name: 'Ventas',
      fields: [],
      stages: [inicio, fin],
      triggers: [{ kind: 'manual' }, { kind: 'event', event: 'whatsapp.message_received' }],
    } as unknown as WorkflowDefinitionV1;
    const api = {
      getDefinition: () => of({ id: 2, name: 'Ventas' }),
      getDraft: () => of({ definition, draft_updated_at: '2026-12-14T00:00:00Z' }),
      saveDraft: () => of({ draft_updated_at: '2026-12-14T00:00:01Z' }),
    };
    const storage: Record<string, string> = {};
    await TestBed.configureTestingModule({
      imports: [WorkflowCanvasComponent],
      providers: [
        provideZonelessChangeDetection(),
        WorkflowEditorStore,
        WorkflowNodeLibraryService,
        { provide: WorkflowsApiService, useValue: api },
        { provide: NODE_LIBRARY_STORAGE, useValue: { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: string) => (storage[k] = v) } },
        {
          provide: AuthFacade,
          useValue: { user: () => ({ store: { id: 3 } }), userId: () => 8, isOwner: () => true, hasPermission: () => true },
        },
        { provide: WorkflowAiPlanService, useValue: { aiNodesEnabled: () => true, allowAiNode: () => true } },
        { provide: PlanPaywallService, useValue: { featureLock: () => null, requireFeature: () => true } },
      ],
    }).compileComponents();
    store = TestBed.inject(WorkflowEditorStore);
    store.load(2);
    fixture = TestBed.createComponent(WorkflowCanvasComponent);
    await fixture.whenStable();
  });

  it('dibuja cada disparador como nodo de inicio con una flecha a la etapa inicial', () => {
    expect(q('canvas-trigger-manual')!.textContent).toContain('Inicio manual');
    expect(q('canvas-trigger-event:whatsapp.message_received')!.textContent).toContain('Mensaje de WhatsApp recibido');
    expect(q('canvas-trigger-edge-manual')).not.toBeNull();
    expect(q('canvas-trigger-edge-event:whatsapp.message_received')).not.toBeNull();
    expect(q('canvas-trigger-manual')!.getAttribute('aria-label')).toContain('inicia en «Atender»');
  });

  it('al tocar un disparador lo selecciona y se puede quitar desde la barra de selección', async () => {
    q('canvas-trigger-event:whatsapp.message_received')!.click();
    await fixture.whenStable();
    expect(store.triggerSelection()).toBe('event:whatsapp.message_received');
    expect(q('canvas-trigger-selection')!.textContent).toContain('Disparador seleccionado');
    expect(q('canvas-selection')).toBeNull();
    const remove = Array.from(q('canvas-trigger-selection')!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Quitar disparador'),
    )!;
    remove.click();
    await fixture.whenStable();
    expect(store.draft()!.triggers).toEqual([{ kind: 'manual' }]);
    expect(q('canvas-trigger-event:whatsapp.message_received')).toBeNull();
  });

  it('elegir «Venta creada» en la biblioteca agrega el nodo al lienzo sin crear etapas', async () => {
    q('library-pick-trigger:event:order.created')!.click();
    await fixture.whenStable();
    expect(store.draft()!.triggers).toContain({ kind: 'event', event: 'order.created' });
    expect(store.draft()!.stages.length).toBe(2);
    expect(q('canvas-trigger-event:order.created')).not.toBeNull();
    expect(store.triggerSelection()).toBe('event:order.created');
  });
});

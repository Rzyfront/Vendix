import { provideHttpClient } from '@angular/common/http';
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

describe('QUI-1258 · WorkflowCanvasComponent con disparadores', () => {
  let fixture: ComponentFixture<WorkflowCanvasComponent>;
  let store: WorkflowEditorStore;
  const q = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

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

  const pointer = (target: HTMLElement, type: string, x = 0, y = 0) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0 }));
  const events = () => store.draft()!.triggers!.map((t) => (t.kind === 'event' ? t.event : t.kind));

  it('un flujo viejo abre con cada disparador como nodo y su flecha a la etapa inicial', () => {
    const [manual, whatsapp] = store.draft()!.triggers!.map((t) => t.id);
    expect(q(`canvas-trigger-${manual}`)!.textContent).toContain('Inicio manual');
    expect(q(`canvas-trigger-${whatsapp}`)!.textContent).toContain('Mensaje de WhatsApp recibido');
    expect(q(`canvas-trigger-edge-${manual}`)).not.toBeNull();
    expect(q(`canvas-trigger-${manual}`)!.getAttribute('aria-label')).toContain('inicia en «Atender»');
    expect(q('canvas-node-atender')).not.toBeNull();
    expect(store.dirty()).toBeFalse();
  });

  it('mover un nodo hacia abajo no refresca la página', () => {
    const [manual] = store.draft()!.triggers!.map((t) => t.id);
    for (const node of [`canvas-trigger-${manual}`, 'canvas-node-atender']) {
      expect(q(node)!.hasAttribute('data-no-pull-refresh')).withContext(node).toBeTrue();
    }
  });

  it('el nodo «Disparador» pide el evento; al elegirlo queda en el lienzo sin crear etapas', async () => {
    q('library-pick-trigger')!.click();
    await fixture.whenStable();
    expect(events().length).toBe(2);
    expect(q('event-group-Ventas')).not.toBeNull();
    expect((q('event-option-whatsapp.message_received') as HTMLButtonElement).disabled).toBeTrue();
    q('event-option-order.paid')!.click();
    await fixture.whenStable();
    expect(events()).toEqual(['manual', 'whatsapp.message_received', 'order.paid']);
    expect(store.draft()!.stages.length).toBe(2);
    expect(q(`canvas-trigger-${store.triggerSelection()}`)!.textContent).toContain('Venta pagada');
    expect(q('trigger-event-picker')).toBeNull();
  });

  it('cerrar la lista sin elegir no deja nodo', async () => {
    q('library-pick-trigger')!.click();
    await fixture.whenStable();
    fixture.componentInstance.pickingEvent.set(false);
    await fixture.whenStable();
    expect(events().length).toBe(2);
    expect(store.dirty()).toBeFalse();
  });

  it('se selecciona, se mueve con el teclado y se quita como cualquier nodo', async () => {
    const id = store.draft()!.triggers![0].id!;
    q(`canvas-trigger-${id}`)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(store.triggerSelection()).toBe(id);
    expect(store.draft()!.triggers![0].ui).toBeDefined();
    Array.from(q('canvas-trigger-selection')!.querySelectorAll('button')).find((b) => b.textContent?.includes('Quitar disparador'))!.click();
    await fixture.whenStable();
    expect(events()).toEqual(['whatsapp.message_received']);
  });

  it('se conecta a otro paso tocando su punto y luego el paso; una etapa final no se acepta', async () => {
    store.updateStage('fin', (s) => ({ ...s, type: 'form', outcome: undefined }) as WorkflowStageDef);
    await fixture.whenStable();
    const id = store.draft()!.triggers![1].id!;
    const port = q(`canvas-trigger-port-${id}`)!;
    port.setPointerCapture = () => undefined;
    const connectTo = async (stage: string) => {
      pointer(port, 'pointerdown');
      pointer(port, 'pointerup');
      await fixture.whenStable();
      expect(q('canvas-armed')!.textContent).toContain('Mensaje de WhatsApp recibido');
      pointer(q(`canvas-node-${stage}`)!, 'pointerdown');
      await fixture.whenStable();
    };
    await connectTo('fin');
    expect(store.draft()!.triggers![1].to).toBe('fin');
    await connectTo('atender');
    expect(store.draft()!.triggers![1].to).toBeUndefined();
    store.updateStage('fin', (s) => ({ ...s, type: 'end', outcome: 'completed' }) as WorkflowStageDef);
    await fixture.whenStable();
    await connectTo('fin');
    expect(store.draft()!.triggers![1].to).toBeUndefined();
  });

  it('marca en el lienzo el paso que usa un dato que no traen todos sus disparadores', async () => {
    store.updateStage('atender', (s) => ({
      ...s,
      on_enter: [{ action: 'vendix.whatsapp.end_turn', map: {} }],
    }) as unknown as WorkflowStageDef);
    await fixture.whenStable();
    const badge = q('canvas-node-atender')!.querySelector('[data-testid="node-data-warning"]');
    expect(badge?.getAttribute('title')).toContain('el chat de WhatsApp');
    expect(badge?.getAttribute('title')).toContain('«Inicio manual»');
    expect(q('canvas-node-fin')!.querySelector('[data-testid="node-data-warning"]')).toBeNull();
  });
});

import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { WorkflowAiPlanService } from '../../services/workflow-ai-plan.service';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { CanvasPaletteComponent } from './canvas/canvas-palette.component';
import { AI_NODE_PALETTE, STAGE_PALETTE } from './canvas/canvas.utils';
import { StageListComponent } from './stage-list.component';

describe('QUI-1094 · nodos de IA al agregar etapas', () => {
  let store: { draft: ReturnType<typeof signal>; selectedKey: ReturnType<typeof signal>; issuesByStage: ReturnType<typeof signal>; addStage: jasmine.Spy };
  let aiPlan: jasmine.SpyObj<WorkflowAiPlanService>;

  beforeEach(() => {
    store = {
      draft: signal({ stages: [] }),
      selectedKey: signal(null),
      issuesByStage: signal(new Map()),
      addStage: jasmine.createSpy('addStage').and.returnValue('llm'),
    };
    aiPlan = jasmine.createSpyObj('WorkflowAiPlanService', ['allowAiNode', 'ensureLoaded', 'openPaywall']);
    TestBed.configureTestingModule({
      imports: [StageListComponent, CanvasPaletteComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WorkflowEditorStore, useValue: store },
        { provide: WorkflowAiPlanService, useValue: aiPlan },
      ],
    });
  });

  const llm = AI_NODE_PALETTE[0];
  const form = STAGE_PALETTE.find((e) => e.type === 'form')!;

  it('con el interruptor, agrega el nodo LLM como paso de IA con su tarea', () => {
    aiPlan.allowAiNode.and.returnValue(true);
    const c = TestBed.createComponent(StageListComponent).componentInstance;
    c.addEntry(llm);
    expect(store.addStage).toHaveBeenCalledWith('ai', 'draft');
  });

  it('sin el interruptor, el nodo de IA no se agrega (el gate abre el paywall)', () => {
    aiPlan.allowAiNode.and.returnValue(false);
    const c = TestBed.createComponent(StageListComponent).componentInstance;
    c.addEntry(llm);
    expect(aiPlan.allowAiNode).toHaveBeenCalled();
    expect(store.addStage).not.toHaveBeenCalled();
  });

  it('los pasos que no son de IA no pasan por el gate de plan', () => {
    const c = TestBed.createComponent(StageListComponent).componentInstance;
    c.addEntry(form);
    expect(aiPlan.allowAiNode).not.toHaveBeenCalled();
    expect(store.addStage).toHaveBeenCalledWith('form', undefined);
  });

  it('la paleta muestra los nodos de IA con la marca IA Business cuando el plan no los incluye', () => {
    const fixture = TestBed.createComponent(CanvasPaletteComponent);
    fixture.componentRef.setInput('aiLocked', true);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const button = el.querySelector('[data-testid="palette-ai:draft"]');
    expect(button?.textContent).toContain('LLM');
    expect(button?.textContent).toContain('IA Business');
    expect(el.querySelector('[data-testid="palette-form"]')?.textContent).not.toContain('IA Business');
    const emitted: unknown[] = [];
    fixture.componentInstance.add.subscribe((e) => emitted.push(e));
    (button as HTMLButtonElement).click();
    expect(emitted).toEqual([llm]);
  });
});

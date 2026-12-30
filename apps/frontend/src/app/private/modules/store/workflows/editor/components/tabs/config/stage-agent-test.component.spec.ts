import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { Observable, of } from 'rxjs';
import { WorkflowStageDef } from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { SubscriptionAccessService } from '../../../../../../../../core/services/subscription-access.service';
import { AccessGateService } from '../../../../../../../../core/services/access-gate.service';
import { AgentStepTestResult, WorkflowsApiService } from '../../../../services/workflows-api.service';
import { WorkflowEditorStore } from '../../../workflow-editor.store';
import { StageAgentTestComponent, toolCallText } from './stage-agent-test.component';

const stage: WorkflowStageDef = {
  key: 'responder',
  name: 'Responder con IA',
  type: 'ai_agent',
  agent: { rules: 'Saluda y ayuda.', replies_cap: 5 },
  transitions: [],
};

const preview: AgentStepTestResult = {
  status: 'preview',
  kind: 'agent',
  instructions: 'Atiendes por WhatsApp a un cliente de la tienda «Tienda Uno».\nREGLAS DEL DUEÑO (síguelas):\nSaluda y ayuda.',
  tools: [
    { name: 'vendix_catalog_search_products', label: 'Buscar productos, precios y disponibilidad', mode: 'auto', kind: 'read' },
    { name: 'vendix_whatsapp_handoff', label: 'Pasar el chat a una persona', mode: 'ask', kind: 'write' },
  ],
  tools_without_permission: [{ name: 'vendix_customer_balance', label: 'Consultar saldo del cliente' }],
};

const answer: AgentStepTestResult = {
  ...preview,
  status: 'success',
  reply: 'Hola, sí tenemos arroz.',
  tool_calls: [],
  model: 'modelo-x',
  tokens: 62,
};

describe('StageAgentTestComponent (QUI-1215 T13)', () => {
  let fixture: ComponentFixture<StageAgentTestComponent>;
  const api = { testAgentStep: jasmine.createSpy('testAgentStep') };
  const openPaywall = jasmine.createSpy('openPaywall');
  const dirty = signal(false);
  const el = () => fixture.nativeElement as HTMLElement;
  const text = (id: string) => el().querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
  const button = (id: string) => el().querySelector(`[data-testid="${id}"] button`) as HTMLButtonElement;

  function setup(result: Observable<AgentStepTestResult>, current: WorkflowStageDef = stage) {
    api.testAgentStep.calls.reset();
    openPaywall.calls.reset();
    api.testAgentStep.and.returnValue(result);
    dirty.set(false);
    TestBed.configureTestingModule({
      imports: [StageAgentTestComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: WorkflowsApiService, useValue: api },
        { provide: SubscriptionAccessService, useValue: { openPaywall } },
        {
          provide: WorkflowEditorStore,
          useValue: { dirty, savingNow: signal(false), definitionId: signal(7) },
        },
      ],
    });
    fixture = TestBed.createComponent(StageAgentTestComponent);
    fixture.componentRef.setInput('stage', current);
    fixture.detectChanges();
  }

  it('avisa que no envía nada ni ejecuta herramientas y que probar con la IA gasta tokens', () => {
    setup(of(preview));
    expect(el().textContent).toContain('No se envía nada al cliente ni se ejecuta ninguna herramienta.');
    expect(el().textContent).toContain('gasta tokens de tu tienda');
  });

  it('sin mensaje de ejemplo no deja probar', () => {
    setup(of(preview));
    expect(button('agent-test-preview').disabled).toBeTrue();
    expect(button('agent-test-model').disabled).toBeTrue();
    fixture.componentInstance.run(false);
    expect(api.testAgentStep).not.toHaveBeenCalled();
  });

  it('con cambios sin guardar no deja probar y dice por qué', () => {
    setup(of(preview));
    fixture.componentInstance.setMessage('Hola');
    dirty.set(true);
    fixture.detectChanges();
    expect(button('agent-test-preview').disabled).toBeTrue();
    expect(text('agent-test-blocker')).toContain('Guarda el borrador para probar este paso');
  });

  it('«Ver qué recibe la IA» pide la vista previa (sin modelo) y muestra instrucciones y herramientas con su modo', () => {
    setup(of(preview));
    fixture.componentInstance.setMessage('  ¿Tienen arroz?  ');
    fixture.detectChanges();
    expect(button('agent-test-preview').disabled).toBeFalse();
    fixture.componentInstance.run(false);
    fixture.detectChanges();
    expect(api.testAgentStep).toHaveBeenCalledOnceWith(7, {
      stage_key: 'responder',
      message: '¿Tienen arroz?',
      run_model: false,
    });
    expect(text('agent-test-instructions')).toContain('REGLAS DEL DUEÑO');
    const tools = text('agent-test-tools');
    expect(tools).toContain('Buscar productos, precios y disponibilidad');
    expect(tools).toContain('La usa sola');
    expect(tools).toContain('Pide permiso');
    expect(text('agent-test-no-permission')).toContain('Consultar saldo del cliente');
    expect(el().querySelector('[data-testid="agent-test-answer"]')).toBeNull();
  });

  it('«Probar con la IA» muestra la respuesta, el modelo y los tokens', () => {
    setup(of(answer));
    fixture.componentInstance.setMessage('¿Tienen arroz?');
    fixture.componentInstance.run(true);
    fixture.detectChanges();
    expect(api.testAgentStep.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ run_model: true }),
    );
    const box = text('agent-test-answer');
    expect(text('agent-test-reply')).toContain('Hola, sí tenemos arroz.');
    expect(box).toContain('modelo-x');
    expect(box).toContain('62 tokens');
  });

  it('sin respuesta ni herramientas dice «La IA no respondería nada»; con llamadas dice a qué herramienta llamaría', () => {
    setup(of({ ...answer, reply: '' }));
    fixture.componentInstance.setMessage('ok');
    fixture.componentInstance.run(true);
    fixture.detectChanges();
    expect(text('agent-test-reply')).toContain('La IA no respondería nada.');

    TestBed.resetTestingModule();
    setup(
      of({
        ...answer,
        reply: '',
        tool_calls: [
          { name: 'vendix_catalog_search_products', label: 'Buscar productos, precios y disponibilidad', mode: 'auto', args: { query: 'arroz' } },
        ],
      }),
    );
    fixture.componentInstance.setMessage('¿arroz?');
    fixture.componentInstance.run(true);
    fixture.detectChanges();
    expect(text('agent-test-calls')).toContain(
      'La IA llamaría a «Buscar productos, precios y disponibilidad» con {"query":"arroz"}',
    );
    expect(el().querySelector('[data-testid="agent-test-reply"]')).toBeNull();
  });

  it('sin tokens abre el paywall de IA; una falla muestra su mensaje', () => {
    setup(of({ ...preview, status: 'skipped_quota', message: 'Sin cupo' }));
    fixture.componentInstance.setMessage('Hola');
    fixture.componentInstance.run(true);
    fixture.detectChanges();
    expect(openPaywall).toHaveBeenCalledOnceWith('SUBSCRIPTION_006', 'Sin cupo');

    TestBed.resetTestingModule();
    setup(of({ ...preview, status: 'failed', message: 'La IA no respondió tras varios intentos' }));
    fixture.componentInstance.setMessage('Hola');
    fixture.componentInstance.run(true);
    fixture.detectChanges();
    expect(text('agent-test-message')).toContain('no respondió');
  });

  it('con el plan sin nodos de IA no llama al servidor', () => {
    setup(of(preview));
    TestBed.inject(AccessGateService).planSwitches.set({
      electronic_emission_enabled: null,
      ai_workflow_nodes_enabled: false,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    });
    fixture.componentInstance.setMessage('Hola');
    fixture.componentInstance.run(false);
    expect(api.testAgentStep).not.toHaveBeenCalled();
  });

  it('toolCallText: sin argumentos lo dice', () => {
    expect(toolCallText({ name: 'x', label: 'Terminar el turno de la IA', mode: 'auto', args: {} })).toBe(
      'La IA llamaría a «Terminar el turno de la IA» sin datos',
    );
  });
});

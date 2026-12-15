import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WorkflowDefinitionV1 } from '../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { TriggerPropertiesComponent } from './trigger-properties.component';

describe('QUI-1258 · TriggerPropertiesComponent', () => {
  let fixture: ComponentFixture<TriggerPropertiesComponent>;
  let store: WorkflowEditorStore;
  const q = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  const id = (index: number) => store.draft()!.triggers![index].id!;

  beforeEach(async () => {
    const definition = {
      key: 'wa',
      name: 'WhatsApp',
      fields: [{ key: 'nota', type: 'text', label: 'Nota' }],
      stages: [
        { key: 'atender', name: 'Atender', type: 'form', start: true, assignee: { kind: 'initiator' } },
        { key: 'cobrar', name: 'Cobrar', type: 'form', assignee: { kind: 'role', role: 'manager' } },
        { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
      ],
      triggers: [{ kind: 'manual' }, { kind: 'event', event: 'whatsapp.message_received' }],
    } as unknown as WorkflowDefinitionV1;
    const api = {
      getDefinition: () => of({ id: 2, name: 'WhatsApp' }),
      getDraft: () => of({ definition, draft_updated_at: '2026-12-14T00:00:00Z' }),
      saveDraft: () => of({ draft_updated_at: '2026-12-14T00:00:01Z' }),
    };
    await TestBed.configureTestingModule({
      imports: [TriggerPropertiesComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        WorkflowEditorStore,
        { provide: WorkflowsApiService, useValue: api },
      ],
    }).compileComponents();
    store = TestBed.inject(WorkflowEditorStore);
    store.load(2);
    fixture = TestBed.createComponent(TriggerPropertiesComponent);
  });

  it('sin disparador seleccionado no muestra nada', async () => {
    await fixture.whenStable();
    expect(q('trigger-properties')).toBeNull();
  });

  it('WhatsApp abre su configuración, avisa que nadie inicia y se puede quitar', async () => {
    store.selectTrigger(id(1));
    await fixture.whenStable();
    const text = q('trigger-properties')!.textContent ?? '';
    expect(text).toContain('Mensaje de WhatsApp recibido');
    expect(text).toContain('Disparador · WhatsApp');
    expect(text).toContain('Chats en los que actúa');
    expect(q('trigger-initiator-hint')).not.toBeNull();
    fixture.componentInstance.setStage('cobrar');
    await fixture.whenStable();
    expect(q('trigger-initiator-hint')).toBeNull();
    (q('trigger-remove')!.querySelector('button') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(store.draft()!.triggers!.map((t) => t.kind)).toEqual(['manual']);
    expect(q('trigger-properties')).toBeNull();
  });

  it('el inicio manual es un disparador más: se puede quitar y no ofrece etapas finales', async () => {
    store.selectTrigger(id(0));
    await fixture.whenStable();
    expect(q('trigger-remove')).not.toBeNull();
    expect(q('trigger-initiator-hint')).toBeNull();
    expect(fixture.componentInstance.stageOptions().map((o) => o.value)).toEqual(['atender', 'cobrar']);
  });

  it('«Cambiar evento» conserva el nodo', async () => {
    const trigger = id(1);
    store.setTriggerStage(trigger, 'cobrar');
    store.selectTrigger(trigger);
    await fixture.whenStable();
    (q('trigger-change-event')!.querySelector('button') as HTMLButtonElement).click();
    await fixture.whenStable();
    q('event-option-order.paid')!.click();
    await fixture.whenStable();
    expect(store.draft()!.triggers![1]).toEqual({ id: trigger, kind: 'event', event: 'order.paid', to: 'cobrar' });
    expect(q('trigger-properties')!.textContent).toContain('Venta pagada');
  });

  it('«No repetir» arranca apagada en un flujo viejo, se enciende en 24 horas y explica a quién compara', async () => {
    store.selectTrigger(id(1));
    await fixture.whenStable();
    expect(q('no-repeat-hours')).toBeNull();
    fixture.componentInstance.setNoRepeat(true);
    await fixture.whenStable();
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 24 });
    expect(q('no-repeat-help')!.textContent).toContain('el mismo cliente ni el mismo chat');
    fixture.componentInstance.setHours('');
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 24 });
    fixture.componentInstance.setHours('6');
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 6 });
    store.selectTrigger(id(0));
    await fixture.whenStable();
    expect(q('no-repeat-help')!.textContent).toContain('siempre entra');
  });

  it('avisa junto a «No repetir» cuando otro evento del flujo cuenta el mismo registro', async () => {
    store.addTrigger('cash_session.opened');
    store.addTrigger('cash_session.closed');
    await fixture.whenStable();
    expect(q('no-repeat-shared')).toBeNull();
    fixture.componentInstance.setNoRepeat(true);
    await fixture.whenStable();
    expect(q('no-repeat-shared')!.textContent).toContain('cuentan la misma sesión de caja');
    store.selectTrigger(id(1));
    await fixture.whenStable();
    expect(q('no-repeat-shared')).toBeNull();
  });
});

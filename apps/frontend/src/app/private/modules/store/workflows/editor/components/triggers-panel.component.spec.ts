import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { WorkflowDefinitionV1 } from '../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { TriggersPanelComponent } from './triggers-panel.component';

describe('TriggersPanelComponent (WhatsApp trigger)', () => {
  let fixture: ComponentFixture<TriggersPanelComponent>;
  let component: TriggersPanelComponent;
  const draft = signal<WorkflowDefinitionV1 | null>(null);
  const store = {
    draft,
    patchDefinition: jasmine
      .createSpy('patchDefinition')
      .and.callFake((patch: Partial<WorkflowDefinitionV1>) =>
        draft.update((d) => ({ ...(d as WorkflowDefinitionV1), ...patch })),
      ),
  };

  beforeEach(() => {
    store.patchDefinition.calls.reset();
    draft.set({
      schema: 'vendix.workflow/v1',
      key: 'wa',
      name: 'WhatsApp',
      fields: [],
      stages: [],
      triggers: [{ kind: 'manual' }, { kind: 'event', event: 'whatsapp.message_received' }],
    } as unknown as WorkflowDefinitionV1);
    TestBed.configureTestingModule({
      imports: [TriggersPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: WorkflowEditorStore, useValue: store },
      ],
    });
    fixture = TestBed.createComponent(TriggersPanelComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('shows «Chats en los que actúa» only for the WhatsApp event', () => {
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Chats en los que actúa');
    draft.update((d) => ({ ...(d as WorkflowDefinitionV1), triggers: [{ kind: 'manual' }] }));
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('Chats en los que actúa');
  });

  it('saves the whatsapp block in the event trigger and removes it when empty', () => {
    component.setWhatsapp(0, { only_unassigned: true, silence: { after_human_reply: 'until_resumed' } });
    expect(draft()?.triggers).toContain(
      jasmine.objectContaining({
        kind: 'event',
        event: 'whatsapp.message_received',
        whatsapp: { only_unassigned: true, silence: { after_human_reply: 'until_resumed' } },
      }),
    );
    component.setWhatsapp(0, undefined);
    expect(draft()?.triggers).toContain({ kind: 'event', event: 'whatsapp.message_received' });
  });
});

describe('QUI-1252 · TriggersPanelComponent enfocado en un disparador', () => {
  let fixture: ComponentFixture<TriggersPanelComponent>;
  const draft = signal<WorkflowDefinitionV1 | null>(null);
  const store = {
    draft,
    patchDefinition: jasmine
      .createSpy('patchDefinition')
      .and.callFake((patch: Partial<WorkflowDefinitionV1>) =>
        draft.update((d) => ({ ...(d as WorkflowDefinitionV1), ...patch })),
      ),
    selectTrigger: jasmine.createSpy('selectTrigger'),
  };

  function text(): string {
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  }

  /** Labels of the selectors and inputs rendered (the event picker is the one labelled «Cuando»). */
  function labels(): string[] {
    return Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('label')).map((l) => (l.textContent ?? '').trim());
  }

  beforeEach(() => {
    store.patchDefinition.calls.reset();
    draft.set({
      schema: 'vendix.workflow/v1',
      key: 'ventas',
      name: 'Ventas',
      fields: [],
      stages: [],
      triggers: [
        { kind: 'manual' },
        { kind: 'schedule', cron: '0 8 * * 1' },
        { kind: 'event', event: 'order.created' },
        { kind: 'event', event: 'whatsapp.message_received' },
        { kind: 'webhook' },
      ],
    } as unknown as WorkflowDefinitionV1);
    TestBed.configureTestingModule({
      imports: [TriggersPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: WorkflowEditorStore, useValue: store },
      ],
    });
    fixture = TestBed.createComponent(TriggersPanelComponent);
  });

  it('sin foco sigue mostrando el panel completo con sus botones de agregar', () => {
    fixture.detectChanges();
    expect(text()).toContain('Agregar disparador por evento');
    expect(text()).toContain('Agregar programación');
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="event-trigger"]').length).toBe(2);
    expect(labels()).toContain('Cuando');
  });

  it('enfocado en WhatsApp muestra solo su configuración (filtros de chats), sin «Cuando» ni agregar', () => {
    fixture.componentRef.setInput('focus', 'event:whatsapp.message_received');
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelectorAll('[data-testid="event-trigger"]').length).toBe(1);
    expect(text()).toContain('Chats en los que actúa');
    expect(text()).not.toContain('Agregar disparador por evento');
    expect(labels()).not.toContain('Cuando');
    expect(root.querySelector('[data-testid="schedule-trigger"]')).toBeNull();
    expect(root.querySelector('[data-testid="webhook-trigger"]')).toBeNull();
  });

  it('enfocado en un horario muestra solo ese horario y editarlo actualiza triggers[]', () => {
    fixture.componentRef.setInput('focus', 'schedule:0');
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelectorAll('[data-testid="schedule-trigger"]').length).toBe(1);
    expect(root.querySelector('[data-testid="event-trigger"]')).toBeNull();
    fixture.componentInstance.setCron(0, '0 8 * * *');
    expect(draft()?.triggers).toContain({ kind: 'schedule', cron: '0 8 * * *' });
    expect(draft()?.triggers).toContain({ kind: 'event', event: 'whatsapp.message_received' });
  });
});

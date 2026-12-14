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

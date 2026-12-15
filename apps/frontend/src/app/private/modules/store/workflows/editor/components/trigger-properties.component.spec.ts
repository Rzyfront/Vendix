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

describe('QUI-1252 · TriggerPropertiesComponent', () => {
  let fixture: ComponentFixture<TriggerPropertiesComponent>;
  let store: WorkflowEditorStore;
  const el = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    const definition = {
      key: 'wa',
      name: 'WhatsApp',
      fields: [],
      stages: [],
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
    expect(el().querySelector('[data-testid="trigger-properties"]')).toBeNull();
  });

  it('el disparador de WhatsApp abre su configuración (chats y silencio) y se puede quitar', async () => {
    store.selectTrigger('event:whatsapp.message_received');
    await fixture.whenStable();
    const text = el().textContent ?? '';
    expect(text).toContain('Mensaje de WhatsApp recibido');
    expect(text).toContain('Disparador · WhatsApp');
    expect(text).toContain('Chats en los que actúa');
    (el().querySelector('[data-testid="trigger-remove"] button') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(store.draft()!.triggers).toEqual([{ kind: 'manual' }]);
    expect(el().querySelector('[data-testid="trigger-properties"]')).toBeNull();
  });

  it('el inicio manual explica que siempre está y no ofrece quitarlo', async () => {
    store.selectTrigger('manual');
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="trigger-always"]')).not.toBeNull();
    expect(el().querySelector('[data-testid="trigger-remove"]')).toBeNull();
  });
});

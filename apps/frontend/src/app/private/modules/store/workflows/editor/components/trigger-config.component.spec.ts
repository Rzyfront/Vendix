import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WorkflowDefinitionV1, WorkflowTriggerDef } from '../../../../../../shared/workflows/contract/workflow-contract';
import { RecordsApiService } from '../../records/services/records-api.service';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { TriggerConfigComponent } from './trigger-config.component';

const PLACE = { ui: { x: 10, y: 20 }, to: 'cobrar' };
const TRIGGERS = [
  { id: 'horario', kind: 'schedule', cron: '0 8 * * 1', ...PLACE },
  { id: 'wa', kind: 'event', event: 'whatsapp.message_received', ...PLACE },
  { id: 'correo', kind: 'email', ...PLACE },
  { id: 'fecha', kind: 'record_date', field: '', days_before: 30, ...PLACE },
  { id: 'mano', kind: 'manual' },
] as WorkflowTriggerDef[];

describe('QUI-1258 · TriggerConfigComponent', () => {
  let fixture: ComponentFixture<TriggerConfigComponent>;
  let store: WorkflowEditorStore;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const current = (id: string) => store.draft()!.triggers!.find((t) => t.id === id)!;

  async function open(id: string): Promise<TriggerConfigComponent> {
    fixture.componentRef.setInput('trigger', current(id));
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  beforeEach(() => {
    const definition = {
      key: 'ventas',
      name: 'Ventas',
      fields: [{ key: 'asunto', type: 'text', label: 'Asunto' }],
      stages: [
        { key: 'inicio', name: 'Inicio', type: 'form', start: true, assignee: { kind: 'initiator' } },
        { key: 'cobrar', name: 'Cobrar', type: 'form', assignee: { kind: 'role', role: 'manager' } },
      ],
      entry: { no_repeat_hours: 24 },
      triggers: TRIGGERS,
    } as unknown as WorkflowDefinitionV1;
    TestBed.configureTestingModule({
      imports: [TriggerConfigComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        WorkflowEditorStore,
        {
          provide: WorkflowsApiService,
          useValue: {
            getDefinition: () => of({ id: 2 }),
            getDraft: () => of({ definition, draft_updated_at: null }),
            saveDraft: () => of({ draft_updated_at: null }),
          },
        },
        {
          provide: RecordsApiService,
          useValue: {
            listCollections: () =>
              of([{ key: 'contratos', name: 'Contratos', fields: [{ key: 'vence', type: 'date', label: 'Vence' }] }]),
          },
        },
      ],
    });
    store = TestBed.inject(WorkflowEditorStore);
    store.load(2);
    fixture = TestBed.createComponent(TriggerConfigComponent);
  });

  it('cambiar el horario conserva el lugar del nodo y la etapa donde entra', async () => {
    (await open('horario')).patch({ cron: '0 8 * * *' });
    expect(current('horario')).toEqual({ ...TRIGGERS[0], cron: '0 8 * * *' } as WorkflowTriggerDef);
    expect(text()).not.toContain('Chats en los que actúa');
  });

  it('WhatsApp muestra sus filtros, los guarda en su disparador y los quita cuando quedan vacíos', async () => {
    const config = await open('wa');
    expect(text()).toContain('Chats en los que actúa');
    config.setWhatsapp({ only_unassigned: true });
    expect(current('wa')).toEqual({ ...TRIGGERS[1], whatsapp: { only_unassigned: true } } as WorkflowTriggerDef);
    config.setWhatsapp(undefined);
    expect(current('wa')).toEqual(TRIGGERS[1]);
  });

  it('llena y vacía un campo con los datos del correo', async () => {
    const config = await open('correo');
    config.setMap('asunto', '{{email.subject}}');
    expect(current('correo')).toEqual({ ...TRIGGERS[2], map: { asunto: '{{email.subject}}' } } as WorkflowTriggerDef);
    await open('correo');
    config.setMap('asunto', '');
    expect(current('correo')).toEqual(TRIGGERS[2]);
  });

  it('el inicio manual elige y quita la colección del flujo, sin crear un disparador por fecha', async () => {
    store.patchDefinition({ triggers: [current('mano')] });
    const config = await open('mano');
    const selector = () => (fixture.nativeElement as HTMLElement).querySelector('[data-testid="trigger-collection"]');
    expect(selector()).not.toBeNull();
    expect(config.collectionOptions().map((o) => o.label)).toEqual(['Ninguno', 'Contratos']);
    config.setCollection('contratos');
    await fixture.whenStable();
    expect(store.draft()!.subject).toEqual({ type: 'custom_record', collection: 'contratos' });
    expect(store.draft()!.triggers).toEqual([{ id: 'mano', kind: 'manual' }]);
    expect(text()).not.toContain('Días antes');
    config.setCollection('');
    expect(store.draft()!.subject).toBeUndefined();

    store.patchDefinition({ subject: { type: 'order' } });
    await fixture.whenStable();
    expect(selector()).toBeNull();
    expect(text()).toContain('no se inicia desde un registro personalizado');
  });

  it('elegir la colección deja lista su primera fecha sin perder el nodo', async () => {
    const config = await open('fecha');
    config.setCollection('contratos');
    expect(store.draft()!.subject).toEqual({ type: 'custom_record', collection: 'contratos' });
    expect(current('fecha')).toEqual({ ...TRIGGERS[3], field: 'vence' } as WorkflowTriggerDef);
  });
});

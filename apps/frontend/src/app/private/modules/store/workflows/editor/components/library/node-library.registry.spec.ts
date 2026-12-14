import {
  Component,
  EnvironmentInjector,
  createComponent,
  createEnvironmentInjector,
  inject,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { WorkflowStageDef } from '../../../../../../../shared/workflows/contract/workflow-contract';
import {
  WorkflowNodeLibraryExtension,
  extensionPanelsFor,
  flattenNodeLibraryExtensions,
  provideWorkflowNodeLibraryExtension,
  WORKFLOW_NODE_LIBRARY_EXTENSIONS,
} from './node-library.registry';
import {
  EMPTY_LIBRARY_PREFS,
  buildLibrarySections,
  buildNodeLibrary,
  libraryItemState,
} from './node-library.utils';
import { NODE_LIBRARY_STORAGE, WorkflowNodeLibraryService } from './workflow-node-library.service';

class FakePanel {}

const fake: WorkflowNodeLibraryExtension = {
  categories: [{ key: 'fake_agent', label: 'Agente de prueba', icon: 'bot', order: 5 }],
  nodes: [
    {
      id: 'fake.reply',
      category: 'fake_agent',
      label: 'Responder con agente',
      description: 'Contesta la conversación de forma automática',
      icon: 'bot',
      permission: 'store:fake:use',
      insert: () => 'fake_stage',
      panel: FakePanel,
      matches: (stage: WorkflowStageDef) => stage.key === 'fake_stage',
    },
  ],
};

describe('node library extension registry (QUI-1225, D4)', () => {
  const library = buildNodeLibrary(flattenNodeLibraryExtensions([fake]));

  it('shows a registered category and node like the built-in ones', () => {
    expect(library.categories.find((c) => c.key === 'fake_agent')?.label).toBe('Agente de prueba');
    const item = library.items.find((i) => i.id === 'ext:fake.reply');
    expect(item?.source).toBe('extension');
    expect(item?.ref).toBe('fake.reply');
    const sections = buildLibrarySections(library, '', EMPTY_LIBRARY_PREFS);
    expect(sections.find((s) => s.key === 'fake_agent')?.items.map((i) => i.label)).toEqual(['Responder con agente']);
  });

  it('is searchable by name, description and category label, ignoring accents', () => {
    for (const query of ['responder', 'conversacion', 'agente de prueba']) {
      const ids = buildLibrarySections(library, query, EMPTY_LIBRARY_PREFS).flatMap((s) => s.items.map((i) => i.id));
      expect(ids).toContain('ext:fake.reply');
    }
  });

  it('its permission produces the same disabled reason', () => {
    const item = library.items.find((i) => i.id === 'ext:fake.reply')!;
    const state = libraryItemState(item, { hasPermission: () => false, aiNodesEnabled: true, planLocked: () => false });
    expect(state.disabled).toBeTrue();
    expect(state.reason).toBe('Te falta el permiso «Usar (fake)».');
  });

  it('a node in an unknown category still appears, under a category named after its key', () => {
    const lib = buildNodeLibrary(
      flattenNodeLibraryExtensions([{ nodes: [{ ...fake.nodes![0], id: 'x', category: 'solo_clave' }] }]),
    );
    expect(lib.categories.some((c) => c.key === 'solo_clave')).toBeTrue();
  });

  it('keeps the first of a repeated category key or node id', () => {
    const flat = flattenNodeLibraryExtensions([fake, fake, { categories: [{ key: 'fake_agent', label: 'Otro', icon: 'bot' }] }]);
    expect(flat.nodes.length).toBe(1);
    expect(flat.categories.length).toBe(1);
    expect(flat.categories[0].label).toBe('Agente de prueba');
  });

  it('exposes the panel of a node for the stages it matches, with the stage key as input', () => {
    const match = { key: 'fake_stage', name: 'x', type: 'automatic' } as WorkflowStageDef;
    const other = { key: 'otra', name: 'y', type: 'automatic' } as WorkflowStageDef;
    expect(extensionPanelsFor([fake], match)).toEqual([
      { id: 'fake.reply', component: FakePanel, inputs: { stageKey: 'fake_stage' } },
    ]);
    expect(extensionPanelsFor([fake], other)).toEqual([]);
    expect(extensionPanelsFor(null, match)).toEqual([]);
  });

  it('provideWorkflowNodeLibraryExtension builds a multi provider of the token', () => {
    expect(provideWorkflowNodeLibraryExtension(fake)).toEqual({
      provide: WORKFLOW_NODE_LIBRARY_EXTENSIONS,
      multi: true,
      useValue: fake,
    });
  });
});

/** Stands for the editor page: it provides the library service at component level. */
@Component({ standalone: true, template: '', providers: [WorkflowNodeLibraryService] })
class EditorHostComponent {
  readonly library = inject(WorkflowNodeLibraryService);
}

describe('node library extension registered in a lazy route (QUI-1225, H8)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: NODE_LIBRARY_STORAGE, useValue: null },
        { provide: AuthFacade, useValue: { user: () => null, userId: () => null } },
      ],
    });
  });

  it('the editor-level service sees an extension provided only in a child (route) injector', () => {
    const route = createEnvironmentInjector(
      [provideWorkflowNodeLibraryExtension(fake)],
      TestBed.inject(EnvironmentInjector),
    );
    const host = createComponent(EditorHostComponent, { environmentInjector: route });
    expect(host.instance.library.find('ext:fake.reply')?.label).toBe('Responder con agente');
    host.destroy();
    route.destroy();
  });

  it('is not a root singleton (a root instance would miss route-level extensions)', () => {
    expect(TestBed.inject(WorkflowNodeLibraryService, null)).toBeNull();
  });
});

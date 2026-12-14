import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { PlanPaywallService } from '../../../../../../../core/services/plan-paywall.service';
import { WorkflowAiPlanService } from '../../../services/workflow-ai-plan.service';
import { WORKFLOW_NODE_LIBRARY_EXTENSIONS } from './node-library.registry';
import { LibraryItem, LibraryStorage } from './node-library.utils';
import { WorkflowNodeLibraryComponent } from './workflow-node-library.component';
import { NODE_LIBRARY_STORAGE, WorkflowNodeLibraryService } from './workflow-node-library.service';
import { PANEL_PREFS_KEY } from '../../editor-panels';
import { WorkflowEditorStore } from '../../workflow-editor.store';
import {
  WORKFLOW_LIMITS,
  WorkflowTriggerDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';

describe('WorkflowNodeLibraryComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<WorkflowNodeLibraryComponent>;
  let picked: LibraryItem[];
  let data: Record<string, string>;
  let allowAi: jasmine.Spy;
  /** `triggers`: the flow being edited (QUI-1252); without it the library renders alone. */
  async function render(aiEnabled = true, libraryCollapsed?: boolean, triggers?: WorkflowTriggerDef[]) {
    data = {};
    localStorage.removeItem(PANEL_PREFS_KEY);
    if (libraryCollapsed !== undefined) localStorage.setItem(PANEL_PREFS_KEY, JSON.stringify({ library: libraryCollapsed }));
    allowAi = jasmine.createSpy('allowAiNode').and.returnValue(false);
    const storage: LibraryStorage = { getItem: (k) => data[k] ?? null, setItem: (k, v) => (data[k] = v) };
    await TestBed.configureTestingModule({
      imports: [WorkflowNodeLibraryComponent],
      providers: [
        provideZonelessChangeDetection(),
        WorkflowNodeLibraryService,
        ...(triggers ? [{ provide: WorkflowEditorStore, useValue: { draft: signal({ triggers }) } }] : []),
        { provide: NODE_LIBRARY_STORAGE, useValue: storage },
        {
          provide: AuthFacade,
          useValue: {
            user: () => ({ store: { id: 3 } }),
            userId: () => 8,
            isOwner: () => false,
            hasPermission: (p: string) => p === 'store:expenses:create',
          },
        },
        { provide: WorkflowAiPlanService, useValue: { aiNodesEnabled: () => aiEnabled, allowAiNode: allowAi } },
        { provide: PlanPaywallService, useValue: { featureLock: () => null, requireFeature: () => true } },
        {
          provide: WORKFLOW_NODE_LIBRARY_EXTENSIONS,
          multi: true,
          useValue: {
            categories: [{ key: 'fake_agent', label: 'Agente de prueba', icon: 'bot' }],
            nodes: [
              {
                id: 'fake.reply',
                category: 'fake_agent',
                label: 'Responder con agente',
                description: 'Contesta la conversación',
                icon: 'bot',
                insert: () => 'k',
              },
            ],
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(WorkflowNodeLibraryComponent);
    picked = [];
    fixture.componentInstance.picked.subscribe((i) => picked.push(i));
    await fixture.whenStable();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const q = (testid: string) => el().querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  async function search(text: string) {
    fixture.componentInstance.setQuery(text);
    await fixture.whenStable();
  }

  it('starts with categories collapsed (steps open) and expands one on click, showing its count', async () => {
    await render();
    expect(q('library-pick-form')).not.toBeNull();
    expect(q('library-pick-cap:vendix.expense.create')).toBeNull();
    q('library-category-accounting')!.click();
    await fixture.whenStable();
    expect(q('library-pick-cap:vendix.expense.create')).not.toBeNull();
    expect(q('library-category-accounting')!.textContent).toMatch(/Contabilidad\s*\d+/);
  });

  it('searching expands every match, including a registered node', async () => {
    await render();
    await search('responder');
    expect(q('library-pick-ext:fake.reply')).not.toBeNull();
    expect(q('library-pick-form')).toBeNull();
    await search('zzzz');
    expect(q('library-empty')).not.toBeNull();
  });

  it('shows the permission of a node and, without it, a disabled item with the reason', async () => {
    await render();
    await search('vender');
    const row = q('library-item-cap:vendix.order.create')!;
    const permission = row.querySelector<HTMLElement>('[data-testid="library-permission"]')!;
    expect(permission.textContent?.trim()).toBe('Permiso: Crear órdenes de venta');
    expect(permission.title).toBe('store:orders:create');
    expect(row.textContent).not.toContain('Permiso: store:');
    expect(row.querySelector('[data-testid="library-reason"]')?.textContent).toBe('Te falta el permiso «Crear órdenes de venta».');
    const button = q('library-pick-cap:vendix.order.create') as HTMLButtonElement;
    expect(button.disabled).toBeTrue();
    button.click();
    expect(picked).toEqual([]);
  });

  it('click on an allowed node emits it (the canvas inserts it)', async () => {
    await render();
    await search('crear gasto');
    (q('library-pick-cap:vendix.expense.create') as HTMLButtonElement).click();
    expect(picked.map((i) => i.id)).toEqual(['cap:vendix.expense.create']);
  });

  it('the star toggles a favorite persisted under the user and store key, listed under «Favoritos»', async () => {
    await render();
    await search('crear gasto');
    q('library-star-cap:vendix.expense.create')!.click();
    await search('');
    expect(JSON.parse(data['vendix.workflows.library.3.8']).favorites).toEqual(['cap:vendix.expense.create']);
    expect(q('library-section-__favorites')?.textContent).toContain('Crear gasto');
  });

  it('an AI node without the plan stays visible with the reason and a click goes to the paywall, not to the canvas', async () => {
    await render(false);
    await search('llm');
    const row = q('library-item-ai:draft')!;
    expect(row.querySelector('[data-testid="library-reason"]')?.textContent).toContain('Requiere el plan');
    (q('library-pick-ai:draft') as HTMLButtonElement).click();
    expect(allowAi).toHaveBeenCalled();
    expect(picked).toEqual([]);
  });

  it('recordInsert keeps the last inserted first and persists them per user and store', async () => {
    await render();
    const service = TestBed.inject(WorkflowNodeLibraryService);
    service.recordInsert('wait');
    service.recordInsert('form');
    service.recordInsert('wait');
    expect(service.prefs().recents).toEqual(['wait', 'form']);
    expect(JSON.parse(data['vendix.workflows.library.3.8']).recents).toEqual(['wait', 'form']);
  });

  it('each category header shows its icon', async () => {
    await render();
    expect(q('library-category-icon-sales')).not.toBeNull();
    expect(q('library-category-icon-logic')).not.toBeNull();
  });

  it('on desktop the library folds to a rail and unfolds again, remembering the choice', async () => {
    await render(true, false);
    expect(q('node-library-rail')).toBeNull();
    q('node-library-collapse')!.click();
    await fixture.whenStable();
    expect(q('node-library-rail')).not.toBeNull();
    expect(q('node-library')!.classList).toContain('lg:hidden');
    expect((fixture.nativeElement as HTMLElement).classList).not.toContain('lg:w-72');
    expect(JSON.parse(localStorage.getItem(PANEL_PREFS_KEY)!).library).toBeTrue();
    q('node-library-rail')!.click();
    await fixture.whenStable();
    expect(q('node-library-rail')).toBeNull();
    expect((fixture.nativeElement as HTMLElement).classList).toContain('lg:w-72');
    localStorage.removeItem(PANEL_PREFS_KEY);
  });

  it('QUI-1252: «Disparadores» starts open, grouped by area, and a click emits the trigger for the canvas', async () => {
    await render(true, false, [{ kind: 'manual' }]);
    expect(q('library-category-triggers')!.textContent).toMatch(/Disparadores\s*\d+/);
    expect(q('library-group-Generales')).not.toBeNull();
    expect(q('library-group-WhatsApp')).not.toBeNull();
    expect(q('library-group-Ventas')).not.toBeNull();
    q('library-pick-trigger:event:order.created')!.click();
    expect(picked.map((i) => i.id)).toEqual(['trigger:event:order.created']);
  });

  it('QUI-1252: a trigger already in the flow says «En el flujo»; schedules lock at the limit with the reason', async () => {
    const schedules: WorkflowTriggerDef[] = Array.from({ length: WORKFLOW_LIMITS.maxSchedules }, () => ({
      kind: 'schedule',
      cron: '0 8 * * 1',
    }));
    await render(true, false, [{ kind: 'manual' }, { kind: 'event', event: 'whatsapp.message_received' }, ...schedules]);
    const whatsapp = q('library-item-trigger:event:whatsapp.message_received')!;
    expect(whatsapp.querySelector('[data-testid="library-in-flow"]')).not.toBeNull();
    expect(q('library-item-trigger:event:order.created')!.querySelector('[data-testid="library-in-flow"]')).toBeNull();
    const schedule = q('library-pick-trigger:schedule') as HTMLButtonElement;
    expect(schedule.disabled).toBeTrue();
    expect(q('library-item-trigger:schedule')!.querySelector('[data-testid="library-reason"]')?.textContent).toContain(
      `hasta ${WORKFLOW_LIMITS.maxSchedules} horarios`,
    );
  });
});

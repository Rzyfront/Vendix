import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { SelectorComponent } from '../../../../../../../shared/components';
import { provideRouter } from '@angular/router';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { OpportunityFormModalComponent } from '../../../crm/pipeline/opportunity-form-modal.component';
import {
  CrmOpportunity,
  CrmPerson,
  CrmPipeline,
  CrmStage,
  CrmTask,
} from '../../../crm/shared/crm.interface';
import { TaskCompleteModalComponent } from '../../../crm/shared/task-complete-modal.component';
import { TaskFormModalComponent } from '../../../crm/shared/task-form-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileFollowUpComponent } from './profile-follow-up.component';

const stage = (id: number, pipeline_id: number, name: string): CrmStage => ({
  id,
  pipeline_id,
  name,
  kind: 'open',
  probability: null,
  color: '#3b82f6',
});

const PIPELINES: CrmPipeline[] = [
  { id: 1, name: 'Mayoristas', is_default: false, stages: [stage(10, 1, 'Contacto')] },
  { id: 2, name: 'Ventas', is_default: true, stages: [stage(20, 2, 'Prospecto')] },
];

const CARLA: CrmPerson = { id: 5, first_name: 'Carla', last_name: 'Ruiz' };
const ANA: CrmPerson = { id: 7, first_name: 'Ana', last_name: null };

const opportunity = (overrides: Partial<CrmOpportunity>): CrmOpportunity =>
  ({
    id: 1,
    title: 'Plan anual',
    amount: '1000',
    currency: 'COP',
    status: 'open',
    probability: null,
    pipeline_id: 2,
    stage_id: 20,
    stage: stage(20, 2, 'Prospecto'),
    customer: CARLA,
    ...overrides,
  }) as CrmOpportunity;

/** The stubbed `<app-crm-opportunity-form-modal>` receives its bindings as DOM properties. */
interface FormModalElement extends HTMLElement {
  isOpen: boolean;
  presetCustomer: CrmPerson | null;
  lockCustomer: boolean;
  pipelines: CrmPipeline[];
  presetPipelineId: number | null;
}

describe('CustomerProfileFollowUpComponent', () => {
  let fixture: ComponentFixture<CustomerProfileFollowUpComponent>;
  let store: ReturnType<typeof buildStore>;

  function buildStore() {
    return {
      canManageTasks: signal(true),
      tasks: signal<CrmTask[]>([]),
      tasksTotal: signal(0),
      tasksLoading: signal(false),
      completingId: signal<number | null>(null),
      completeTask: jasmine.createSpy('completeTask').and.resolveTo(),
      afterTaskSaved: jasmine.createSpy('afterTaskSaved'),
      formCustomer: signal<CrmPerson>(CARLA),
      canReadPipeline: signal(true),
      canManagePipeline: signal(true),
      opportunities: signal<CrmOpportunity[]>([]),
      boardLoading: signal(false),
      boardSaving: signal(false),
      pipelines: signal<CrmPipeline[]>(PIPELINES),
      defaultPipelineId: signal<number | null>(2),
      pipelineName: (id: number) => PIPELINES.find((p) => p.id === id)?.name ?? 'Pipeline',
      placeableStages: (pipelineId: number) =>
        PIPELINES.find((p) => p.id === pipelineId)?.stages ?? [],
      moveOpportunity: jasmine.createSpy('moveOpportunity').and.resolveTo(),
      afterBoardChange: jasmine.createSpy('afterBoardChange'),
    };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => host().textContent ?? '';
  const formModal = () =>
    host().querySelector('app-crm-opportunity-form-modal') as FormModalElement | null;
  const newOpportunityButton = () =>
    Array.from(host().querySelectorAll('app-button')).find((button) =>
      button.textContent?.includes('Nueva oportunidad'),
    );

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [CustomerProfileFollowUpComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CustomerProfileStore, useValue: store },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) },
        },
        { provide: AuthFacade, useValue: { userId: () => 7 } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => timezone } },
      ],
    })
      .overrideComponent(CustomerProfileFollowUpComponent, {
        remove: {
          imports: [OpportunityFormModalComponent, TaskFormModalComponent, TaskCompleteModalComponent],
        },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileFollowUpComponent);
    await settle();
  }

  let timezone = 'America/Bogota';

  beforeEach(() => {
    store = buildStore();
    timezone = 'America/Bogota';
  });

  describe('Oportunidades abiertas: nueva oportunidad', () => {
    it('shows one "Nueva oportunidad" button and keeps the form closed', async () => {
      await render();

      expect(newOpportunityButton()).toBeDefined();
      expect(text()).not.toContain('Ubicar en la etapa');
      expect(formModal()?.isOpen).toBeFalse();
    });

    it('opens the pipeline form with the customer fixed and the default pipeline', async () => {
      await render();

      newOpportunityButton()!.querySelector('button')!.click();
      await settle();

      const modal = formModal()!;
      expect(modal.isOpen).toBeTrue();
      expect(modal.presetCustomer).toEqual(CARLA);
      expect(modal.lockCustomer).toBeTrue();
      expect(modal.pipelines).toEqual(PIPELINES);
      expect(modal.presetPipelineId).toBe(2);
    });

    it('refreshes what the board touches after the form saves', async () => {
      await render();

      formModal()!.dispatchEvent(new CustomEvent('saved'));
      await settle();

      expect(store.afterBoardChange).toHaveBeenCalledTimes(1);
    });

    it('without permission to manage the pipeline there is no button nor form', async () => {
      store.canManagePipeline.set(false);
      await render();

      expect(newOpportunityButton()).toBeUndefined();
      expect(formModal()).toBeNull();
    });

    it('lists only open opportunities with pipeline and stage', async () => {
      store.opportunities.set([
        opportunity({ id: 1, title: 'Plan anual' }),
        opportunity({ id: 2, title: 'Ya ganada', status: 'won' }),
      ]);
      await render();

      expect(text()).toContain('Plan anual');
      expect(text()).toContain('Ventas');
      expect(text()).not.toContain('Ya ganada');
    });
  });

  describe('r2 H5 · etapa de una oportunidad', () => {
    const stageSelector = () =>
      fixture.debugElement
        .queryAll(By.directive(SelectorComponent))
        .find((selector) => selector.attributes['data-testid'] === 'opportunity-stage-1')!;

    beforeEach(() => {
      store.placeableStages = () => [stage(20, 2, 'Prospecto'), stage(21, 2, 'Propuesta')];
      store.opportunities.set([opportunity({ id: 1 })]);
    });

    it('uses the Vendix selector with the placeable stages', async () => {
      await render();
      expect(stageSelector().componentInstance.options()).toEqual([
        { value: 20, label: 'Prospecto' },
        { value: 21, label: 'Propuesta' },
      ]);
      expect(stageSelector().componentInstance.value()).toBe(20);
    });

    it('a rejected move goes back to the stored stage', async () => {
      let reject!: () => void;
      store.moveOpportunity.and.returnValue(new Promise<void>((resolve) => (reject = resolve)));
      await render();
      stageSelector().triggerEventHandler('valueChange', 21);
      await settle();
      expect(store.moveOpportunity).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 1 }), 21);
      expect(stageSelector().componentInstance.value()).toBe(21);

      // The store showed the error and reloaded the board with the same stage.
      reject();
      await settle();
      expect(stageSelector().componentInstance.value()).toBe(20);
    });
  });

  describe('Tareas pendientes', () => {
    const task = (overrides: Partial<CrmTask> = {}): CrmTask =>
      ({
        id: 63,
        title: 'Enviar cotización',
        description: null,
        status: 'pending',
        due_at: null,
        is_overdue: false,
        completed_at: null,
        customer: CARLA,
        assigned_user: ANA,
        created_by: ANA,
        opportunity: null,
        previous_task: null,
        conversation_id: null,
        created_at: '2026-10-31T09:00:01Z',
        ...overrides,
      }) as CrmTask;

    it('a pending follow-up says which task it came from', async () => {
      store.tasks.set([task({ previous_task: { id: 62, title: 'Primera llamada', status: 'done' } })]);
      await render();

      expect(text()).toContain('Viene de «Primera llamada»');
    });

    it('r5 H6 · the due date is shown in the store time zone, not the browser one', async () => {
      timezone = 'Asia/Tokyo';
      const due = '2026-11-02T20:30:00Z';
      store.tasks.set([task({ due_at: due })]);
      await render();

      const expected = new Intl.DateTimeFormat('es-CO', {
        timeZone: 'Asia/Tokyo',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(due));
      expect(text()).toContain(expected);
    });

    it('completing a task hands it to the store with the outcome modal', async () => {
      store.tasks.set([task()]);
      await render();

      (host().querySelector('[aria-label="Completar Enviar cotización"]') as HTMLButtonElement).click();
      await settle();

      expect(store.completeTask).toHaveBeenCalledTimes(1);
      expect(store.completeTask.calls.mostRecent().args[0].id).toBe(63);
    });

    it('shows the empty state and the link to Tareas when there are more', async () => {
      await render();
      expect(text()).toContain('Sin tareas pendientes.');

      store.tasks.set([task()]);
      store.tasksTotal.set(8);
      await settle();
      expect(text()).toContain('Ver los 8 en Tareas');
    });

    it('without permission to manage tasks the block is not shown', async () => {
      store.canManageTasks.set(false);
      await render();

      expect(text()).not.toContain('Tareas pendientes');
    });
  });
});

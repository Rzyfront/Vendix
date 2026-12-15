import {
  CUSTOM_ELEMENTS_SCHEMA,
  Signal,
  WritableSignal,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { CrmService } from './crm.service';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegment } from './crm-segments.interface';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CrmOpenOpportunity, CrmPerson, CrmStage, CrmTask } from './crm.interface';
import { TaskCompleteModalComponent } from './task-complete-modal.component';
import { dueInDays, fromLocalInput, taskCompletedMessage } from './crm.utils';

const stage = (id: number, name: string, kind: CrmStage['kind'] = 'open'): CrmStage => ({
  id,
  pipeline_id: 1,
  name,
  kind,
  probability: null,
  color: '#3b82f6',
});

const STAGES = [
  stage(10, 'Prospecto'),
  stage(11, 'Propuesta'),
  stage(12, 'Negociación'),
  stage(13, 'Ganada', 'won'),
  stage(14, 'Perdida', 'lost'),
];

const opportunity = (id: number, title: string, current = STAGES[1]): CrmOpenOpportunity => ({
  id,
  title,
  pipeline: { id: 1, name: 'Ventas' },
  stage: current,
  stages: STAGES,
});

const person = (id: number, first_name: string): CrmPerson => ({ id, first_name, last_name: null });

const task = (overrides: Partial<CrmTask> = {}): CrmTask => ({
  id: 99,
  title: 'Llamar',
  description: null,
  status: 'pending',
  due_at: null,
  is_overdue: false,
  completed_at: null,
  customer: person(1, 'Carla'),
  assigned_user: person(7, 'Ana'),
  created_by: person(7, 'Ana'),
  opportunity: null,
  support_users: [],
  move_to_stage: null,
  conversation_id: null,
  created_at: '2026-11-19T10:00:00Z',
  ...overrides,
});

/** What the specs drive and read; the shared components are not under test. */
interface DialogInternals {
  isOpen: Signal<boolean>;
  opportunityId: Signal<number | null>;
  stageId: WritableSignal<number | null>;
  stageOptions: Signal<{ value: string | number; label: string }[]>;
  canMove: Signal<boolean>;
  segmentId: WritableSignal<number | null>;
  segmentOptions: Signal<{ value: string | number; label: string }[]>;
  subtitle: Signal<string>;
  opportunities: Signal<CrmOpenOpportunity[]>;
  outcomeNote: WritableSignal<string>;
  nextTitleError: Signal<string>;
  createNext: Signal<boolean>;
  nextTitle: WritableSignal<string>;
  nextDueAt: WritableSignal<string>;
  nextAssignee: WritableSignal<number | null>;
  nextAssigneeLabel: Signal<string | null>;
  extrasValid: Signal<boolean>;
  submitting: Signal<'move' | 'close' | null>;
  submitError: Signal<string | null>;
  closeLabel: Signal<string>;
  setCreateNext(on: boolean): void;
  selectOpportunity(id: number | null): void;
  dismiss(): void;
  submit(move: boolean): Promise<void>;
}

describe('TaskCompleteModalComponent — ask whether to move the opportunity', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<TaskCompleteModalComponent>;
  let open: CrmOpenOpportunity[];
  let catalog: CrmSegment[];
  let memberOf: number[];
  let canUpdateCustomers: boolean;
  let canSeeAllTasks: boolean;
  let toast: jasmine.SpyObj<ToastService>;

  const dialog = () => fixture.componentInstance as unknown as DialogInternals;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    open = [];
    catalog = [];
    memberOf = [];
    canUpdateCustomers = true;
    canSeeAllTasks = true;
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'openOpportunities',
      'completeTask',
      'customerSegments',
      'addToSegment',
    ]);
    crm.openOpportunities.and.callFake(() => of(open));
    crm.customerSegments.and.callFake((customerId: number) =>
      of({
        customer_id: customerId,
        tags: [],
        segments: memberOf.map((id) => ({ id, name: `S${id}`, is_dynamic: false, via: 'manual' as const })),
      }),
    );
    crm.addToSegment.and.callFake((customerId: number) =>
      of({ customer_id: customerId, tags: [], segments: [] }),
    );
    crm.completeTask.and.callFake((id: number) => of(task({ id, status: 'done' })));
    await TestBed.configureTestingModule({
      imports: [TaskCompleteModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        { provide: CrmSegmentsService, useValue: { segments: () => of(catalog) } },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (permission: string) =>
              permission === 'store:customers:update' ? canUpdateCustomers : canSeeAllTasks,
            userId: () => 8,
            userName: () => 'Sam',
          },
        },
      ],
    })
      .overrideComponent(TaskCompleteModalComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(TaskCompleteModalComponent);
    fixture.detectChanges();
  });

  it('a task that already moves its opportunity is not asked about moving; «Completar» just completes', async () => {
    const result = fixture.componentInstance.complete(
      task({
        opportunity: { id: 50, title: 'Cotización X' },
        move_to_stage: { id: 12, name: 'Negociación', kind: 'open', color: null },
      }),
    );
    await settle();
    expect(crm.openOpportunities).not.toHaveBeenCalled();
    // QUI-1221: the dialog always asks, for the note and the follow-up.
    expect(dialog().isOpen()).toBeTrue();
    expect(dialog().opportunities()).toEqual([]);
    expect(dialog().closeLabel()).toBe('Completar');
    expect(text()).not.toContain('Mover y cerrar');
    await dialog().submit(false);
    expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
    expect((await result)?.status).toBe('done');
    expect(dialog().isOpen()).toBeFalse();
  });

  it('a task without customer asks only for the note and the follow-up', async () => {
    const result = fixture.componentInstance.complete(task({ customer: null }));
    await settle();
    expect(crm.openOpportunities).not.toHaveBeenCalled();
    expect(dialog().isOpen()).toBeTrue();
    expect(dialog().subtitle()).toBe(
      'Anota qué pasó y, si quieres, crea la siguiente tarea. Todo es opcional.',
    );
    await dialog().submit(false);
    expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
    await result;
  });

  it('without open opportunities (or without access to them) moving is not offered', async () => {
    void fixture.componentInstance.complete(task());
    await settle();
    expect(crm.openOpportunities).toHaveBeenCalledWith(1);
    expect(dialog().opportunities()).toEqual([]);

    crm.openOpportunities.and.returnValue(throwError(() => new Error('403')));
    void fixture.componentInstance.complete(task());
    await settle();
    expect(dialog().isOpen()).toBeTrue();
    expect(dialog().opportunities()).toEqual([]);
    expect(crm.completeTask).not.toHaveBeenCalled();
  });

  it('an opportunity with nowhere to go is not offered', async () => {
    // Only its current stage and the lost one are left.
    open = [{ ...opportunity(50, 'Cotización X'), stages: [STAGES[1], STAGES[4]] }];
    void fixture.componentInstance.complete(task());
    await settle();
    expect(dialog().opportunities()).toEqual([]);
  });

  it('asks with board and current stage, offering the other active stages', async () => {
    open = [opportunity(50, 'Cotización X')];
    void fixture.componentInstance.complete(task());
    await settle();

    expect(crm.completeTask).not.toHaveBeenCalled();
    expect(dialog().isOpen()).toBeTrue();
    expect(dialog().opportunityId()).toBe(50);
    expect(text()).toContain('Ventas · etapa actual:');
    expect(text()).toContain('Propuesta');
    expect(dialog().stageOptions().map((option) => option.label)).toEqual([
      'Prospecto',
      'Negociación',
      'Ganada',
    ]);
    // «Mover y cerrar» needs a stage.
    expect(dialog().canMove()).toBeFalse();
  });

  it('«Mover y cerrar» completes and moves the chosen opportunity', async () => {
    open = [opportunity(50, 'Cotización X')];
    const result = fixture.componentInstance.complete(task());
    await settle();

    dialog().stageId.set(12);
    expect(dialog().canMove()).toBeTrue();
    await dialog().submit(true);

    expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
      opportunity_id: 50,
      move_to_stage_id: 12,
    });
    expect((await result)?.status).toBe('done');
    expect(dialog().isOpen()).toBeFalse();
  });

  it('«Mover y cerrar» does nothing without a stage', async () => {
    open = [opportunity(50, 'Cotización X')];
    void fixture.componentInstance.complete(task());
    await settle();

    await dialog().submit(true);
    expect(crm.completeTask).not.toHaveBeenCalled();
    expect(dialog().isOpen()).toBeTrue();
  });

  it('«Solo cerrar» only completes the task', async () => {
    open = [opportunity(50, 'Cotización X')];
    const result = fixture.componentInstance.complete(task());
    await settle();

    dialog().stageId.set(12);
    await dialog().submit(false);
    expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
    expect((await result)?.status).toBe('done');
  });

  it('closing the dialog does nothing and answers null', async () => {
    open = [opportunity(50, 'Cotización X')];
    const result = fixture.componentInstance.complete(task());
    await settle();

    dialog().dismiss();
    expect(await result).toBeNull();
    expect(crm.completeTask).not.toHaveBeenCalled();
    expect(dialog().isOpen()).toBeFalse();
  });

  it('with several open opportunities the most recent comes chosen and another can be picked', async () => {
    open = [
      opportunity(60, 'Renovación', STAGES[0]),
      opportunity(50, 'Cotización X'),
    ];
    void fixture.componentInstance.complete(task());
    await settle();

    expect(dialog().opportunityId()).toBe(60);
    expect(dialog().stageOptions().map((option) => option.value)).toEqual([11, 12, 13]);
    dialog().stageId.set(12);

    dialog().selectOpportunity(50);
    // The stage belongs to the other board row: choose again.
    expect(dialog().stageId()).toBeNull();
    dialog().stageId.set(13);
    await dialog().submit(true);
    expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
      opportunity_id: 50,
      move_to_stage_id: 13,
    });
  });

  it('an API error keeps the dialog open with what was typed and shows the message', async () => {
    open = [opportunity(50, 'Cotización X')];
    crm.completeTask.and.returnValue(
      throwError(() => ({ error: { message: 'La tarea ya estaba completada' } })),
    );
    let settled = false;
    const result = fixture.componentInstance.complete(task()).then((value) => {
      settled = true;
      return value;
    });
    await settle();

    dialog().outcomeNote.set('Pidió la cotización');
    dialog().setCreateNext(true);
    dialog().nextTitle.set('Enviar cotización');
    dialog().stageId.set(12);
    await dialog().submit(true);
    await settle();

    expect(dialog().isOpen()).toBeTrue();
    expect(dialog().submitting()).toBeNull();
    expect(dialog().outcomeNote()).toBe('Pidió la cotización');
    expect(dialog().createNext()).toBeTrue();
    expect(dialog().nextTitle()).toBe('Enviar cotización');
    expect(dialog().stageId()).toBe(12);
    expect(dialog().submitError()).toBeTruthy();
    expect(text()).toContain(dialog().submitError()!);
    expect(settled).toBeFalse();

    // Retrying after fixing it completes and closes; the error goes away.
    crm.completeTask.and.callFake((id: number) => of(task({ id, status: 'done' })));
    await dialog().submit(true);
    expect((await result)?.status).toBe('done');
    expect(dialog().isOpen()).toBeFalse();
    expect(dialog().submitError()).toBeNull();
  });

  describe('segment the customer when completing (QUI-1135)', () => {
    const segment = (id: number, name: string): CrmSegment => ({
      id,
      name,
      description: null,
      filter: { op: 'and', rules: [] } as unknown as CrmSegment['filter'],
      filter_version: 1,
      is_dynamic: false,
      last_count: null,
      last_counted_at: null,
      created_by_user_id: null,
      created_at: '2026-11-01T00:00:00Z',
    } as CrmSegment);

    it('without opportunities it still asks, offering the segments the customer is not in', async () => {
      catalog = [segment(1, 'VIP'), segment(2, 'Mayoristas')];
      memberOf = [2];
      void fixture.componentInstance.complete(task());
      await settle();
      expect(dialog().isOpen()).toBeTrue();
      expect(dialog().segmentOptions().map((option) => option.label)).toEqual(['Sin segmento', 'VIP']);
      expect(dialog().subtitle()).toBe(
        'Anota qué pasó, crea la siguiente tarea o agrega el cliente a un segmento. Todo es opcional.',
      );
      expect(text()).not.toContain('Mover y cerrar');
      expect(crm.completeTask).not.toHaveBeenCalled();
    });

    it('«Cerrar y segmentar» completes the task and adds the customer, recorded as from the task', async () => {
      catalog = [segment(1, 'VIP')];
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().segmentId.set(1);
      await settle();
      expect(text()).toContain('Cerrar y segmentar');
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
      expect(crm.addToSegment).toHaveBeenCalledOnceWith(1, 1, { source: 'task', task_id: 99 });
      expect((await result)?.status).toBe('done');
    });

    it('moving and segmenting go together in «Mover y cerrar»', async () => {
      catalog = [segment(1, 'VIP')];
      open = [opportunity(50, 'Cotización X')];
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().stageId.set(12);
      dialog().segmentId.set(1);
      await dialog().submit(true);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99, { opportunity_id: 50, move_to_stage_id: 12 });
      expect(crm.addToSegment).toHaveBeenCalledOnceWith(1, 1, { source: 'task', task_id: 99 });
      await result;
    });

    it('a segment suggested by the stage of an opportunity comes first, named as suggested', async () => {
      catalog = [segment(1, 'VIP'), segment(3, 'Negociando')];
      open = [opportunity(50, 'Cotización X', { ...STAGES[1], on_enter_add_segment_id: 3 })];
      void fixture.componentInstance.complete(task());
      await settle();
      expect(dialog().segmentOptions().map((option) => option.label)).toEqual([
        'Sin segmento',
        'Negociando · sugerido por la etapa Propuesta',
        'VIP',
      ]);
    });

    it('«Solo cerrar» without a segment changes no segment', async () => {
      catalog = [segment(1, 'VIP')];
      const result = fixture.componentInstance.complete(task());
      await settle();
      await dialog().submit(false);
      expect(crm.addToSegment).not.toHaveBeenCalled();
      await result;
    });

    it('without permission to update customers no segment is offered', async () => {
      catalog = [segment(1, 'VIP')];
      canUpdateCustomers = false;
      const result = fixture.componentInstance.complete(task());
      await settle();
      expect(crm.customerSegments).not.toHaveBeenCalled();
      expect(dialog().segmentOptions().length).toBe(1);
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
      await result;
    });

    it('a failed segment change never undoes the completed task', async () => {
      catalog = [segment(1, 'VIP')];
      crm.addToSegment.and.returnValue(throwError(() => new Error('500')));
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().segmentId.set(1);
      await dialog().submit(false);
      expect((await result)?.status).toBe('done');
      expect(toast.error).toHaveBeenCalled();
    });
  });

  describe('outcome note and follow-up task (QUI-1221)', () => {
    it('«¿Qué pasó?» is sent trimmed with the completion', async () => {
      const result = fixture.componentInstance.complete(task());
      await settle();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('app-toggle[label="Crear siguiente tarea"]')).not.toBeNull();
      expect(host.querySelector('app-textarea[label="¿Qué pasó? (opcional)"]')).not.toBeNull();
      dialog().outcomeNote.set('  Pidió la cotización por correo  ');
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
        outcome_note: 'Pidió la cotización por correo',
      });
      await result;
    });

    it('a note over the limit cannot be sent', async () => {
      void fixture.componentInstance.complete(task());
      await settle();
      dialog().outcomeNote.set('x'.repeat(5001));
      expect(dialog().extrasValid()).toBeFalse();
      await dialog().submit(false);
      expect(crm.completeTask).not.toHaveBeenCalled();
    });

    it('the follow-up comes preset with the same assignee, tomorrow, and keeps customer and opportunity', async () => {
      const result = fixture.componentInstance.complete(
        task({ opportunity: { id: 50, title: 'Plan anual' } }),
      );
      await settle();
      expect(dialog().createNext()).toBeFalse();
      dialog().setCreateNext(true);
      await settle();
      expect(text()).toContain('Cliente: Carla · Oportunidad: Plan anual');
      expect(dialog().nextTitle()).toBe('Seguimiento: Llamar');
      expect(dialog().nextDueAt()).toBe(dueInDays(1));
      expect(dialog().nextAssignee()).toBe(7);
      expect(dialog().nextAssigneeLabel()).toBe('Ana');

      dialog().nextTitle.set(' Enviar cotización ');
      dialog().outcomeNote.set('Le interesa');
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
        outcome_note: 'Le interesa',
        next_task: {
          title: 'Enviar cotización',
          due_at: fromLocalInput(dueInDays(1))!,
          assigned_user_id: 7,
        },
      });
      await result;
    });

    it('the due shortcuts set tomorrow, in 3 days and in 1 week', async () => {
      void fixture.componentInstance.complete(task());
      await settle();
      dialog().setCreateNext(true);
      await settle();
      const buttons = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[aria-label="Atajos de vencimiento"] app-button'),
      ).map((button) => button.textContent?.trim());
      expect(buttons).toEqual(['Mañana', 'En 3 días', 'En 1 semana']);
      expect(dueInDays(3, new Date(2026, 11, 13, 18, 30))).toBe('2026-12-16T09:00');
      expect(dueInDays(7, new Date(2026, 11, 28, 8, 0))).toBe('2027-01-04T09:00');
    });

    it('without a title the follow-up cannot be sent; turning it off sends none', async () => {
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().setCreateNext(true);
      dialog().nextTitle.set('   ');
      expect(dialog().extrasValid()).toBeFalse();
      await dialog().submit(false);
      expect(crm.completeTask).not.toHaveBeenCalled();

      dialog().setCreateNext(false);
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99);
      await result;
    });

    it('a reopened task comes with its previous note, to keep or change', async () => {
      const result = fixture.componentInstance.complete(task({ outcome_note: 'No contestó' }));
      await settle();
      expect(dialog().outcomeNote()).toBe('No contestó');
      dialog().dismiss();
      await result;

      const fresh = fixture.componentInstance.complete(task());
      await settle();
      expect(dialog().outcomeNote()).toBe('');
      dialog().dismiss();
      await fresh;
    });

    it('a follow-up without title says why it cannot be sent', async () => {
      const result = fixture.componentInstance.complete(task());
      await settle();
      expect(dialog().nextTitleError()).toBe('');
      dialog().setCreateNext(true);
      dialog().nextTitle.set('  ');
      expect(dialog().nextTitleError()).toBe('Escribe qué hay que hacer en la siguiente tarea.');
      dialog().nextTitle.set('Llamar');
      expect(dialog().nextTitleError()).toBe('');
      dialog().dismiss();
      await result;
    });

    it('the assignee picker is labelled «Responsable» for screen readers', async () => {
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().setCreateNext(true);
      fixture.detectChanges();
      const group = (fixture.nativeElement as HTMLElement).querySelector(
        '[role="group"][aria-labelledby="next-task-assignee-label"]',
      );
      expect(group?.querySelector('app-store-user-select')).toBeTruthy();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('#next-task-assignee-label')?.textContent?.trim(),
      ).toBe('Responsable');
      dialog().dismiss();
      await result;
    });

    it('a seller keeps the follow-up: no assignee is sent (the API makes it theirs)', async () => {
      canSeeAllTasks = false;
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().setCreateNext(true);
      await settle();
      // The task is Ana's: a seller who only helps cannot hand it to her.
      expect(dialog().nextAssignee()).toBe(8);
      expect(text()).toContain('Responsable: Sam');
      dialog().nextDueAt.set('');
      await dialog().submit(false);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
        next_task: { title: 'Seguimiento: Llamar' },
      });
      await result;
    });

    it('moving, the note and the follow-up go in the same request', async () => {
      open = [opportunity(50, 'Cotización X')];
      const result = fixture.componentInstance.complete(task());
      await settle();
      dialog().stageId.set(12);
      dialog().outcomeNote.set('Aceptó');
      dialog().setCreateNext(true);
      dialog().nextAssignee.set(9);
      await dialog().submit(true);
      expect(crm.completeTask).toHaveBeenCalledOnceWith(99, {
        opportunity_id: 50,
        move_to_stage_id: 12,
        outcome_note: 'Aceptó',
        next_task: {
          title: 'Seguimiento: Llamar',
          due_at: fromLocalInput(dueInDays(1))!,
          assigned_user_id: 9,
        },
      });
      await result;
    });

    it('the toast says the follow-up was created', () => {
      const done = task({ status: 'done', next_task: task({ id: 100 }) });
      expect(taskCompletedMessage(done)).toBe('Tarea completada · siguiente tarea creada');
      expect(taskCompletedMessage(task({ status: 'done' }), 'Seguimiento completado')).toBe(
        'Seguimiento completado',
      );
    });
  });
});

import {
  CUSTOM_ELEMENTS_SCHEMA,
  Signal,
  WritableSignal,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import type { ScrollableTab } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../../shared/utils/panel-reading.util';
import { CrmService } from '../shared/crm.service';
import { CrmPerson, CrmTasksQuery } from '../shared/crm.interface';
import { TasksComponent } from './tasks.component';

const person = (id: number, first_name: string): CrmPerson => ({ id, first_name, last_name: null });

/** What the specs drive and read; the shared components are not under test. */
interface TasksInternals {
  tab: WritableSignal<string>;
  tabs: Signal<ScrollableTab[]>;
  assignedParam: Signal<string>;
  onPeopleChange(values: Record<string, string | string[] | null>): void;
}

describe('TasksComponent — «Todas» tab and «Personas» filter', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<TasksComponent>;
  let permissions: string[];

  const page = () => fixture.componentInstance as unknown as TasksInternals;
  const lastListQuery = (): CrmTasksQuery => crm.tasks.calls.mostRecent().args[0];
  const lastStatsScope = () => crm.taskStats.calls.mostRecent().args[0];

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    // Loads answer through firstValueFrom (a microtask).
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function render(granted: string[]): Promise<void> {
    permissions = granted;
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'tasks',
      'tasksToday',
      'taskStats',
      'taskStaff',
      'task',
    ]);
    crm.tasks.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    crm.tasksToday.and.returnValue(
      of({ overdue: [], today: [], counts: { overdue: 0, today: 0, upcoming_week: 0 } }),
    );
    crm.taskStats.and.returnValue(of({ overdue: 0, today: 0, open: 0, done_last_7_days: 0 }));
    crm.taskStaff.and.returnValue(of([person(5, 'Luis'), person(6, 'Marta')]));
    await TestBed.configureTestingModule({
      imports: [TasksComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({}) } },
        },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (permission: string) => permissions.includes(permission),
            userId: () => 7,
          },
        },
      ],
    })
      .overrideComponent(TasksComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(TasksComponent);
    await settle();
  }

  it('hides «Todas» and always asks for "me" without the read-all permission', async () => {
    await render(['store:crm_tasks:manage']);
    expect(page().tabs().map((tab) => tab.id)).not.toContain('all');
    expect(crm.taskStaff).not.toHaveBeenCalled();

    page().tab.set('open');
    page().onPeopleChange({ assignees: ['5', '6'] });
    await settle();
    expect(lastListQuery().assigned).toBe('me');
    expect(lastStatsScope()).toBe('me');
  });

  it('QUI-1395 · asks for the page size the person chose, 30 when none', async () => {
    await render(['store:crm_tasks:manage']);
    page().tab.set('open');
    await settle();
    expect(lastListQuery().limit).toBe(30);

    TestBed.resetTestingModule();
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, page_size: 50 });
    try {
      await render(['store:crm_tasks:manage']);
      page().tab.set('open');
      await settle();
      expect(lastListQuery().limit).toBe(50);
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  it('shows «Todas» first with store:crm_tasks:read_all and loads the people options', async () => {
    await render(['store:crm_tasks:manage', 'store:crm_tasks:read_all']);
    expect(page().tabs()[0]).toEqual(jasmine.objectContaining({ id: 'all', label: 'Todas' }));
    expect(crm.taskStaff).toHaveBeenCalledWith();
  });

  it('builds "assigned" from 0, 1 and 2 chosen people, the same for list and counters', async () => {
    await render(['store:crm_tasks:manage', 'store:crm_tasks:read_all']);

    page().tab.set('all');
    await settle();
    expect(lastListQuery().assigned).toBe('all');
    expect(lastListQuery().status).toBeUndefined();
    expect(lastListQuery().due).toBeUndefined();
    expect(lastStatsScope()).toBe('all');

    page().onPeopleChange({ assignees: ['5'] });
    await settle();
    expect(lastListQuery().assigned).toBe('5');
    expect(lastStatsScope()).toBe('5');

    page().onPeopleChange({ assignees: ['5', '6'] });
    await settle();
    expect(lastListQuery().assigned).toBe('5,6');
    expect(lastStatsScope()).toBe('5,6');

    // «Sin responsable» is a filter of its own and wins over any person.
    page().onPeopleChange({ assignees: ['unassigned'] });
    page().onPeopleChange({ assignees: ['unassigned', '5'] });
    await settle();
    expect(lastListQuery().assigned).toBe('unassigned');
    expect(lastStatsScope()).toBe('unassigned');

    // Nobody chosen outside «Todas» keeps "mine", as before.
    page().onPeopleChange({ assignees: [] });
    page().tab.set('open');
    await settle();
    expect(lastListQuery().assigned).toBe('me');
    expect(lastListQuery().status).toBe('pending');
    expect(lastStatsScope()).toBe('me');

    // «Hoy» always lists only mine, so its counters count only mine.
    page().onPeopleChange({ assignees: ['5'] });
    page().tab.set('today');
    await settle();
    expect(lastStatsScope()).toBe('me');
  });

  it('QUI-1221 · a task shows where it came from and, once done, what happened', async () => {
    const ana = person(7, 'Ana');
    await render(['store:crm_tasks:manage']);
    crm.tasksToday.and.returnValue(
      of({
        overdue: [],
        today: [
          {
            id: 63,
            title: 'Enviar cotización',
            description: null,
            status: 'done',
            due_at: null,
            is_overdue: false,
            completed_at: '2026-11-01T10:00:00Z',
            customer: null,
            assigned_user: ana,
            created_by: ana,
            opportunity: null,
            outcome_note: 'La aceptó por correo',
            previous_task: { id: 62, title: 'Primera llamada', status: 'done' },
            conversation_id: null,
            created_at: '2026-10-31T09:00:01Z',
          },
        ],
        counts: { overdue: 0, today: 1, upcoming_week: 0 },
      }),
    );
    page().tab.set('open');
    await settle();
    page().tab.set('today');
    await settle();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Viene de «Primera llamada»');
    expect(text).toContain('Resultado: La aceptó por correo');
    // A long note takes two lines in the list; the detail shows it whole.
    const note = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('span'),
    ).find((span) => span.textContent?.includes('Resultado:'));
    expect(note?.classList).toContain('line-clamp-2');
  });

  it('QUI-1221 · a reopened task no longer shows the result of its previous completion', async () => {
    const ana = person(7, 'Ana');
    await render(['store:crm_tasks:manage']);
    crm.tasksToday.and.returnValue(
      of({
        overdue: [],
        today: [
          {
            id: 64,
            title: 'Llamar otra vez',
            description: null,
            status: 'pending',
            due_at: null,
            is_overdue: false,
            completed_at: null,
            customer: null,
            assigned_user: ana,
            created_by: ana,
            opportunity: null,
            outcome_note: 'No contestó',
            previous_task: null,
            conversation_id: null,
            created_at: '2026-10-31T09:00:01Z',
          },
        ],
        counts: { overdue: 0, today: 1, upcoming_week: 0 },
      }),
    );
    page().tab.set('open');
    await settle();
    page().tab.set('today');
    await settle();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Llamar otra vez');
    expect(text).not.toContain('Resultado:');
  });
});

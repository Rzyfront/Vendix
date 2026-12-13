import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CRM_TASK_OUTCOME_NOTE_MAX, CompleteCrmTaskDto } from './crm-tasks.dto';

/** Property paths that fail, nested ones joined with a dot. */
function errorsOf(body: Record<string, unknown>): string[] {
  const dto = plainToInstance(CompleteCrmTaskDto, body);
  const paths: string[] = [];
  const walk = (errors: ReturnType<typeof validateSync>, prefix = '') => {
    for (const error of errors) {
      const path = `${prefix}${error.property}`;
      if (error.constraints) paths.push(path);
      walk(error.children ?? [], `${path}.`);
    }
  };
  walk(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }));
  return paths;
}

describe('CompleteCrmTaskDto (QUI-1221)', () => {
  it('an empty body still completes the task', () => {
    expect(errorsOf({})).toEqual([]);
  });

  it('accepts an outcome note and a follow-up task with move fields', () => {
    expect(
      errorsOf({
        opportunity_id: 5,
        move_to_stage_id: 7,
        outcome_note: 'Pidió cotización',
        next_task: {
          title: 'Enviar cotización',
          due_at: '2026-11-02T14:00:00.000Z',
          assigned_user_id: 3,
        },
      }),
    ).toEqual([]);
  });

  it('rejects a note longer than the limit', () => {
    expect(
      errorsOf({ outcome_note: 'x'.repeat(CRM_TASK_OUTCOME_NOTE_MAX + 1) }),
    ).toEqual(['outcome_note']);
  });

  it('the follow-up needs a title, a valid date and a valid assignee', () => {
    expect(errorsOf({ next_task: { title: '' } })).toEqual(['next_task.title']);
    expect(errorsOf({ next_task: { title: 'Ok', due_at: 'mañana' } })).toEqual([
      'next_task.due_at',
    ]);
    expect(errorsOf({ next_task: { title: 'Ok', assigned_user_id: 0 } })).toEqual([
      'next_task.assigned_user_id',
    ]);
  });

  it('the follow-up takes no customer nor opportunity: they come from the task', () => {
    expect(
      errorsOf({ next_task: { title: 'Ok', customer_id: 9, opportunity_id: 8 } }),
    ).toEqual(['next_task.customer_id', 'next_task.opportunity_id']);
  });

  it('a blank follow-up title is rejected and a padded one is trimmed', () => {
    expect(errorsOf({ next_task: { title: '   ' } })).toEqual(['next_task.title']);
    const dto = plainToInstance(CompleteCrmTaskDto, {
      next_task: { title: '  Llamar  ' },
    });
    expect(dto.next_task?.title).toBe('Llamar');
  });

  it('the follow-up must be an object, never an array', () => {
    expect(errorsOf({ next_task: [] })).toContain('next_task');
    expect(errorsOf({ next_task: [{ title: 'x' }] })).toContain('next_task');
  });
});

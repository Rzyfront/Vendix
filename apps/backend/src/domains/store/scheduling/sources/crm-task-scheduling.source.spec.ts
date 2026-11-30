import {
  CRM_TASK_READ_CAP,
  CrmTaskSchedulingSource,
} from './crm-task-scheduling.source';

const TZ = 'America/Bogota';
const USER = 9;
const OWN = { store_id: 7, timezone: TZ, user_id: USER, can_see_all_tasks: false };
const ALL = { ...OWN, can_see_all_tasks: true };

function task(id: number, due: string | null, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Llamar ${id}`,
    status: 'pending',
    due_at: due ? new Date(due) : null,
    customer: { id: 40, first_name: 'Laura', last_name: 'Pérez' },
    assigned_user: { id: USER, first_name: 'Ana', last_name: null },
    ...overrides,
  };
}

describe('CrmTaskSchedulingSource (agenda con tareas)', () => {
  let prisma: { crm_tasks: { findMany: jest.Mock } };
  let source: CrmTaskSchedulingSource;

  const where = () => prisma.crm_tasks.findMany.mock.calls[0][0].where;

  beforeEach(() => {
    prisma = { crm_tasks: { findMany: jest.fn().mockResolvedValue([]) } };
    source = new CrmTaskSchedulingSource(prisma as any);
  });

  it('sin «ver todas» solo lee las tareas donde el usuario es responsable, creador o apoyo', async () => {
    await source.fetch(OWN, { order: 'asc', from: '2026-11-23', to: '2026-11-29' }, 50);
    expect(where().AND[0]).toEqual({
      OR: [
        { assigned_user_id: USER },
        { created_by_user_id: USER },
        { supporters: { some: { user_id: USER } } },
      ],
    });
  });

  it('con «ver todas» no acota por usuario', async () => {
    await source.fetch(ALL, { order: 'asc', from: '2026-11-23', to: '2026-11-29' }, 50);
    expect(where().AND).toEqual([
      { status: { in: ['pending', 'done'] } },
      {
        due_at: {
          not: null,
          gte: new Date('2026-11-23T05:00:00.000Z'),
          lt: new Date('2026-11-30T05:00:00.000Z'),
        },
      },
    ]);
  });

  it('el rango es el día local de la tienda y las canceladas nunca entran', async () => {
    await source.fetch(ALL, { order: 'asc', from: '2026-11-23', to: '2026-11-23' }, 50);
    expect(where().AND).toContainEqual({ status: { in: ['pending', 'done'] } });
    // 23-nov 00:00 → 24-nov 00:00 en Bogotá (UTC-5): fuera de eso no se lee.
    expect(where().AND).toContainEqual({
      due_at: {
        not: null,
        gte: new Date('2026-11-23T05:00:00.000Z'),
        lt: new Date('2026-11-24T05:00:00.000Z'),
      },
    });
  });

  it('el filtro de estado se traduce a estados nativos; sin coincidencia no consulta', async () => {
    await source.fetch(ALL, { order: 'asc', status_groups: ['completed'] }, 50);
    expect(where().AND).toContainEqual({ status: { in: ['done'] } });

    prisma.crm_tasks.findMany.mockClear();
    const none = await source.fetch(ALL, { order: 'asc', status_groups: ['cancelled'] }, 50);
    expect(none).toEqual({ total: 0, events: [], truncated: false });
    expect(prisma.crm_tasks.findMany).not.toHaveBeenCalled();
  });

  it('assignee_ids filtra por responsable o apoyo; staff_ids (prestadores) no aplica a tareas', async () => {
    await source.fetch(ALL, { order: 'asc', assignee_ids: [12, 15] }, 50);
    expect(where().AND).toContainEqual({
      OR: [
        { assigned_user_id: { in: [12, 15] } },
        { supporters: { some: { user_id: { in: [12, 15] } } } },
      ],
    });

    prisma.crm_tasks.findMany.mockClear();
    const page = await source.fetch(ALL, { order: 'asc', staff_ids: [12] }, 50);
    expect(page).toEqual({ total: 0, events: [], truncated: false });
    expect(prisma.crm_tasks.findMany).not.toHaveBeenCalled();
  });

  it('busca por título o por nombre del cliente', async () => {
    await source.fetch(ALL, { order: 'asc', search: ' laura ' }, 50);
    const contains = { contains: 'laura', mode: 'insensitive' };
    expect(where().AND).toContainEqual({
      OR: [
        { title: contains },
        { customer: { first_name: contains } },
        { customer: { last_name: contains } },
      ],
    });
  });

  it('normaliza a evento de 30 minutos en la zona de la tienda', async () => {
    prisma.crm_tasks.findMany.mockResolvedValue([
      // 23-nov 23:45 en Bogotá: termina 24-nov 00:15 local.
      task(5, '2026-11-24T04:45:00.000Z'),
      task(6, '2026-11-23T15:00:00.000Z', {
        status: 'done',
        customer: null,
        assigned_user: null,
      }),
    ]);
    const page = await source.fetch(OWN, { order: 'asc' }, 50);
    expect(page.truncated).toBe(false);
    expect(page.events).toEqual([
      {
        id: 'crm_task:6',
        type: 'crm_task',
        type_label: 'Tarea',
        source_id: 6,
        reference: 'Tarea #6',
        title: 'Llamar 6',
        start: '2026-11-23T15:00:00.000Z',
        end: '2026-11-23T15:30:00.000Z',
        date: '2026-11-23',
        local_start: '10:00',
        end_date: '2026-11-23',
        local_end: '10:30',
        status: 'done',
        status_label: 'Hecha',
        status_group: 'completed',
        staff: null,
        customer: null,
        order_id: null,
        detail: null,
      },
      expect.objectContaining({
        id: 'crm_task:5',
        reference: 'Tarea #5',
        date: '2026-11-23',
        local_start: '23:45',
        end_date: '2026-11-24',
        local_end: '00:15',
        status: 'pending',
        status_label: 'Pendiente',
        status_group: 'pending',
        staff: { id: USER, name: 'Ana' },
        customer: { id: 40, name: 'Laura Pérez' },
        detail: 'Laura Pérez',
      }),
    ]);
  });

  it('lee como mucho el tope y avisa que cortó', async () => {
    prisma.crm_tasks.findMany.mockResolvedValue(
      Array.from({ length: CRM_TASK_READ_CAP + 1 }, (_, i) =>
        task(i + 1, '2026-11-23T15:00:00.000Z'),
      ),
    );
    const page = await source.fetch(ALL, { order: 'asc' }, 20);
    expect(prisma.crm_tasks.findMany.mock.calls[0][0].take).toBe(CRM_TASK_READ_CAP + 1);
    expect(page.truncated).toBe(true);
    expect(page.total).toBe(CRM_TASK_READ_CAP);
    expect(page.events).toHaveLength(20);
  });
});

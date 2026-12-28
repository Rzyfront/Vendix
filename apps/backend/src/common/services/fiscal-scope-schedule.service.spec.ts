import { ConflictException } from '@nestjs/common';
import { FiscalScopeScheduleService } from './fiscal-scope-schedule.service';

/**
 * QUI-1451 — como dueño, dejo listo el cambio para el primer día del mes. Me
 * avisan un día antes y al aplicarse, y si algo lo impide no cambia nada.
 */
const FIRST = new Date('2027-02-01T00:00:00.000Z');
const row = (extra: object = {}) => ({
  id: 4,
  organization_id: 1,
  scheduled_for: FIRST,
  status: 'pending',
  principal_store_id: 7,
  nit: '900111222',
  reason: null,
  requested_by_user_id: 10,
  last_blockers: null,
  ...extra,
});
const blocked = (...codes: string[]) =>
  new ConflictException({ blockers: codes.map((code) => ({ code, message: `Falta ${code}.` })) });

function setup(rows: any[], migration: object = {}, allowed = true) {
  const table = {
    findMany: jest.fn(async () => rows),
    findFirst: jest.fn(async () => rows[0] ?? null),
    updateMany: jest.fn(async (_args: any) => ({ count: 1 })),
    create: jest.fn(async ({ data }: any) => ({ id: 4, created_at: FIRST, ...data })),
  };
  const events = { emit: jest.fn() };
  const audit = { log: jest.fn() };
  const migrationService = {
    applyChange: jest.fn(async () => ({ noop: false })),
    proposeChange: jest.fn(async () => ({ blockers: [], schedulable_for: null, can_apply: true })),
    ...migration,
  };
  const db = {
    fiscal_scope_scheduled_changes: table,
    organizations: { findUnique: jest.fn(async () => ({ is_platform: false })) },
    users: { findFirst: jest.fn(async () => (allowed ? { id: 10 } : null)) },
  };
  const service = new FiscalScopeScheduleService(
    { withoutScope: () => db } as any,
    migrationService as any,
    audit as any,
    events as any,
  );
  const kinds = () => events.emit.mock.calls.map(([, notice]) => notice.kind);
  const statuses = () => table.updateMany.mock.calls.map(([a]) => a.data.status).filter(Boolean);
  return { service, table, events, audit, migrationService, kinds, statuses };
}

describe('FiscalScopeScheduleService (QUI-1451)', () => {
  it('el día señalado aplica con lo elegido al programar', async () => {
    const { service, migrationService, table } = setup([row()]);
    await service.applyDue(new Date('2027-02-01T05:05:00Z'));
    expect(migrationService.applyChange).toHaveBeenCalledWith(
      1, 'ORGANIZATION', 10, 'Cambio programado', false,
      { principal_store_id: 7, nit: '900111222', scheduled_change_id: 4 },
    );
    expect(table.updateMany).not.toHaveBeenCalled();
  });

  it('busca por fecha de Colombia: a las 11 p. m. del 31 todavía no es día 1', async () => {
    const { service, table } = setup([]);
    await service.applyDue(new Date('2027-02-01T04:00:00Z'));
    expect((table.findMany.mock.calls as any)[0][0].where.scheduled_for).toEqual({
      lte: new Date('2027-01-31T00:00:00.000Z'),
    });
  });

  it('un bloqueo que se puede resolver hoy avisa y se vuelve a intentar', async () => {
    const { service, kinds, statuses } = setup([row()], {
      applyChange: jest.fn().mockRejectedValue(blocked('FISCAL_SCOPE_PREVIOUS_PERIODS_OPEN')),
    });
    await service.applyDue(new Date('2027-02-01T06:00:00Z'));
    expect(kinds()).toEqual(['blocked']);
    expect(statuses()).toEqual([]);
  });

  it('no repite el aviso en cada intento', async () => {
    const { service, table, events } = setup([row()], {
      applyChange: jest.fn().mockRejectedValue(blocked('FISCAL_SCOPE_PREVIOUS_PERIODS_OPEN')),
    });
    table.updateMany.mockResolvedValueOnce({ count: 0 });
    await service.applyDue(new Date('2027-02-01T07:00:00Z'));
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('si ya se facturó en el mes nuevo, termina sin aplicarse y avisa', async () => {
    const { service, kinds, statuses } = setup([row()], {
      applyChange: jest.fn().mockRejectedValue(blocked('FISCAL_SCOPE_NOT_PERIOD_START')),
    });
    await service.applyDue(new Date('2027-02-01T15:00:00Z'));
    expect(kinds()).toEqual(['failed']);
    expect(statuses()).toEqual(['failed']);
  });

  it('pasado el día no se aplica tarde', async () => {
    const { service, migrationService, kinds } = setup([row()]);
    await service.applyDue(new Date('2027-02-02T12:00:00Z'));
    expect(migrationService.applyChange).not.toHaveBeenCalled();
    expect(kinds()).toEqual(['failed']);
  });

  it('si quien lo programó ya no tiene permiso, no se aplica y se avisa por qué', async () => {
    const { service, migrationService, events, statuses } = setup([row()], {}, false);
    await service.applyDue(new Date('2027-02-01T06:00:00Z'));
    expect(migrationService.applyChange).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['failed']);
    expect(events.emit).toHaveBeenCalledWith(
      'organization.fiscal_scope_schedule_notice',
      expect.objectContaining({
        kind: 'failed',
        pending: ['Quien lo programó ya no tiene permiso para cambiar la forma de facturar.'],
      }),
    );
  });

  it('una falla pasajera no lo da por perdido', async () => {
    const { service, table, events } = setup([row()], {
      applyChange: jest.fn().mockRejectedValue(new Error('base ocupada')),
    });
    await service.applyDue(new Date('2027-02-01T06:00:00Z'));
    expect(table.updateMany).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('avisa el día anterior con lo que falta, sin contar las facturas de este mes', async () => {
    const { service, events } = setup([row()], {
      proposeChange: jest.fn(async () => ({
        blockers: [
          { code: 'FISCAL_SCOPE_NOT_PERIOD_START', message: 'Ya facturaste.' },
          { code: 'FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES', message: 'Hay 2 asientos.' },
        ],
        transfer: { missing: [{ message: 'Asignar una numeración a «Sur».', link: null }] },
      })),
    });
    expect(await service.sendReminders(new Date('2027-01-31T12:00:00Z'))).toBe(0);
    expect(await service.sendReminders(new Date('2027-01-31T13:00:00Z'))).toBe(1);
    expect(events.emit).toHaveBeenCalledWith(
      'organization.fiscal_scope_schedule_notice',
      {
        kind: 'reminder',
        organization_id: 1,
        scheduled_for: '2027-02-01',
        pending: ['Hay 2 asientos.'],
        afterwards: ['Asignar una numeración a «Sur».'],
      },
    );
  });

  it('no se programa si falta algo por decidir', async () => {
    const { service, table } = setup([], {
      proposeChange: jest.fn(async () => ({ blockers: [{}], schedulable_for: null, can_apply: false })),
    });
    await expect(service.schedule(1, 10, {})).rejects.toMatchObject({
      errorCode: 'FISCAL_SCOPE_SCHEDULE_UNAVAILABLE',
    });
    expect(table.create).not.toHaveBeenCalled();
  });

  it('cancelar deja historial y avisa; sin pendiente, lo dice', async () => {
    const { service, audit, kinds } = setup([row()]);
    await expect(service.cancel(1, 10)).resolves.toEqual({ cancelled: true });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'FISCAL_SCOPE_CHANGE_SCHEDULE_CANCELLED', userId: 10 }),
    );
    expect(kinds()).toEqual(['cancelled']);
    await expect(setup([]).service.cancel(1, 10)).rejects.toMatchObject({
      errorCode: 'FISCAL_SCOPE_SCHEDULE_NOT_FOUND',
    });
  });
});

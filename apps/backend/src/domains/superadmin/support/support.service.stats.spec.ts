import { SuperadminSupportService } from './support.service';

/**
 * QUI-1396 — como superadministrador quiero ver las cifras de soporte: las
 * ocho salen de una sola lectura y conservan nombre, forma y valor.
 */
describe('SuperadminSupportService.getGlobalStats', () => {
  const row = (over: Record<string, unknown>) => ({
    status: null,
    priority: null,
    category: null,
    total: 0,
    overdue: 0,
    open_tickets: 0,
    resolved: 0,
    avg_resolution_time: null,
    ...over,
  });
  const stats = (rows: unknown[]) => {
    const $queryRaw = jest.fn().mockResolvedValue(rows);
    const service = Object.create(SuperadminSupportService.prototype);
    Object.assign(service, { prisma: { $queryRaw }, logger: { error: jest.fn() } });
    return { service: service as SuperadminSupportService, $queryRaw };
  };

  it('reparte totales y desgloses en la respuesta de siempre', async () => {
    const { service, $queryRaw } = stats([
      row({ status: 'NEW', total: 3, open_tickets: 3 }),
      row({ status: 'RESOLVED', total: 2, resolved: 2 }),
      row({ status: 'CLOSED', total: 1 }),
      row({ priority: 'P1', total: 6 }),
      row({ category: 'INCIDENT', total: 6 }),
      row({ total: 6, overdue: 2, open_tickets: 3, resolved: 2, avg_resolution_time: 42.5 }),
    ]);

    await expect(service.getGlobalStats()).resolves.toEqual({
      success: true,
      data: {
        total: 6,
        open_tickets: 3,
        resolved: 2,
        pending: 1,
        by_status: { NEW: 3, RESOLVED: 2, CLOSED: 1 },
        by_priority: { P1: 6 },
        by_category: { INCIDENT: 6 },
        overdue: 2,
        avg_resolution_time: 42.5,
      },
    });
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('sin tickets responde ceros y promedio vacío', async () => {
    const { service } = stats([row({})]);
    const { data } = await service.getGlobalStats();
    expect(data).toMatchObject({ total: 0, pending: 0, by_status: {}, avg_resolution_time: null });
  });
});

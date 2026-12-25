import { FiscalCloseService } from './fiscal-close.service';

/**
 * C1 (Parte C, r4 H3 / H11) — year-close month check counts legacy open
 * periods without accounting entity; the session status shown is projected
 * from the linked fiscal periods.
 */
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const engineMonth = (
  id: number,
  month: number,
  status: string,
  entity: number | null = 77,
  year = 2026,
) => ({
  id,
  organization_id: 1,
  accounting_entity_id: entity,
  status,
  start_date: utc(year, month, 1),
  end_date: new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)),
});

/** findMany that really filters entity (equality or OR), org and dates. */
const periodsTable = (rows: any[]) =>
  jest.fn(async ({ where }: any) =>
    rows.filter((row) => {
      if (where.organization_id != null && row.organization_id !== where.organization_id)
        return false;
      if (where.OR) {
        const ok = where.OR.some((c: any) => c.accounting_entity_id === row.accounting_entity_id);
        if (!ok) return false;
      } else if (where.accounting_entity_id !== undefined) {
        const f = where.accounting_entity_id;
        if (f?.in ? !f.in.includes(row.accounting_entity_id) : f !== row.accounting_entity_id)
          return false;
      }
      const cmp = (value: Date, filter: any) => {
        if (filter == null) return true;
        if (filter.lt && !(value < filter.lt)) return false;
        if (filter.lte && !(value <= filter.lte)) return false;
        if (filter.gt && !(value > filter.gt)) return false;
        if (filter.gte && !(value >= filter.gte)) return false;
        return true;
      };
      return cmp(row.start_date, where.start_date) && cmp(row.end_date, where.end_date);
    }),
  );

describe('FiscalCloseService · r4 H3 (períodos sin entidad bloquean el cierre del año)', () => {
  const scope = {
    organization_id: 1,
    accounting_entity_id: 77,
    period_start: utc(2026, 1, 1),
    period_end: utc(2026, 12, 31),
  };
  const allClosed = Array.from({ length: 12 }, (_, i) => engineMonth(i + 1, i + 1, 'closed'));

  const build = (extra: any[]) => {
    const prisma: any = { fiscal_periods: { findMany: periodsTable([...allClosed, ...extra]) } };
    return new FiscalCloseService(prisma, { emit: jest.fn() } as any, {} as any, {} as any);
  };

  it('an open legacy period with entity NULL of the organization blocks that month', async () => {
    const service = build([engineMonth(90, 3, 'open', null)]);
    const missing = await (service as any).yearMonthsNotClosed(
      (service as any).prisma,
      scope,
    );
    expect(missing).toEqual(['2026-03']);
  });

  it('control: a closed month set without NULL-entity rows passes', async () => {
    const service = build([]);
    expect(
      await (service as any).yearMonthsNotClosed((service as any).prisma, scope),
    ).toEqual([]);
  });

  it('control: an open period of ANOTHER entity does not block', async () => {
    const service = build([engineMonth(91, 4, 'open', 99)]);
    expect(
      await (service as any).yearMonthsNotClosed((service as any).prisma, scope),
    ).toEqual([]);
  });
});

describe('FiscalCloseService · r4 H11 (estado de la sesión proyectado desde los períodos)', () => {
  const context = { organization_id: 1, store_id: 2, accounting_entity_id: 77 } as any;
  const session = (id: number, month: number, status = 'closed', close_type = 'monthly') => ({
    id,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    fiscal_period_id: null,
    status,
    close_type,
    period_year: 2026,
    period_month: close_type === 'annual' ? null : month,
    period_start: close_type === 'annual' ? utc(2026, 1, 1) : utc(2026, month, 1),
    period_end: close_type === 'annual' ? utc(2026, 12, 31) : utc(2026, month + 1, 0),
    checks: [],
  });

  const build = (sessions: any[], periods: any[]) => {
    const prisma: any = {
      fiscal_close_sessions: {
        findMany: jest.fn().mockResolvedValue(sessions),
        findFirst: jest.fn().mockResolvedValue(sessions[0]),
      },
      fiscal_periods: { findMany: periodsTable(periods) },
    };
    return new FiscalCloseService(prisma, { emit: jest.fn() } as any, {} as any, {} as any);
  };

  it('list: a closed session whose month was reopened in Accounting shows reopened', async () => {
    const service = build(
      [session(1, 3), session(2, 4)],
      [engineMonth(10, 3, 'open'), engineMonth(11, 4, 'closed')],
    );
    const rows: any[] = await service.list([context], {} as any);
    expect(rows.find((r) => r.id === 1).status).toBe('reopened');
    expect(rows.find((r) => r.id === 2).status).toBe('closed');
  });

  it('list: an annual closed session stays closed (irreversible)', async () => {
    const service = build([session(3, 0, 'closed', 'annual')], [engineMonth(12, 3, 'open')]);
    const rows: any[] = await service.list([context], {} as any);
    expect(rows[0].status).toBe('closed');
  });

  it('list: non-closed sessions are not touched', async () => {
    const service = build([session(4, 5, 'approved')], [engineMonth(13, 5, 'open')]);
    const rows: any[] = await service.list([context], {} as any);
    expect(rows[0].status).toBe('approved');
  });

  it('findOne is projected too', async () => {
    const service = build([session(1, 3)], [engineMonth(10, 3, 'open')]);
    const row: any = await service.findOne([context], 1);
    expect(row.status).toBe('reopened');
  });
});

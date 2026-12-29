import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../../accounting/auto-entries/accounting-entry-failure.service';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { AccountingEntryRetryProcessor } from '../../accounting/auto-entries/processors/accounting-entry-retry.processor';
import { PayrollFlowService } from './payroll-flow.service';

jest.mock('../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/**
 * QUI-1419 — como contador, quiero que una nómina revertida y aprobada de nuevo tenga su
 * gasto y su pago en los libros. Va contra Postgres porque lo que lo impedía es un índice
 * único que solo existe en las migraciones.
 */
describeDestructiveE2E('Nómina revertida y aprobada de nuevo (QUI-1419)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const global = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let entityId: number;
  let employeeId: number;
  let sequence = 0;

  const jobs: number[] = [];
  const scope = new FiscalScopeService(prisma);
  const mapping = new AccountMappingService(
    prisma,
    { get: async () => undefined, set: async () => undefined, del: async () => undefined } as any,
    { keys: async () => [], del: async () => 0 } as any,
    scope,
  );
  const failures = new AccountingEntryFailureService(prisma, {
    add: async (_name: string, data: { failure_id: number }) => void jobs.push(data.failure_id),
  } as any);
  const autoEntry = new AutoEntryService(
    prisma,
    mapping,
    scope,
    new FiscalGateService(new FiscalStatusResolverService(global, scope), global),
    failures,
  );
  const retries = new AccountingEntryRetryProcessor(autoEntry, failures, {} as any, {} as any);
  const events = new EventEmitter2();
  // Como el oyente real: un asiento que falla queda en la bandeja y no tumba la nómina.
  events.on('payroll.approved', (event) => autoEntry.onPayrollApproved(event).catch(() => undefined));
  events.on('payroll.paid', (event) => autoEntry.onPayrollPaid(event));
  const payroll = new PayrollFlowService(
    prisma, { revertAdvanceDeductions: async () => undefined } as any, {} as any, events, {} as any, {} as any,
  );

  const as = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId, organization_id: organizationId, user_id: userId,
        is_super_admin: false, is_owner: true, permissions: [],
      } as never,
      fn,
    );

  /** Nómina calculada de un mes propio, para no chocar con las otras pruebas. */
  async function calculated(month: string, last_day: string) {
    const created = await db.payroll_runs.create({
      data: {
        organization_id: organizationId, store_id: storeId, accounting_entity_id: entityId,
        payroll_number: `NOM-${run}-${++sequence}`, status: 'calculated', frequency: 'monthly',
        period_start: day(`${month}-01`), period_end: day(last_day),
        total_earnings: 1_000_000, total_deductions: 80_000, total_net_pay: 920_000,
        payroll_items: {
          create: {
            employee_id: employeeId, accounting_entity_id: entityId, base_salary: 1_000_000,
            worked_days: 30, total_earnings: 1_000_000, total_deductions: 80_000, net_pay: 920_000,
            earnings: { base_salary: 1_000_000, total: 1_000_000 },
            deductions: { health: 40_000, pension: 40_000, total: 80_000 },
            employer_costs: {}, provisions: {},
          },
        },
      },
    });
    return created.id;
  }

  /** Asientos de la nómina, del más viejo al más nuevo (sin los reversos). */
  const books = (run_id: number) =>
    db.accounting_entries.findMany({
      where: {
        organization_id: organizationId, source_document_type: 'payroll_run',
        source_document_id: run_id, source_type: { not: 'reversal' },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true, source_type: true, source_id: true, status: true, entry_date: true, total_debit: true,
      },
    });
  const waiting = (run_id: number) =>
    db.accounting_entry_failures.findMany({
      where: {
        organization_id: organizationId, source_id: run_id, resolved_at: null,
        source_type: { in: ['payroll.approved', 'payroll.paid'] },
      },
      orderBy: { id: 'asc' },
      select: { id: true, source_type: true },
    });
  /** Saldo de los libros por cuenta: un asiento anulado y su reverso suman cero. */
  async function balances(run_id: number) {
    const ids = (await books(run_id)).map((entry) => entry.id);
    const lines = await db.accounting_entry_lines.findMany({
      where: { entry: { OR: [{ id: { in: ids } }, { reversal_of_entry_id: { in: ids } }] } },
      include: { account: { select: { code: true } } },
    });
    const out: Record<string, number> = {};
    for (const line of lines) {
      out[line.account.code] =
        (out[line.account.code] ?? 0) + Number(line.debit_amount) - Number(line.credit_amount);
    }
    return out;
  }
  const drain = async () => {
    while (jobs.length) await retries.process({ data: { failure_id: jobs.shift() } } as any);
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    // Vive solo en una migración: es lo que rechazaba la segunda causación.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
    const tag = `nom-${run}`;
    organizationId = (
      await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    storeId = (
      await db.stores.create({
        data: { name: tag, slug: tag, organization_id: organizationId, tax_id: `${run}` },
      })
    ).id;
    await db.store_settings.create({ data: { store_id: storeId, settings: {} } });
    userId = (
      await db.users.create({
        data: {
          organization_id: organizationId, username: tag, email: `u-${tag}@example.com`,
          password: 'x', first_name: 'Conta', last_name: 'Prueba',
        },
      })
    ).id;
    entityId = (
      await scope.resolveAccountingEntityForFiscal({ organization_id: organizationId, store_id: storeId })
    ).id;
    employeeId = (
      await db.employees.create({
        data: {
          organization_id: organizationId, employee_code: tag, first_name: 'Ana', last_name: 'Prueba',
          document_type: 'CC', document_number: `${run}`, hire_date: day('2024-01-01'),
          contract_type: 'indefinite', base_salary: 1_000_000,
        },
      })
    ).id;
    await new DefaultChartOfAccountsSeederService(global, scope).seed({
      organization_id: organizationId, store_id: storeId,
    });
  });

  // Base desechable y nombres únicos por corrida: no se borra nada al terminar.
  afterAll(async () => {
    await Promise.all([prisma.$disconnect(), global.$disconnect()]);
  });

  it('revertida dos veces y pagada: un solo gasto vigente, en su mes, y su pago', async () => {
    const id = await calculated('2026-03', '2026-03-31');
    await as(() => payroll.approve(id));
    await as(() => payroll.revertApproval(id));
    await as(() => payroll.approve(id));
    await as(() => payroll.revertApproval(id));
    await as(() => payroll.approve(id));
    await as(() => payroll.pay(id));

    const [first, second, third, paid, ...rest] = await books(id);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ source_type: 'payroll.approved', source_id: id, status: 'voided' });
    expect(second).toMatchObject({ source_type: 'payroll.reapproved', source_id: first.id, status: 'voided' });
    expect(third).toMatchObject({
      source_type: 'payroll.reapproved', source_id: second.id, status: 'posted', entry_date: day('2026-03-31'),
    });
    expect(Number(third.total_debit)).toBe(1_000_000);
    expect(paid).toMatchObject({ source_type: 'payroll.paid', source_id: id, status: 'posted' });
    expect(await db.payroll_runs.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'paid', accounting_entry_id: third.id,
    });
    expect(await waiting(id)).toEqual([]);

    // Queda el gasto una sola vez y nada por pagar.
    const left = Object.entries(await balances(id)).filter(([, value]) => value !== 0);
    expect(left.filter(([code]) => code.startsWith('5')).reduce((sum, [, v]) => sum + v, 0)).toBe(1_000_000);
    expect(left.filter(([code]) => code.startsWith('2'))).toEqual([]);
  });

  it('pedir la causación otra vez no la repite', async () => {
    const id = await calculated('2026-04', '2026-04-30');
    await as(() => payroll.approve(id));
    await as(() => payroll.revertApproval(id));
    await as(() => payroll.approve(id));
    // Sin el enlace en la nómina también se encuentra la vigente.
    await db.payroll_runs.update({ where: { id }, data: { accounting_entry_id: null } });
    await as(() =>
      autoEntry.onPayrollApproved({ payroll_run_id: id, organization_id: organizationId, store_id: storeId }),
    );
    expect((await books(id)).map((entry) => entry.status)).toEqual(['voided', 'posted']);
  });

  it('aprobada de nuevo con el mes cerrado: gasto y pago esperan, y al reabrirlo entran los dos', async () => {
    const id = await calculated('2026-05', '2026-05-31');
    await as(() => payroll.approve(id));
    await as(() => payroll.revertApproval(id));
    const [{ id: first }] = await books(id);
    const { fiscal_period_id } = await db.accounting_entries.findUniqueOrThrow({ where: { id: first } });
    const setMonth = (status: 'open' | 'closed') =>
      db.fiscal_periods.update({ where: { id: fiscal_period_id }, data: { status } });

    await setMonth('closed');
    const approved: any = await as(() => payroll.approve(id));
    expect(approved.accounting_warnings).toEqual([expect.stringContaining('mayo de 2026 está cerrado')]);
    await as(() => payroll.pay(id));
    expect((await waiting(id)).map((row) => row.source_type)).toEqual(['payroll.approved', 'payroll.paid']);
    expect(await books(id)).toHaveLength(1);

    await setMonth('open');
    jobs.push((await waiting(id))[0].id);
    await drain();
    expect(await waiting(id)).toEqual([]);
    expect((await books(id)).map((entry) => [entry.source_type, entry.status])).toEqual([
      ['payroll.approved', 'voided'],
      ['payroll.reapproved', 'posted'],
      ['payroll.paid', 'posted'],
    ]);
  });

  // QUI-1417: el gasto falla, la nómina se cancela o se revierte y después se reintenta.
  it.each([
    ['cancelada', '2026-06', '2026-06-30', 'cancelled', (id: number) => payroll.cancel(id)],
    ['revertida', '2026-07', '2026-07-31', 'calculated', (id: number) => payroll.revertApproval(id)],
  ] as const)('%s con su gasto en la bandeja: reintentarlo no lo mete en los libros', async (_case, month, last_day, status, undo) => {
    const id = await calculated(month, last_day);
    await as(() => payroll.approve(id));
    await as(() => payroll.revertApproval(id));
    const [{ id: first }] = await books(id);
    const { fiscal_period_id } = await db.accounting_entries.findUniqueOrThrow({ where: { id: first } });
    const setMonth = (value: 'open' | 'closed') =>
      db.fiscal_periods.update({ where: { id: fiscal_period_id }, data: { status: value } });

    await setMonth('closed');
    await as(() => payroll.approve(id));
    const [failure, ...others] = await waiting(id);
    expect(failure.source_type).toBe('payroll.approved');
    expect(others).toEqual([]);

    await as<unknown>(() => undo(id));
    expect(await db.payroll_runs.findUniqueOrThrow({ where: { id } })).toMatchObject({ status });
    expect(await waiting(id)).toEqual([]);

    await setMonth('open');
    jobs.push(failure.id);
    await drain();
    expect((await books(id)).map((entry) => entry.status)).toEqual(['voided']);

    // El fallo se anotó después de cancelar o revertir: la fila sigue abierta y tampoco entra.
    await db.accounting_entry_failures.update({ where: { id: failure.id }, data: { resolved_at: null } });
    jobs.push(failure.id);
    await drain();
    expect((await books(id)).map((entry) => entry.status)).toEqual(['voided']);
    expect(await waiting(id)).toEqual([]);
    expect(Object.values(await balances(id)).every((value) => value === 0)).toBe(true);
  });
});

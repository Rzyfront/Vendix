import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService } from './journal-entries.service';
import { JournalEntryFlowService } from './journal-entry-flow.service';

/**
 * C1 (Parte C, r5 H5) — un asiento manual en un período legado sin
 * `accounting_entity_id` no puede saltarse el año cerrado: se verifica con la
 * entidad resuelta del asiento en create, importación y post.
 */
describe('Asientos manuales · r5 H5 (año cerrado con período sin entidad)', () => {
  const ctx = {
    organization_id: 1,
    store_id: 70,
    app_type: 'STORE_ADMIN',
    user_id: 9,
    is_super_admin: false,
    is_owner: true,
  } as any;
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);
  const LEGACY_PERIOD = {
    id: 3,
    name: 'Diciembre 2026',
    status: 'open',
    accounting_entity_id: null,
    start_date: new Date('2026-12-01T00:00:00.000Z'),
    end_date: new Date('2026-12-31T00:00:00.000Z'),
  };
  const lockedYears = (years: number[]) =>
    jest.fn(async ({ where }: any) => {
      const ys: number[] =
        typeof where.period_year === 'number' ? [where.period_year] : where.period_year.in;
      const hit = ys.find((y) => years.includes(y));
      return hit === undefined ? null : { id: 1, period_year: hit };
    });
  const lockedCode = { response: expect.objectContaining({ error_code: 'FISCAL_PERIOD_YEAR_LOCKED' }) };

  describe('create e importación', () => {
    const build = (locked: number[]) => {
      const tx = {
        accounting_entries: { create: jest.fn(async ({ data }: any) => ({ id: 900, ...data })) },
        accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      };
      const prisma: any = {
        $transaction: jest.fn((cb: any) => cb(tx)),
        fiscal_periods: {
          findFirst: jest.fn().mockResolvedValue(LEGACY_PERIOD),
          findMany: jest.fn().mockResolvedValue([LEGACY_PERIOD]),
        },
        chart_of_accounts: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, code: '1105', name: 'Caja', accepts_entries: true, is_active: true },
            { id: 2, code: '4135', name: 'Ventas', accepts_entries: true, is_active: true },
          ]),
        },
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
        fiscal_close_sessions: { findFirst: lockedYears(locked) },
      };
      prisma.withoutScope = () => prisma;
      const fiscalScope: any = {
        resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
      };
      return { tx, prisma, service: new JournalEntriesService(prisma, fiscalScope) };
    };
    const dto = (over: any = {}) => ({
      fiscal_period_id: 3,
      entry_date: '2026-12-10',
      description: 'Venta',
      lines: [
        { account_id: 1, debit_amount: 100, credit_amount: 0 },
        { account_id: 2, debit_amount: 0, credit_amount: 100 },
      ],
      ...over,
    });
    const imp = () => ({ reference: 'A-001', ...dto() });

    it('create: año cerrado -> rechazado y consulta la entidad resuelta', async () => {
      const { prisma, service } = build([2026]);
      await expect(run(() => service.create(dto() as any))).rejects.toMatchObject(lockedCode);
      expect(prisma.fiscal_close_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ accounting_entity_id: 5, period_year: 2026 }),
        }),
      );
    });

    it('create: año abierto -> la comprobación pasa (falla después por descuadre, no por año)', async () => {
      const { service } = build([2025]);
      const bad = dto({ lines: [dto().lines[0], { account_id: 2, debit_amount: 0, credit_amount: 50 }] });
      await expect(run(() => service.create(bad as any))).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'ACC_VALIDATE_001' }),
      });
    });

    it('importación: año cerrado -> rechazada sin escribir', async () => {
      const { tx, service } = build([2026]);
      await expect(run(() => service.importEntries([imp()] as any))).rejects.toMatchObject(lockedCode);
      expect(tx.accounting_entries.create).not.toHaveBeenCalled();
    });

    it('importación: año abierto -> escribe', async () => {
      const { tx, service } = build([2025]);
      await run(() => service.importEntries([imp()] as any));
      expect(tx.accounting_entries.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('post', () => {
    const build = (locked: number[]) => {
      const entry = {
        id: 40,
        status: 'draft',
        entry_number: 'MAN-2026-000001',
        entry_type: 'manual',
        store_id: 70,
        accounting_entity_id: 5,
        entry_date: new Date('2026-12-10T00:00:00.000Z'),
        total_debit: 100,
        total_credit: 100,
        fiscal_period: { id: 3, name: 'Diciembre 2026', status: 'open', accounting_entity_id: null },
      };
      const tx: any = {
        accounting_entries: { update: jest.fn().mockResolvedValue({ ...entry, status: 'posted' }) },
        workflow_trigger_outbox: { create: jest.fn().mockResolvedValue({}) },
      };
      const prisma: any = {
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(entry) },
        fiscal_close_sessions: { findFirst: lockedYears(locked) },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      prisma.withoutScope = () => prisma;
      const fiscalScope: any = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
      return { tx, service: new JournalEntryFlowService(prisma, fiscalScope) };
    };

    it('año cerrado -> post rechazado sin escribir', async () => {
      const { tx, service } = build([2026]);
      await expect(run(() => service.post(40))).rejects.toMatchObject(lockedCode);
      expect(tx.accounting_entries.update).not.toHaveBeenCalled();
    });

    it('año abierto -> post pasa la comprobación y escribe', async () => {
      const { tx, service } = build([2025]);
      await run(() => service.post(40)).catch(() => undefined);
      expect(tx.accounting_entries.update).toHaveBeenCalledTimes(1);
    });
  });
});

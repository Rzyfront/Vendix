import { Prisma } from '@prisma/client';
import { PayrollSettlementAuditService } from './payroll-settlement-audit.service';
import { PayrollSettlementAuditController } from './payroll-settlement-audit.controller';
import { UserRole } from '../../auth/enums/user-role.enum';

const D = (v: number) => new Prisma.Decimal(v);

/** A stored settlement as the live code wrote it (3M, no defect applies). */
function settlement(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    organization_id: 7,
    store_id: 70,
    employee_id: 11,
    settlement_number: 'LIQ-0001',
    status: 'paid',
    termination_date: new Date('2026-06-30T00:00:00.000Z'),
    termination_reason: 'voluntary_resignation',
    hire_date: new Date('2020-01-15T00:00:00.000Z'),
    contract_type: 'indefinite',
    base_salary: D(3_000_000),
    severance: D(1_500_000),
    severance_interest: D(90_000),
    bonus: D(1_500_000),
    vacation: D(9_691_666.67),
    indemnification: D(0),
    calculation_detail: { pending_salary_days: 0 },
    organization: { name: 'Acme', legal_name: 'Acme SAS' },
    store: { name: 'Centro' },
    employee: {
      first_name: 'Ana',
      last_name: 'Pérez',
      document_type: 'CC',
      document_number: '123',
      salary_type: 'ordinary',
      contract_end_date: null,
    },
    ...overrides,
  };
}

function buildPrisma(settlements: unknown[], novelties: unknown[] = []) {
  const writes = jest.fn(() => {
    throw new Error('the report must never write');
  });
  return {
    payroll_settlements: {
      findMany: jest.fn().mockResolvedValue(settlements),
      update: writes,
      updateMany: writes,
      create: writes,
    },
    payroll_novelties: { findMany: jest.fn().mockResolvedValue(novelties) },
    payroll_system_defaults: { findFirst: jest.fn().mockResolvedValue(null) },
    organization_settings: { findUnique: jest.fn().mockResolvedValue(null) },
    store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
    writes,
  };
}

describe('QUI-1126 · PayrollSettlementAuditService', () => {
  it('reports zero difference for a settlement no defect touches', async () => {
    const prisma = buildPrisma([settlement()]);
    const service = new PayrollSettlementAuditService(prisma as never);

    const report = await service.getDifferences({});

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0].difference.total).toBe(0);
    expect(report.rows[0].direction_label).toBe('Sin diferencia');
    expect(report.rows[0].defects_label).toBe('');
    expect(report.summary).toMatchObject({ settlements: 1, with_difference: 0 });
    expect(prisma.writes).not.toHaveBeenCalled();
  });

  it('only reads approved and paid settlements by default, filtered by organization', async () => {
    const prisma = buildPrisma([]);
    const service = new PayrollSettlementAuditService(prisma as never);

    await service.getDifferences({ organization_id: 7, date_from: '2026-01-01', date_to: '2026-06-30' });

    const where = prisma.payroll_settlements.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['approved', 'paid'] });
    expect(where.organization_id).toBe(7);
    expect(where.termination_date.gte.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(where.termination_date.lte.toISOString()).toBe('2026-06-30T23:59:59.999Z');
  });

  it('subtracts the enjoyed vacation from applied novelties of the same employment', async () => {
    const prisma = buildPrisma(
      [settlement()],
      [
        // Inside the employment: counts.
        { organization_id: 7, employee_id: 11, date_start: new Date('2025-01-10'), date_end: null, days: D(15) },
        // Before the hire date (earlier employment): ignored.
        { organization_id: 7, employee_id: 11, date_start: new Date('2019-01-10'), date_end: null, days: D(15) },
      ],
    );
    const service = new PayrollSettlementAuditService(prisma as never);

    const report = await service.getDifferences({});
    const row = report.rows[0];

    expect(row.enjoyed_vacation_days).toBe(15);
    expect(row.difference.vacation).toBe(-1_500_000);
    expect(row.direction).toBe('overpaid');
    expect(row.direction_label).toBe('Pagado de más');
    expect(row.defects_label).toBe('Vacaciones ya disfrutadas');
    expect(report.summary).toMatchObject({ overpaid_count: 1, overpaid_total: -1_500_000 });
    expect(prisma.payroll_novelties.findMany.mock.calls[0][0].where).toMatchObject({
      novelty_type: 'vacation',
      status: 'applied',
    });
  });

  it('flags settlements whose stored values come from an earlier formula', async () => {
    // Cesantías paid over the whole tenure (old formula) instead of since Jan 1.
    const prisma = buildPrisma([settlement({ severance: D(19_383_333.33) })]);
    const service = new PayrollSettlementAuditService(prisma as never);

    const row = (await service.getDifferences({})).rows[0];

    expect(row.difference.severance).toBe(-17_883_333.33);
    expect(row.defects_label).toBe('Calculada con una versión anterior');
  });

  it('groups the differences per employee and exports XLSX and PDF', async () => {
    const prisma = buildPrisma([
      settlement({ base_salary: D(1_423_500), severance: D(711_750), severance_interest: D(42_705), bonus: D(711_750), vacation: D(4_598_695.83) }),
    ]);
    const service = new PayrollSettlementAuditService(prisma as never);

    const report = await service.getDifferences({});
    expect(report.rows[0].difference.total).toBe(206_000);
    expect(report.rows[0].direction_label).toBe('A favor del empleado');
    expect(report.by_employee).toEqual([
      expect.objectContaining({ employee_name: 'Ana Pérez', settlements: 1, difference_total: 206_000 }),
    ]);

    const xlsx = await service.exportDifferences({}, 'xlsx');
    expect(xlsx.filename).toMatch(/^diferencias_liquidaciones_\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(xlsx.buffer.subarray(0, 2).toString()).toBe('PK');

    const pdf = await service.exportDifferences({}, 'pdf');
    expect(pdf.filename).toMatch(/\.pdf$/);
    expect(pdf.buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(prisma.writes).not.toHaveBeenCalled();
  });

  it('is reachable only by the super admin', () => {
    const roles = Reflect.getMetadata('roles', PayrollSettlementAuditController);
    expect(roles).toEqual([UserRole.SUPER_ADMIN]);
  });
});

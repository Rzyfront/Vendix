import { PDFDocument } from '@common/pdf/pdfkit';
import { PaystubService } from './paystub.service';
import { PaystubPdfBuilder } from './paystub-pdf.builder';

describe('PaystubService PDF download (FQ3 · TQ3.3)', () => {
  const org = {
    id: 1,
    name: 'Tienda Demo',
    tax_id: '900123456',
    logo_url: null,
    organization_settings: { settings: {} },
  };
  const employee = {
    first_name: 'Ada',
    last_name: 'Lovelace',
    employee_code: 'EMP-001',
    document_type: 'CC',
    document_number: '123',
    position: 'Analista',
    department: 'Contabilidad',
  };

  const build = () => {
    const prisma: any = {
      payroll_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: 500,
          employee,
          payroll_run: {
            id: 50,
            payroll_number: 'NOM-2026-0001',
            period_start: new Date('2026-04-01T12:00:00Z'),
            period_end: new Date('2026-04-30T12:00:00Z'),
            payment_date: null,
            organization: org,
          },
          earnings: {
            base_salary: 1000000,
            transport_subsidy: 100000,
            overtime: [{ type: 'diurna', hours: 2, amount: 20000 }],
            vacations: [{ quantity: 3, payment: 90000 }],
            disabilities: [{ quantity: 2, payment: 50000 }],
            licenses: [{ quantity: 1, payment: 30000 }],
            bonuses: [{ taxable: 40000, non_taxable: 10000 }],
            commissions: 5000,
            total: 1345000,
          },
          deductions: {
            health: 40000,
            pension: 40000,
            retention: 0,
            fsp: 10000,
            solidarity_fund_amount: 8000,
            solidarity_fund_pct: 1,
            subsistence_fund_amount: 2000,
            subsistence_fund_pct: 0.2,
            other_deductions: [{ description: 'Novedad #77', amount: 15000 }],
            total: 115000,
          },
          total_earnings: 1345000,
          total_deductions: 115000,
          net_pay: 1230000,
        }),
        update: jest.fn(),
      },
      payroll_settlements: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          settlement_number: 'LIQ-2026-0001',
          employee,
          organization: org,
          hire_date: new Date('2024-01-02T12:00:00Z'),
          termination_date: new Date('2026-04-30T12:00:00Z'),
          termination_reason: 'resignation',
          days_worked: 850,
          base_salary: 1000000,
          severance: 100,
          severance_interest: 12,
          bonus: 50,
          vacation: 40,
          pending_salary: 30,
          indemnification: 0,
          health_deduction: 0,
          pension_deduction: 0,
          other_deductions: 0,
          gross_settlement: 232,
          total_deductions: 0,
          net_settlement: 232,
        }),
        update: jest.fn(),
      },
    };
    const s3: any = { downloadImage: jest.fn() };
    return { service: new PaystubService(prisma, s3), prisma };
  };

  it('returns a real PDF buffer for the paystub, named without internal ids', async () => {
    const { service } = build();
    const file = await service.getPaystubPdf(500);
    expect(file.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.filename).toBe('colilla-NOM-2026-0001-EMP-001.pdf');
  });

  it('includes every novelty (arrays) and never prints percentages or internal ids', async () => {
    const { service } = build();
    const spy = jest.spyOn(PaystubPdfBuilder, 'generatePaystub');
    await service.getPaystubPdf(500);
    const data = spy.mock.calls[0][0];
    expect(data.earnings).toEqual(
      expect.arrayContaining([
        { label: 'Salario Básico', value: 1000000 },
        { label: 'Horas Extra y Recargos', value: 20000 },
        { label: 'Vacaciones', value: 90000 },
        { label: 'Incapacidades', value: 50000 },
        { label: 'Licencias', value: 30000 },
        { label: 'Bonificaciones', value: 50000 },
        { label: 'Comisiones', value: 5000 },
      ]),
    );
    const deductionLabels = data.deductions.map((d) => d.label);
    expect(deductionLabels).toEqual(
      expect.arrayContaining([
        'Fondo de Solidaridad Pensional',
        'Fondo de Subsistencia',
        'Otras Deducciones',
      ]),
    );
    // fsp itemised: the aggregate and the percentages are not extra rows.
    expect(data.deductions.reduce((s, d) => s + d.value, 0)).toBe(
      40000 + 40000 + 8000 + 2000 + 15000,
    );
    expect(JSON.stringify(data.deductions)).not.toMatch(/#\d+/);
    spy.mockRestore();
  });

  it('returns a real PDF buffer for the settlement voucher', async () => {
    const { service } = build();
    const file = await service.getSettlementPdf(9);
    expect(file.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.filename).toBe('liquidacion-LIQ-2026-0001.pdf');
  });

  it('adds how each amount was obtained only when the settlement carries it (QUI-1126)', async () => {
    const pageCount = (pdf: Buffer): number =>
      (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
    const { service, prisma } = build();
    const spy = jest.spyOn(PaystubPdfBuilder, 'generateSettlementPaystub');

    const before = await service.getSettlementPdf(9);
    expect(spy.mock.calls[0][0].calculation_steps).toEqual([]);

    const step = {
      concept: 'severance',
      amount: 100,
      explanation: '(Salario $1.000.000) × 120 días del año ÷ 360.',
      legal_basis: 'CST art. 249 y 253',
    };
    const row = await prisma.payroll_settlements.findFirst();
    prisma.payroll_settlements.findFirst.mockResolvedValue({
      ...row,
      calculation_detail: {
        calculation_version: 2,
        steps: [step],
        warnings: ['No se descuenta retención en la fuente.'],
      },
    });
    const text = jest.spyOn(PDFDocument.prototype as any, 'text');
    const after = await service.getSettlementPdf(9);
    expect(spy.mock.calls[1][0].calculation_steps).toEqual([step]);
    const printed = text.mock.calls.map(([value]) => String(value)).join('\n');
    expect(printed).toContain(
      `${step.explanation} Norma: ${step.legal_basis}.`,
    );
    // Los avisos son para quien paga: el empleado no los lee en su PDF.
    expect(printed).not.toContain('No se descuenta retención en la fuente');
    expect(printed).not.toMatch(/avisos|contador/i);
    text.mockRestore();
    expect(pageCount(after.buffer)).toBe(pageCount(before.buffer) + 1);
    spy.mockRestore();
  });
});

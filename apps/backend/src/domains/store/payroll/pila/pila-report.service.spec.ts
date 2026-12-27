import { PilaReportService } from './pila-report.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  PILA_TYPE1_TOTAL_LENGTH,
  PILA_TYPE2_TOTAL_LENGTH,
} from './pila-flat-file.layout';

describe('PilaReportService', () => {
  const employeeAda = {
    id: 700,
    first_name: 'Ada Grace',
    last_name: 'Lovelace Byron',
    document_type: 'CC',
    document_number: '111',
    arl_risk_level: 1,
    salary_type: 'ordinary',
    hire_date: null,
    termination_date: null,
  };

  const employeeAlan = {
    id: 701,
    first_name: 'Alan',
    last_name: 'Turing',
    document_type: 'CC',
    document_number: '222',
    arl_risk_level: 2,
    salary_type: 'integral',
    hire_date: null,
    termination_date: null,
  };

  const itemAda = {
    id: 1,
    payroll_run_id: 50,
    employee_id: 700,
    base_salary: 2000000,
    worked_days: 30,
    earnings: {
      base_salary: 2000000,
      transport_subsidy: 200000, // NO debe sumar al IBC
      overtime: [
        { type: 'overtime_diurna', hours: 4, percentage: 0.25, amount: 50000 },
      ],
      bonuses: [{ taxable: 100000, non_taxable: 30000 }],
      commissions: 150000,
      total: 2530000,
    },
    deductions: { health: 92000, pension: 92000, retention: 0, total: 184000 },
    employer_costs: {
      health: 195500,
      pension: 276000,
      arl: 12006,
      sena: 46000,
      icbf: 69000,
      compensation_fund: 92000,
      total: 690506,
    },
    employee: employeeAda,
  };

  const itemAlan = {
    id: 2,
    payroll_run_id: 50,
    employee_id: 701,
    base_salary: 3000000,
    worked_days: 28,
    earnings: {
      base_salary: 3000000,
      transport_subsidy: 0,
      total: 3000000,
    },
    deductions: { health: 120000, pension: 120000, retention: 0, total: 240000 },
    employer_costs: {
      health: 255000,
      pension: 360000,
      arl: 31320,
      sena: 60000,
      icbf: 90000,
      compensation_fund: 120000,
      total: 916320,
    },
    employee: employeeAlan,
  };

  const createService = (
    items: any[] = [itemAda, itemAlan],
    novelties: any[] = [],
    runs: any[] = [{ id: 50 }],
    prevItems: any[] = [],
  ) => {
    const submissionClient = {
      pila_submissions: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          pila_submissions: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({}),
          },
        }),
      ),
    };

    // payroll_items.findMany se invoca para el período actual y para el
    // período anterior (VSP). La 1a llamada devuelve los items del período,
    // la 2a los del período anterior.
    const itemsFindMany = jest
      .fn()
      .mockResolvedValueOnce(items)
      .mockResolvedValue(prevItems);

    const prisma = {
      payroll_runs: { findMany: jest.fn().mockResolvedValue(runs) },
      payroll_items: { findMany: itemsFindMany },
      payroll_novelties: { findMany: jest.fn().mockResolvedValue(novelties) },
      addresses: {
        findFirst: jest.fn().mockResolvedValue({ municipality_code: '05001' }),
      },
      withoutScope: jest.fn().mockReturnValue(submissionClient),
    };

    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({
        id: 1,
        legal_name: 'ACME SAS',
        name: 'ACME',
        tax_id: '900123456-7',
      }),
    };

    const payrollRules = {
      getRulesForYear: jest.fn().mockResolvedValue({ minimum_wage: 1423500 }),
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: null, user_id: 1 } as any);

    return {
      service: new PilaReportService(
        prisma as any,
        fiscalScope as any,
        payrollRules as any,
      ),
      prisma,
      fiscalScope,
      payrollRules,
    };
  };

  afterEach(() => jest.restoreAllMocks());

  it('aggregates contributions for two employees with totals', async () => {
    const { service } = createService();

    const report = await service.getContributionsForPeriod(2026, 5);

    expect(report.year).toBe(2026);
    expect(report.month).toBe(5);
    expect(report.employees).toHaveLength(2);

    const ada = report.employees.find((e) => e.employee_id === 700)!;
    const alan = report.employees.find((e) => e.employee_id === 701)!;

    expect(ada.full_name).toBe('Ada Grace Lovelace Byron');
    expect(ada.health_employee).toBe(92000);
    expect(ada.pension_employee).toBe(92000);
    expect(ada.health_employer).toBe(195500);
    expect(ada.pension_employer).toBe(276000);
    expect(ada.arl).toBe(12006);
    expect(ada.sena).toBe(46000);
    expect(ada.icbf).toBe(69000);
    expect(ada.compensation_fund).toBe(92000);
    expect(ada.total).toBe(
      92000 + 92000 + 195500 + 276000 + 12006 + 46000 + 69000 + 92000,
    );
    expect(ada.worked_days).toBe(30);
    expect(ada.arl_risk_level).toBe(1);

    // Salario integral: IBC = 70 % de 3.000.000 (N-20).
    expect(alan.ibc).toBe(2100000);
    expect(alan.worked_days).toBe(28);
    expect(alan.salary_type).toBe('integral');

    expect(report.totals.ibc).toBe(ada.ibc + alan.ibc);
    expect(report.totals.health_employee).toBe(92000 + 120000);
    expect(report.totals.total).toBe(ada.total + alan.total);
  });

  it('computes IBC from salary earnings WITHOUT transport subsidy', async () => {
    const { service } = createService([itemAda], [], [{ id: 50 }]);

    const report = await service.getContributionsForPeriod(2026, 5);

    // base 2.000.000 + overtime 50.000 + commissions 150.000 + bonus taxable 100.000
    expect(report.employees[0].ibc).toBe(2300000);
  });

  it('applies the IBC legal floor (1 SMMLV) and ceiling (25 SMMLV)', async () => {
    const lowItem = {
      ...itemAda,
      base_salary: 500000,
      worked_days: 30,
      earnings: { base_salary: 500000, total: 500000 },
    };
    const highItem = {
      ...itemAlan,
      base_salary: 60000000,
      worked_days: 30,
      earnings: { base_salary: 60000000, total: 60000000 },
    };
    const { service } = createService([lowItem, highItem]);

    const report = await service.getContributionsForPeriod(2026, 5);
    const low = report.employees.find((e) => e.employee_id === 700)!;
    const high = report.employees.find((e) => e.employee_id === 701)!;

    expect(low.ibc).toBe(1423500); // piso 1 SMMLV
    expect(high.ibc).toBe(1423500 * 25); // techo 25 SMMLV
  });

  it('$13: una nómina ya calculada conserva el mínimo con que se calculó', async () => {
    const item = (payroll_run_id: number, worked_days: number) => ({
      ...itemAda,
      payroll_run_id,
      worked_days,
      base_salary: 500000,
      earnings: { base_salary: 500000, total: 500000 },
    });
    const floorOf = async (items: any[], runs: any[]) => {
      const { service, payrollRules } = createService(items, [], runs);
      payrollRules.getRulesForYear.mockResolvedValue({ minimum_wage: 1750905 });
      return (await service.getContributionsForPeriod(2026, 5)).employees[0].ibc;
    };
    const before = { id: 50, applied_rules: { minimum_wage: 1423500 } };
    const after = { id: 51, applied_rules: { minimum_wage: 1750905 } };

    expect(await floorOf([item(50, 30)], [before])).toBe(1423500);
    expect(await floorOf([item(51, 30)], [after])).toBe(1750905);
    // Sin el dato guardado, rige el del año.
    expect(await floorOf([item(50, 30)], [{ id: 50, applied_rules: null }])).toBe(1750905);
    // Quincenas calculadas con mínimos distintos: cada una aporta sus días.
    expect(
      await floorOf([item(50, 15), item(51, 15)], [before, after]),
    ).toBe(1587202.5);
  });

  it('maps applied novelties to PILA flags per employee', async () => {
    const { service } = createService(
      [itemAda, itemAlan],
      [
        { employee_id: 700, novelty_type: 'vacation' },
        { employee_id: 700, novelty_type: 'incapacity_general' },
        { employee_id: 701, novelty_type: 'leave_unpaid' },
      ],
    );

    const report = await service.getContributionsForPeriod(2026, 5);

    const ada = report.employees.find((e) => e.employee_id === 700)!;
    const alan = report.employees.find((e) => e.employee_id === 701)!;

    expect(ada.novelty_flags).toEqual({
      vacation: true,
      incapacity_general: true,
      incapacity_laboral: false,
      unpaid_leave: false,
      ingreso: false,
      retiro: false,
      salary_variation_permanent: false,
      salary_variation_transitory: false,
      maternity_leave: false,
    });
    expect(alan.novelty_flags.unpaid_leave).toBe(true);
  });

  it('derives ING/RET from hire/termination dates in the period', async () => {
    const hired = {
      ...itemAda,
      employee: {
        ...employeeAda,
        hire_date: new Date(Date.UTC(2026, 4, 10)),
        termination_date: null,
      },
    };
    const { service } = createService([hired]);

    const report = await service.getContributionsForPeriod(2026, 5);
    const emp = report.employees[0];

    expect(emp.novelty_flags.ingreso).toBe(true);
    expect(emp.novelty_dates.ingreso).toBe('2026-05-10');
    expect(emp.novelty_flags.retiro).toBe(false);
  });

  it('flags VSP when base salary changed vs previous period', async () => {
    const prev = [{ employee_id: 700, base_salary: 1800000 }];
    const { service } = createService([itemAda], [], [{ id: 50 }], prev);

    const report = await service.getContributionsForPeriod(2026, 5);
    const emp = report.employees[0];

    expect(emp.novelty_flags.salary_variation_permanent).toBe(true);
    expect(emp.novelty_dates.salary_variation_permanent_start).toBe(
      '2026-05-01',
    );
  });

  it('exports CSV with ";" separator, one row per employee and totals row', async () => {
    const { service } = createService();

    const { filename, content } = await service.exportCsv(2026, 5);

    expect(filename).toBe('pila_2026_05.csv');

    const lines = content.split('\r\n');
    // header + 2 employees + totals
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('tipo_documento;numero_documento');
    expect(lines[0].split(';')).toHaveLength(19);
  });

  it('generates the official flat file with fixed-width type 1 and type 2 records', async () => {
    const { service } = createService();

    const { filename, content, cotizantes } = await service.generateFlatFile(
      2026,
      5,
    );

    expect(filename).toBe('pila_2026_05.txt');
    expect(cotizantes).toBe(2);

    const lines = content.replace(/\r\n$/, '').split('\r\n');
    // 1 encabezado (tipo 1) + 2 cotizantes (tipo 2)
    expect(lines).toHaveLength(3);

    // Registro tipo 1: longitud exacta 359, comienza con '01'
    expect(lines[0]).toHaveLength(PILA_TYPE1_TOTAL_LENGTH);
    expect(lines[0].startsWith('01')).toBe(true);

    // Registros tipo 2: longitud exacta 686, comienzan con '02'
    for (const detail of lines.slice(1)) {
      expect(detail).toHaveLength(PILA_TYPE2_TOTAL_LENGTH);
      expect(detail.startsWith('02')).toBe(true);
    }
  });

  it('uses 70% of the salary as IBC for salario integral, before the 25 SMMLV ceiling', async () => {
    const integral = {
      ...itemAlan,
      base_salary: 10000000,
      worked_days: 30,
      earnings: { base_salary: 10000000, total: 10000000 },
    };
    const { service } = createService([integral]);

    const report = await service.getContributionsForPeriod(2026, 5);

    expect(report.employees[0].ibc).toBe(7000000);
  });

  describe('FQ3 r1 · P2-4: FSP split 50 % solidaridad / 50 % subsistencia (Ley 797/2003 art. 8)', () => {
    const withFsp = (deductions: Record<string, number>) => ({
      ...itemAda,
      deductions: { ...itemAda.deductions, ...deductions },
    });

    it('5 SMMLV (only the 1 %): half to solidarity, half to subsistence (fields 51-52)', async () => {
      // IBC 7.000.000 → 1 % = 70.000, no additional.
      const item = withFsp({ fsp: 70000, solidarity_fund_amount: 70000 });
      const { service } = createService([item]);

      const report = await service.getContributionsForPeriod(2026, 5);
      expect(report.employees[0].fsp_solidarity).toBe(35000);
      expect(report.employees[0].fsp_subsistence).toBe(35000);

      const { service: file_service } = createService([item]);
      const { content } = await file_service.generateFlatFile(2026, 5);
      const detail = content.split('\r\n')[1];
      expect(detail.slice(280, 289)).toBe('000035000'); // campo 51
      expect(detail.slice(289, 298)).toBe('000035000'); // campo 52
    });

    it('17 SMMLV (1 % + 0,4 % additional): solidarity = half of the 1 %, subsistence = the other half + the additional', async () => {
      // 1 % base = 200.000; additional 0,4 % = 80.000 → total 280.000.
      const item = withFsp({
        fsp: 280000,
        solidarity_fund_amount: 200000,
        subsistence_fund_amount: 80000,
      });
      const { service } = createService([item]);

      const report = await service.getContributionsForPeriod(2026, 5);
      const emp = report.employees[0];
      expect(emp.fsp_solidarity).toBe(100000);
      expect(emp.fsp_subsistence).toBe(180000);
      expect(emp.fsp_solidarity + emp.fsp_subsistence).toBe(280000);
      expect(report.totals.fsp_solidarity).toBe(100000);

      const { service: file_service } = createService([item]);
      const { content } = await file_service.generateFlatFile(2026, 5);
      const detail = content.split('\r\n')[1];
      expect(detail.slice(280, 289)).toBe('000100000'); // campo 51
      expect(detail.slice(289, 298)).toBe('000180000'); // campo 52
    });

    it('below 4 SMMLV there is no FSP in either field', async () => {
      const { service } = createService([itemAda]);
      const report = await service.getContributionsForPeriod(2026, 5);
      expect(report.employees[0].fsp_solidarity).toBe(0);
      expect(report.employees[0].fsp_subsistence).toBe(0);
    });

    it('an older item with only the combined `fsp` is split in halves', async () => {
      const { service } = createService([withFsp({ fsp: 70000 })]);
      const report = await service.getContributionsForPeriod(2026, 5);
      expect(report.employees[0].fsp_solidarity).toBe(35000);
      expect(report.employees[0].fsp_subsistence).toBe(35000);
    });
  });

  it('fills the work location with the establishment when the employee has none, and no administrator codes are invented', async () => {
    const { service } = createService([itemAda]);

    const { content, warnings } = await service.generateFlatFile(
      2026,
      5,
      20,
    );
    const detail = content.split('\r\n')[1];

    expect(detail.slice(31, 33)).toBe('05'); // campo 9, depto del establecimiento
    expect(detail.slice(33, 36)).toBe('001'); // campo 10, municipio
    expect(warnings).toEqual([
      expect.stringContaining(
        'Ada Grace Lovelace Byron: falta el código PILA de fondo de pensiones (p. ej. «230301»), EPS (p. ej. «EPS010»), caja de compensación (p. ej. «CCF22»)',
      ),
    ]);
  });

  describe('FQ3 r1 · P2-3: administrator codes are validated and the warnings reach the screen', () => {
    const withAdmins = (admins: Record<string, string>) => ({
      ...itemAda,
      employee: {
        ...employeeAda,
        department_code: '11',
        city_code: '11001',
        ...admins,
      },
    });

    it('a name typed instead of a code («SURA») is not written as a code and is warned', async () => {
      const item = withAdmins({
        pension_fund: '230201',
        health_provider: 'SURA',
        compensation_fund: 'CCF22',
      });
      const { service } = createService([item]);

      const { content, warnings } = await service.generateFlatFile(2026, 5);
      const detail = content.split('\r\n')[1];

      expect(detail.slice(165, 171).trim()).toBe(''); // campo 33 sin «SURA»
      expect(warnings).toEqual([
        expect.stringContaining('falta el código PILA de EPS (p. ej. «EPS010»)'),
      ]);
    });

    it('Colpensiones «25-14» is a valid pension administrator code', async () => {
      const item = withAdmins({
        pension_fund: '25-14',
        health_provider: 'EPS037',
        compensation_fund: 'CCF22',
      });
      const { service } = createService([item]);

      const { content, warnings } = await service.generateFlatFile(2026, 5);
      const detail = content.split('\r\n')[1];

      expect(detail.slice(153, 159).trim()).toBe('25-14'); // campo 31
      expect(warnings).toEqual([]);
    });

    it('the on-screen report carries the same warnings before downloading', async () => {
      const { service } = createService([itemAda]);

      const report = await service.getContributionsForPeriod(2026, 5);

      expect(report.warnings).toEqual([
        expect.stringContaining('Ada Grace Lovelace Byron: falta el código PILA de fondo de pensiones'),
      ]);
    });
  });

  it('writes administrator codes when the employee stores them and prefers the employee location', async () => {
    const withCodes = {
      ...itemAda,
      employee: {
        ...employeeAda,
        department_code: '11',
        city_code: '11001',
        pension_fund: '230201',
        health_provider: 'eps037',
        compensation_fund: 'CCF22',
      },
    };
    const { service } = createService([withCodes]);

    const { content, warnings } = await service.generateFlatFile(2026, 5);
    const detail = content.split('\r\n')[1];

    expect(detail.slice(31, 33)).toBe('11');
    expect(detail.slice(153, 159)).toBe('230201'); // campo 31
    expect(detail.slice(165, 171)).toBe('EPS037'); // campo 33
    expect(detail.slice(177, 183).trim()).toBe('CCF22'); // campo 35
    expect(warnings).toEqual([]);
  });

  it('returns an empty report when no runs exist in the period', async () => {
    const { service, prisma } = createService([], [], []);

    const report = await service.getContributionsForPeriod(2026, 5);

    expect(report.employees).toEqual([]);
    expect(report.totals.total).toBe(0);
    expect(prisma.payroll_items.findMany).not.toHaveBeenCalled();
  });
});

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from '../calculation/colombian-rules';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { AccountingEntryFailureService } from '../../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import {
  SETTLEMENT_CALCULATION_VERSION,
  SettlementCalculationService,
} from './settlement-calculation.service';
import { ApproveSettlementDto } from './dto/approve-settlement.dto';
import { CreateSettlementDto } from './dto/create-settlement.dto';
import { SettlementFlowService } from './settlement-flow.service';

/** QUI-1126 — qué datos llegan al cálculo y qué liquidaciones no se tocan. */
describe('SettlementFlowService — liquidación definitiva (QUI-1126)', () => {
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
  const employee = {
    id: 7,
    status: 'active',
    base_salary: '3000000.00',
    salary_type: 'ordinary',
    hire_date: day('2022-04-01'),
    contract_type: 'indefinite',
    contract_end_date: null as Date | null,
  };

  const build = (
    options: {
      employee?: Partial<typeof employee>;
      novelties?: any[];
      items?: any[];
      settlement?: any;
      other_store?: { id: number } | null;
    } = {},
  ) => {
    let stored: any = options.settlement ?? null;
    const write = jest.fn(async ({ data }: any) => {
      stored = { id: 80, ...stored, ...data };
      return stored;
    });
    const other_store = jest
      .fn()
      .mockResolvedValue(options.other_store ?? null);
    const tray_rows: any[] = [];
    const tray_find = async ({ where }: any) =>
      tray_rows.filter(
        (row) =>
          row.source_id === where.source_id &&
          (where.source_type.in ?? [where.source_type]).includes(row.source_type),
      );
    const tray = {
      findFirst: jest.fn(async (query: any) => (await tray_find(query)).pop() ?? null),
      findMany: jest.fn(tray_find),
      // La base lo guarda como JSON: las fechas vuelven como texto.
      create: jest.fn(async ({ data }: any) => {
        const row = { id: tray_rows.length + 1, ...JSON.parse(JSON.stringify(data)) };
        tray_rows.push(row);
        return row;
      }),
      updateMany: jest.fn(),
    };
    const prisma: any = {
      withoutScope: () => ({
        employee_stores: { findFirst: other_store },
        accounting_entry_failures: tray,
        accounting_entries: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        // Nunca cambió de modo fiscal: un solo libro.
        fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
      employees: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...employee, ...options.employee }),
        update: jest.fn(),
      },
      payroll_novelties: {
        findMany: jest.fn(async ({ where }: any) =>
          (options.novelties ?? []).filter(
            (novelty) =>
              (novelty.novelty_type ?? 'vacation') === where.novelty_type,
          ),
        ),
      },
      payroll_items: {
        findMany: jest.fn().mockResolvedValue(options.items ?? []),
      },
      payroll_settlements: {
        findFirst: jest.fn(async () => options.settlement ?? null),
        create: write,
        update: write,
      },
      $transaction: jest.fn(async (run: any) => run(prisma)),
    };
    const rules = {
      getRulesForYear: jest
        .fn()
        .mockResolvedValue(COLOMBIAN_PAYROLL_DEFAULTS_2026),
      getPublishedLegalValues: jest.fn().mockResolvedValue(null),
    };
    const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }),
      getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    const service = new SettlementFlowService(
      prisma,
      new SettlementCalculationService(),
      {
        generateSettlementNumber: jest.fn().mockResolvedValue('LIQ-2026-0001'),
      } as any,
      rules as any,
      events as any,
      fiscalScope as any,
    );
    return { service, prisma, rules, events, write, other_store, tray };
  };

  /** Oyente, contabilidad y bandeja reales, con el mes del asiento cerrado. */
  const closeMonth = ({ prisma, events }: ReturnType<typeof build>) => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const auto: any = Object.create(AutoEntryService.prototype);
    Object.assign(auto, {
      prisma,
      logger,
      errors_in_tray: new WeakSet(),
      store_tz_cache: new Map([[70, 'America/Bogota']]),
      entry_failure_service: new AccountingEntryFailureService(prisma, {
        add: jest.fn(),
      } as any),
      getProvisionAvailableBalance: jest.fn().mockResolvedValue(0),
      resolveAccountLine: jest.fn().mockResolvedValue(null),
      postAutoEntry: jest.fn(async () => {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_PERIOD_CLOSED,
          "Fiscal period '2026-12' (id 4) is closed; auto-entry rejected.",
        );
      }),
    });
    const listener: any = Object.create(AccountingEventsListener.prototype);
    Object.assign(listener, {
      logger,
      auto_entry_service: auto,
      isFlowEnabled: jest.fn().mockResolvedValue(true),
    });
    events.emitAsync.mockImplementation(async (event: string, payload: any) => {
      if (event === 'settlement.approved') await listener.handleSettlementApproved(payload);
      if (event === 'settlement.paid') await listener.handleSettlementPaid(payload);
      return [];
    });
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 1,
      store_id: 70,
      user_id: 5,
    } as any);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const dto = {
    employee_id: 7,
    termination_date: '2026-06-30',
    termination_reason: 'without_just_cause',
  };
  const saved = (write: jest.Mock) => write.mock.calls[0][0].data;

  it('resta las vacaciones ya pagadas en nómina y solo esas', async () => {
    const { service, write, prisma } = build({
      novelties: [
        // 15 días hábiles (lunes a sábado, sin festivos)
        {
          date_start: day('2025-02-03'),
          date_end: day('2025-02-19'),
          days: '15',
          status: 'applied',
          payroll_run: { status: 'paid' },
        },
        // 21 días corridos = 18 hábiles: el domingo no gasta saldo
        {
          date_start: day('2024-02-05'),
          date_end: day('2024-02-25'),
          days: '21',
          status: 'applied',
          payroll_run: { status: 'paid' },
        },
        {
          date_start: day('2026-06-01'),
          date_end: null,
          days: '6',
          status: 'pending',
          payroll_run: null,
        },
      ],
    });
    await service.createAndCalculate(dto);
    const data = saved(write);
    // 63,75 causados − 33 = 30,75 días × 100.000
    expect(Number(data.vacation)).toBe(3_075_000);
    expect(data.calculation_detail.vacation_days_taken).toBe(33);
    expect(data.calculation_detail.vacation_days_taken_input).toBeNull();
    expect(data.calculation_detail.warnings.join(' ')).toContain(
      'todavía no están en una nómina aprobada',
    );
    expect(prisma.payroll_novelties.findMany.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ employee_id: 7, novelty_type: 'vacation' }),
    );
  });

  it('avisa cuando unas vacaciones ya pagadas terminan después del retiro', async () => {
    const novelties = [
      {
        date_start: day('2026-06-22'),
        date_end: day('2026-07-10'),
        days: '15',
        status: 'applied',
        payroll_run: { status: 'paid' },
      },
    ];
    const crossing = build({ novelties });
    await crossing.service.createAndCalculate(dto);
    const { calculation_detail } = saved(crossing.write);
    expect(calculation_detail.vacation_days_taken).toBe(15);
    expect(calculation_detail.warnings.join(' ')).toContain(
      'terminan después del retiro',
    );

    const typed = build({ novelties });
    await typed.service.createAndCalculate({ ...dto, vacation_days_taken: 7 });
    expect(
      saved(typed.write).calculation_detail.warnings.join(' '),
    ).not.toContain('terminan después del retiro');

    const on_time = build({
      novelties: [{ ...novelties[0], date_end: day('2026-06-30') }],
    });
    await on_time.service.createAndCalculate(dto);
    expect(
      saved(on_time.write).calculation_detail.warnings.join(' '),
    ).not.toContain('terminan después del retiro');
  });

  it.each([
    ['calculated', 0],
    ['draft', 0],
    ['cancelled', 0],
    ['approved', 15],
    ['accepted', 15],
  ])(
    'vacaciones en una nómina %s: resta %i días',
    async (run_status, expected) => {
      const { service, write } = build({
        novelties: [
          {
            date_start: day('2025-02-03'),
            date_end: null,
            days: '15',
            status: 'applied',
            payroll_run: { status: run_status },
          },
        ],
      });
      await service.createAndCalculate(dto);
      const { calculation_detail } = saved(write);
      expect(calculation_detail.vacation_days_taken).toBe(expected);
      expect(
        calculation_detail.warnings
          .join(' ')
          .includes('todavía no están en una nómina aprobada'),
      ).toBe(expected === 0);
    },
  );

  it('avisa si el empleado está en otra tienda, también con los días escritos', async () => {
    const auto = build({ other_store: { id: 3 } });
    await auto.service.createAndCalculate(dto);
    const auto_warnings = saved(auto.write).calculation_detail.warnings;
    expect(auto_warnings.join(' ')).toContain('asignado a otra tienda');
    expect(auto_warnings.join(' ')).toContain('comisiones');
    expect(auto_warnings.join(' ')).toContain('Las vacaciones registradas');
    expect(auto.other_store.mock.calls[0][0].where).toEqual({
      employee_id: 7,
      store_id: { not: 70 },
    });

    const typed = build({ other_store: { id: 3 } });
    await typed.service.createAndCalculate({ ...dto, vacation_days_taken: 7 });
    const typed_warnings = saved(typed.write).calculation_detail.warnings;
    expect(typed_warnings.join(' ')).toContain('asignado a otra tienda');
    expect(typed_warnings.join(' ')).not.toContain(
      'Las vacaciones registradas',
    );

    const single = build();
    await single.service.createAndCalculate(dto);
    expect(
      saved(single.write).calculation_detail.warnings.join(' '),
    ).not.toContain('otra tienda');
  });

  it('ningún aviso guardado manda cancelar: también se lee ya aprobada', async () => {
    const { service, write } = build({
      other_store: { id: 3 },
      novelties: [
        {
          date_start: day('2026-06-22'),
          date_end: day('2026-07-10'),
          days: '6',
          status: 'applied',
          payroll_run: { status: 'paid' },
        },
        {
          date_start: day('2026-06-01'),
          date_end: null,
          days: '6',
          status: 'pending',
          payroll_run: null,
        },
        {
          novelty_type: 'leave_unpaid',
          date_start: day('2026-03-02'),
          date_end: day('2026-03-06'),
          days: '5',
        },
      ],
    });
    await service.createAndCalculate(dto);
    const { warnings } = saved(write).calculation_detail;
    // Vacaciones sin aprobar, otra tienda, licencia, cruce, nóminas faltantes,
    // la prima de junio y el registro parcial de vacaciones.
    expect(warnings).toHaveLength(7);
    expect(warnings.join(' ')).not.toMatch(/cancela|recalcul/i);
  });

  it('avisa los días de licencia no remunerada sin cambiar los valores', async () => {
    const without = build();
    await without.service.createAndCalculate(dto);
    expect(
      saved(without.write).calculation_detail.warnings.join(' '),
    ).not.toContain('licencia no remunerada');

    const leave = build({
      novelties: [
        {
          novelty_type: 'leave_unpaid',
          date_start: day('2025-03-03'),
          date_end: day('2025-03-22'),
          days: '20',
        },
        // Termina después del retiro: solo cuentan 26 a 30 de junio.
        {
          novelty_type: 'leave_unpaid',
          date_start: day('2026-06-26'),
          date_end: day('2026-07-05'),
          days: '10',
        },
      ],
    });
    await leave.service.createAndCalculate({ ...dto, vacation_days_taken: 0 });
    const data = saved(leave.write);
    expect(data.calculation_detail.warnings.join(' ')).toContain(
      'Hay 25 días de licencia no remunerada',
    );
    expect(data.gross_settlement).toEqual(
      saved(without.write).gross_settlement,
    );
    expect(data.calculation_detail.vacation_days_taken).toBe(0);
  });

  it('los días de vacaciones escritos a mano mandan, también cuando son cero', async () => {
    const novelties = [
      {
        date_start: day('2025-02-03'),
        date_end: null,
        days: '15',
        status: 'applied',
        payroll_run: { status: 'paid' },
      },
    ];
    const typed = build({ novelties });
    await typed.service.createAndCalculate({ ...dto, vacation_days_taken: 45 });
    expect(Number(saved(typed.write).vacation)).toBe(1_875_000);

    const zero = build({ novelties });
    await zero.service.createAndCalculate({ ...dto, vacation_days_taken: 0 });
    expect(Number(saved(zero.write).vacation)).toBe(6_375_000);

    // Escribir cero ya es confirmar: solo el campo vacío pide revisarlo.
    const empty = build();
    await empty.service.createAndCalculate(dto);
    const asks = (write: jest.Mock) =>
      saved(write)
        .calculation_detail.warnings.join(' ')
        .includes('No hay vacaciones disfrutadas registradas');
    expect([asks(empty.write), asks(zero.write)]).toEqual([true, false]);
  });

  it('pasa el tipo de salario: el integral no recibe cesantías ni prima', async () => {
    const { service, write } = build({
      employee: { salary_type: 'integral', base_salary: '25000000.00' },
    });
    await service.createAndCalculate(dto);
    const data = saved(write);
    expect(Number(data.severance)).toBe(0);
    expect(Number(data.severance_interest)).toBe(0);
    expect(Number(data.bonus)).toBe(0);
    expect(Number(data.vacation)).toBeGreaterThan(0);
  });

  it('promedia con las nóminas aprobadas del último año', async () => {
    const { service, write, prisma } = build({
      employee: { hire_date: day('2026-01-01'), base_salary: '2000000.00' },
      items: [1, 2, 3, 4, 5, 6].map((month) => ({
        base_salary: '2000000.00',
        earnings: { commissions: 500_000, bonuses: [{ taxable: 100_000 }] },
        payroll_run: {
          period_start: new Date(Date.UTC(2026, month - 1, 1)),
          period_end: new Date(Date.UTC(2026, month, 0)),
        },
      })),
    });
    await service.createAndCalculate(dto);
    expect(Number(saved(write).severance)).toBe(1_424_547.5);
    expect(saved(write).calculation_detail.warnings.join(' ')).toContain(
      'incluye $600.000 pagados como bonificación',
    );
    expect(
      prisma.payroll_items.findMany.mock.calls[0][0].where.payroll_run.status,
    ).toEqual({ in: ['approved', 'sent', 'accepted', 'paid'] });
  });

  it('usa la fecha de fin de contrato enviada; sin ella, la de la ficha', async () => {
    const fixed = {
      contract_type: 'fixed_term',
      contract_end_date: day('2026-07-30'),
    };
    const sent = build({ employee: fixed });
    await sent.service.createAndCalculate({
      ...dto,
      contract_end_date: '2026-08-30',
    });
    expect(Number(saved(sent.write).indemnification)).toBe(6_000_000);

    const own = build({ employee: fixed });
    await own.service.createAndCalculate(dto);
    expect(Number(saved(own.write).indemnification)).toBe(3_000_000);
  });

  it('un retiro del 1 de enero usa las reglas de ese año', async () => {
    const { service, rules } = build();
    await service.createAndCalculate({
      ...dto,
      termination_date: '2026-01-01',
    });
    expect(rules.getRulesForYear).toHaveBeenCalledWith(2026, 70);
  });

  it('rechaza un retiro anterior al ingreso sin guardar nada', async () => {
    const hired = { employee: { hire_date: day('2026-06-30') } };
    const before = build(hired);
    await expect(
      before.service.createAndCalculate({
        ...dto,
        termination_date: '2026-06-29',
      }),
    ).rejects.toMatchObject({
      errorCode: 'SETTLEMENT_VALIDATE_002',
      message:
        'La fecha de terminación no puede ser anterior a la fecha de ingreso del empleado.',
    });
    expect(before.write).not.toHaveBeenCalled();

    // El mismo día sí es un día trabajado, aunque la ficha traiga hora.
    const same_day = build({
      employee: { hire_date: new Date('2026-06-30T12:00:00.000Z') },
    });
    await same_day.service.createAndCalculate(dto);
    expect(saved(same_day.write).days_worked).toBe(1);
  });

  it.each([
    ['ingreso corregido', { hire_date: day('2026-07-01') }, 0, '002'],
    ['días negativos guardados', {}, -5, '003'],
  ])(
    'recalcular también rechaza: %s',
    async (_name, fixed, pending_salary_days, code) => {
      const { service, write } = build({
        employee: fixed,
        settlement: {
          id: 80,
          status: 'calculated',
          employee_id: 7,
          store_id: 70,
          termination_date: day('2026-06-30'),
          termination_reason: 'voluntary_resignation',
          calculation_detail: { pending_salary_days },
        },
      });
      await expect(service.recalculate(80)).rejects.toMatchObject({
        errorCode: `SETTLEMENT_VALIDATE_${code}`,
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    [-1, 1],
    [0, 0],
    [2.5, 0],
    [undefined, 0],
  ])(
    'días de salario pendiente = %s: %i errores del servidor',
    async (pending_salary_days, count) => {
      const errors = await validate(
        plainToInstance(CreateSettlementDto, { ...dto, pending_salary_days }),
      );
      expect(errors).toHaveLength(count);
      if (count) {
        expect(errors[0].constraints?.min).toBe(
          'Los días de salario pendiente no pueden ser negativos.',
        );
      }
    },
  );

  it('recalcular conserva los días escritos al crear', async () => {
    const { service, write } = build({
      settlement: {
        id: 80,
        status: 'calculated',
        employee_id: 7,
        store_id: 70,
        termination_date: day('2026-06-30'),
        termination_reason: 'voluntary_resignation',
        calculation_detail: {
          pending_salary_days: 10,
          vacation_days_taken_input: 45,
        },
      },
    });
    await service.recalculate(80);
    const data = saved(write);
    expect(Number(data.vacation)).toBe(1_875_000);
    expect(data.calculation_detail.pending_salary_days).toBe(10);
    expect(data.calculation_detail.vacation_days_taken_input).toBe(45);
  });

  it('recalcular guarda el ingreso y el contrato de la ficha corregida', async () => {
    const { service, write } = build({
      employee: {
        hire_date: day('2026-01-01'),
        contract_type: 'fixed_term',
        contract_end_date: day('2026-07-30'),
      },
      settlement: {
        id: 80,
        status: 'calculated',
        employee_id: 7,
        store_id: 70,
        hire_date: day('2022-04-01'),
        contract_type: 'indefinite',
        termination_date: day('2026-06-30'),
        termination_reason: 'without_just_cause',
        calculation_detail: {},
      },
    });
    await service.recalculate(80);
    const data = saved(write);
    expect(data.hire_date).toEqual(day('2026-01-01'));
    expect(data.contract_type).toBe('fixed_term');
    expect(data.days_worked).toBe(180);
    expect(Number(data.indemnification)).toBe(3_000_000);
  });

  // Liquidación calculada con las reglas anteriores (sin auxilio en la base).
  const old_settlement = {
    id: 80,
    settlement_number: 'LIQ-2026-0001',
    organization_id: 1,
    store_id: 70,
    accounting_entity_id: 10,
    employee_id: 7,
    employee: { first_name: 'Ana', last_name: 'Prueba' },
    termination_date: day('2026-06-30'),
    termination_reason: 'without_just_cause',
    severance: '1500000.00',
    severance_interest: '90000.00',
    bonus: '1500000.00',
    vacation: '6375000.00',
    pending_salary: '0.00',
    indemnification: '11000000.00',
    health_deduction: '0.00',
    pension_deduction: '0.00',
    gross_settlement: '20465000.00',
    net_settlement: '20465000.00',
    calculation_detail: { pending_salary_days: 0 },
  };

  it.each(['approved', 'paid', 'cancelled'])(
    'una liquidación %s no se puede recalcular',
    async (status) => {
      const { service, write } = build({
        settlement: { ...old_settlement, status },
      });
      await expect(service.recalculate(80)).rejects.toMatchObject({
        errorCode: 'SETTLEMENT_STATUS_001',
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('no aprueba una liquidación con la fórmula anterior hasta recalcularla', async () => {
    const { service, write, events } = build({
      settlement: { ...old_settlement, status: 'calculated' },
    });
    await expect(service.approve(80)).rejects.toMatchObject({
      errorCode: 'SETTLEMENT_STATUS_002',
    });
    expect(write).not.toHaveBeenCalled();
    expect(events.emitAsync).not.toHaveBeenCalled();
  });

  it('pagar una aprobada antes del cambio usa sus valores guardados', async () => {
    const { service, write, events, prisma } = build({
      settlement: { ...old_settlement, status: 'approved' },
    });
    await service.pay(80);
    expect(saved(write)).toEqual({ status: 'paid' });
    expect(events.emitAsync).toHaveBeenCalledWith(
      'settlement.paid',
      expect.objectContaining({
        severance: 1_500_000,
        vacation: 6_375_000,
        indemnification: 11_000_000,
        gross_settlement: 20_465_000,
        net_settlement: 20_465_000,
      }),
    );
    expect(prisma.payroll_novelties.findMany).not.toHaveBeenCalled();
  });

  it('QUI-1419: con el mes del asiento cerrado, aprobar avisa y dice que no se registre dos veces', async () => {
    const h = build({
      settlement: {
        ...old_settlement,
        status: 'calculated',
        termination_date: day('2026-11-30'),
        calculation_detail: { calculation_version: SETTLEMENT_CALCULATION_VERSION },
      },
    });
    const { service, events, prisma } = h;
    closeMonth(h);
    // 9 p. m. del 31 de diciembre en Colombia.
    const approved_at = new Date('2027-01-01T02:00:00.000Z');
    jest.useFakeTimers().setSystemTime(approved_at);
    const approved: any = await service.approve(80);
    // La fecha del retiro no viaja: el asiento queda el día de la aprobación.
    expect(events.emitAsync).toHaveBeenCalledWith(
      'settlement.approved',
      expect.not.objectContaining({ termination_date: expect.anything() }),
    );
    expect(saved(h.write).approved_at).toEqual(approved_at);
    expect(approved.accounting_warnings).toEqual([
      expect.stringMatching(/quedó aprobada, pero diciembre de 2026 está cerrado.*quedaría dos veces/),
    ]);

    // Pagada en enero: avisa el mes de la aprobación que espera y guarda su propio día.
    prisma.payroll_settlements.findFirst.mockResolvedValue({
      ...old_settlement,
      status: 'approved',
    });
    jest.setSystemTime(new Date('2027-01-05T15:00:00.000Z'));
    const paid: any = await service.pay(80);
    expect(paid.accounting_warnings).toEqual([
      expect.stringMatching(/quedó pagada, pero diciembre de 2026 está cerrado/),
    ]);
    expect(
      h.tray.create.mock.calls.map(([{ data }]: any) => [
        data.source_type,
        data.event_payload.entry_date.toISOString().slice(0, 10),
      ]),
    ).toEqual([
      ['settlement.approved', '2026-12-31'],
      ['settlement.paid', '2027-01-05'],
    ]);
  });

  it('QUI-1419: cancelar una aprobada retira de la bandeja todos los asientos que esperaban', async () => {
    const { service, tray } = build({
      settlement: { ...old_settlement, organization_id: 1, status: 'approved' },
    });
    await service.cancel(80);
    expect(tray.updateMany).toHaveBeenCalledWith({
      where: {
        organization_id: 1,
        source_type: { in: ['settlement.approved', 'settlement.carried_out', 'settlement.carried_in'] },
        source_id: 80,
        resolved_at: null,
      },
      data: { resolved_at: expect.any(Date) },
    });
  });

  it.each([
    ['ordinario', {}, 58_122.17], // 249.095 ÷ 30 × 7
    ['integral', { salary_type: 'integral', base_salary: '25000000.00' }, 0],
  ])(
    'los asientos del %s cuadran con los valores nuevos',
    async (_n, extra, subsidy) => {
      const { service, write, events, prisma } = build({ employee: extra });
      await service.createAndCalculate({ ...dto, pending_salary_days: 7 });
      const created = {
        ...old_settlement,
        ...saved(write),
        status: 'calculated',
      };
      prisma.payroll_settlements.findFirst.mockResolvedValue(created);
      await service.approve(80);
      prisma.payroll_settlements.findFirst.mockResolvedValue({
        ...created,
        status: 'approved',
      });
      await service.pay(80);

      const payload = (name: string) =>
        events.emitAsync.mock.calls.find(([event]) => event === name)![1];
      const auto: any = Object.create(AutoEntryService.prototype);
      auto.store_tz_cache = new Map([[70, 'America/Bogota']]);
      // Organización que nunca cambió de modo: no hay libros anteriores (QUI-1451).
      auto.prisma = {
        withoutScope: () => ({
          fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(null) },
          accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
          accounting_entry_failures: { findMany: jest.fn().mockResolvedValue([]) },
        }),
      };
      auto.getProvisionAvailableBalance = jest.fn().mockResolvedValue(500_000);
      auto.resolveAccountLine = jest.fn(
        async (
          _o: number,
          key: string,
          _d: string,
          debit: number,
          credit: number,
        ) => ({
          key,
          debit,
          credit,
        }),
      );
      auto.createAutoEntry = jest.fn(async (entry: any) => entry);

      const accrual = await auto.onSettlementApproved(
        payload('settlement.approved'),
      );
      const debit = (key: string) =>
        accrual.lines.find((line: any) => line.key === key)?.debit ?? 0;
      expect(debit('payroll.approved.transport_subsidy')).toBe(subsidy);
      expect(debit('settlement.approved.pending_salary')).toBeCloseTo(
        Number(created.pending_salary) - subsidy,
        2,
      );

      for (const entry of [
        accrual,
        await auto.onSettlementPaid(payload('settlement.paid')),
      ]) {
        const sum = (side: 'debit' | 'credit') =>
          entry.lines.reduce(
            (total: number, line: any) => total + line[side],
            0,
          );
        expect(sum('debit')).toBeGreaterThan(0);
        expect(sum('debit')).toBeCloseTo(sum('credit'), 2);
        expect(sum('debit')).toBeCloseTo(Number(created.gross_settlement), 2);
      }
    },
  );
});

/** QUI-1454 — retiro el 28 de noviembre, aprobado el 5 de diciembre. */
describe('SettlementFlowService — en qué mes queda el gasto (QUI-1454)', () => {
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
  const settlement = {
    id: 80,
    settlement_number: 'LIQ-2026-0002',
    organization_id: 1,
    store_id: 70,
    accounting_entity_id: 10 as number | null,
    employee_id: 7,
    employee: { first_name: 'Ana', last_name: 'Prueba' },
    status: 'calculated',
    termination_date: day('2026-11-28'),
    termination_reason: 'voluntary_resignation',
    severance: '1500000.00',
    net_settlement: '1500000.00',
    calculation_detail: { calculation_version: SETTLEMENT_CALCULATION_VERSION },
  };

  const build = (
    options: {
      closed?: { id: number; name: string; start_date: Date; end_date: Date }[];
      locked_years?: number[];
      settlement?: Partial<typeof settlement>;
      books?: number | null;
    } = {},
  ) => {
    const covers = ({ where }: any) =>
      (options.closed ?? []).filter(
        (period) =>
          period.start_date <= where.start_date.lte &&
          period.end_date >= where.end_date.gte,
      );
    const locked = ({ where }: any) =>
      (options.locked_years ?? [])
        .filter((year) => (where.period_year.in ?? [where.period_year]).includes(year))
        .map((period_year) => ({ id: 1, period_year }));
    const periods = {
      findFirst: jest.fn(async (query: any) => covers(query)[0] ?? null),
      findMany: jest.fn(async (query: any) => covers(query)),
    };
    const update = jest.fn(async ({ data }: any) => ({ ...settlement, ...data }));
    const prisma: any = {
      withoutScope: () => ({
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: {},
            stores: { timezone: 'America/Bogota' },
          }),
        },
        fiscal_periods: periods,
        fiscal_close_sessions: {
          findFirst: jest.fn(async (query: any) => locked(query)[0] ?? null),
          findMany: jest.fn(async (query: any) => locked(query)),
        },
        // QUI-1419: la bandeja que se consulta después de aprobar.
        accounting_entry_failures: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
      payroll_settlements: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...settlement, ...options.settlement }),
        update,
      },
    };
    const emitted: Record<string, any> = {};
    const emit = (event: string, payload: any) => {
      emitted[event] = payload;
      return [];
    };
    const service = new SettlementFlowService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      { emit, emitAsync: async (e: string, p: any) => emit(e, p) } as any,
      {
        getFiscalScope: jest.fn().mockResolvedValue('STORE'),
        findFiscalAccountingEntityId: jest
          .fn()
          .mockResolvedValue(options.books ?? null),
      } as any,
    );
    return { service, update, emitted, periods };
  };

  const november = {
    id: 11,
    name: '2026-11',
    start_date: day('2026-11-01'),
    end_date: new Date('2026-11-30T23:59:59.999Z'),
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 1,
      store_id: 70,
      user_id: 5,
    } as any);
    // 9 p. m. del 5 de diciembre en Colombia: en UTC ya es 6.
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(new Date('2026-12-06T02:00:00.000Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    [{ expense_month: 'termination' }, '2026-11-28'],
    [{ expense_month: 'approval', expense_date: '2026-12-05' }, '2026-12-05'],
    [{ expense_month: 'custom', expense_date: '2026-12-01' }, '2026-12-01'],
  ])('guarda y contabiliza lo elegido: %j', async (dto, expected) => {
    const { service, update, emitted } = build();
    await service.approve(80, dto as ApproveSettlementDto);
    const { where, data } = update.mock.calls[0][0];
    expect(where).toEqual({ id: 80, status: 'calculated' });
    expect(data).toMatchObject({
      status: 'approved',
      approved_by_user_id: 5,
      expense_month: dto.expense_month,
      expense_date: day(expected),
    });
    expect(emitted['settlement.approved']).toMatchObject({
      expense_date: day(expected),
      severance: 1_500_000,
    });
  });

  it('sin elección no guarda ni manda fecha: el gasto queda como siempre', async () => {
    const { service, update, emitted, periods } = build({ closed: [november] });
    await service.approve(80, { notes: 'Revisada' });
    expect(update.mock.calls[0][0].data).not.toHaveProperty('expense_month');
    expect(emitted['settlement.approved'].expense_date).toBeUndefined();
    expect(periods.findFirst).not.toHaveBeenCalled();
  });

  it('el pago no lleva la fecha del gasto', async () => {
    const { service, emitted } = build({ settlement: { status: 'approved' } });
    (service as any).prisma.$transaction = async (run: any) =>
      run({
        payroll_settlements: { update: jest.fn().mockResolvedValue(settlement) },
        employees: { update: jest.fn() },
      });
    await service.pay(80);
    expect(emitted['settlement.paid']).not.toHaveProperty('expense_date');
  });

  it.each([
    ['antes del retiro', { expense_month: 'custom', expense_date: '2026-11-27' }, '004'],
    ['después de hoy', { expense_month: 'custom', expense_date: '2026-12-06' }, '004'],
    ['otra fecha sin decir cuál', { expense_month: 'custom' }, '005'],
    ['una fecha sin opción', { expense_date: '2026-12-01' }, '005'],
    ['cambió el día mientras decidía', { expense_month: 'approval', expense_date: '2026-12-04' }, '005'],
  ])('no aprueba: %s', async (_name, dto, code) => {
    const { service, update, emitted } = build();
    await expect(
      service.approve(80, dto as ApproveSettlementDto),
    ).rejects.toMatchObject({ errorCode: `SETTLEMENT_VALIDATE_${code}` });
    expect(update).not.toHaveBeenCalled();
    expect(emitted).toEqual({});
  });

  it.each([
    ['el mes', { closed: [november] }],
    ['el año', { locked_years: [2026] }],
    ['el mes, con los libros de la tienda', {
      closed: [november],
      settlement: { accounting_entity_id: null },
      books: 10,
    }],
  ])('con %s cerrado no aprueba nada', async (_name, options) => {
    const { service, update, emitted } = build(options);
    await expect(
      service.approve(80, { expense_month: 'termination' }),
    ).rejects.toMatchObject({ errorCode: 'SETTLEMENT_VALIDATE_006' });
    expect(update).not.toHaveBeenCalled();
    expect(emitted).toEqual({});
  });

  it('dos aprobaciones a la vez: la segunda no cambia la fecha ni contabiliza', async () => {
    const { service, update, emitted } = build();
    update.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2025' }));
    await expect(
      service.approve(80, { expense_month: 'termination' }),
    ).rejects.toMatchObject({ errorCode: 'SETTLEMENT_STATUS_001' });
    expect(emitted).toEqual({});
  });

  it('ofrece las fechas del retiro y de hoy, con los meses cerrados', async () => {
    const { service, periods } = build({ closed: [november] });
    await expect(service.getExpenseDateOptions(80)).resolves.toEqual({
      termination_date: '2026-11-28',
      termination_available: true,
      today: '2026-12-05',
      closed_months: [
        { id: 11, name: '2026-11', start_date: '2026-11-01', end_date: '2026-11-30' },
      ],
      locked_years: [],
    });
    // Solo los libros de esta tienda (o los meses sin entidad de su organización).
    expect(periods.findMany.mock.calls[0][0].where).toMatchObject({
      organization_id: 1,
      OR: [{ accounting_entity_id: 10 }, { accounting_entity_id: null }],
    });
  });

  it('con un retiro futuro solo se puede dejar en el mes en que se aprueba', async () => {
    const { service, emitted } = build({
      settlement: { termination_date: day('2026-12-15') },
    });
    await expect(service.getExpenseDateOptions(80)).resolves.toMatchObject({
      termination_available: false,
    });
    await expect(
      service.approve(80, { expense_month: 'termination' }),
    ).rejects.toMatchObject({ errorCode: 'SETTLEMENT_VALIDATE_004' });
    await service.approve(80, { expense_month: 'approval' });
    expect(emitted['settlement.approved'].expense_date).toEqual(day('2026-12-05'));
  });

  it('el servidor rechaza opciones o fechas mal escritas', async () => {
    const fails = async (body: object) =>
      (await validate(plainToInstance(ApproveSettlementDto, body))).length > 0;
    expect(await fails({ expense_month: 'custom', expense_date: '2026-12-01' })).toBe(false);
    expect(await fails({})).toBe(false);
    expect(await fails({ expense_month: 'enero' })).toBe(true);
    expect(await fails({ expense_month: 'custom', expense_date: '2026-02-30' })).toBe(true);
    expect(await fails({ expense_month: 'custom', expense_date: '2026-12-01T10:00:00Z' })).toBe(true);
  });
});

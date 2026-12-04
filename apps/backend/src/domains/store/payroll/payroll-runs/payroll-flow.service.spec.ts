import { RequestContextService } from '../../../../common/context/request-context.service';
import { PayrollFlowService } from './payroll-flow.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

// Flujos P1.3: no flow governs operations in these unit doubles.
jest.mock('../../workflows/gates/approval-gate', () => ({
  ...jest.requireActual('../../workflows/gates/approval-gate'),
  operationIsGoverned: jest.fn(async () => false),
}));

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

describe('PayrollFlowService fiscal accounting gate', () => {
  const runFixture = (overrides: any = {}) => ({
    id: 50,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    payroll_number: 'NOM-2026-0001',
    status: 'approved',
    period_start: new Date('2026-04-01T00:00:00Z'),
    period_end: new Date('2026-04-30T00:00:00Z'),
    total_earnings: 1000,
    total_employer_costs: 200,
    total_deductions: 100,
    total_net_pay: 900,
    health_deduction: 40,
    pension_deduction: 40,
    approved_by_user_id: 9,
    payroll_items: [
      {
        id: 500,
        employee_id: 700,
        base_salary: 1000,
        worked_days: 30,
        earnings: { total: 1000 },
        deductions: { total: 100 },
        employer_costs: { total: 200 },
        net_pay: 900,
        total_earnings: 1000,
        total_employer_costs: 200,
        employee: {
          id: 700,
          employee_code: 'E-1',
          document_type: 'CC',
          document_number: '123',
          first_name: 'Ada',
          last_name: 'Lovelace',
          cost_center: 'administrative',
        },
      },
    ],
    ...overrides,
  });

  const createService = (
    run: any,
    providerResponse: any = null,
    planEmissionGate?: any,
    // FQ3 r1 · P1-2: active DIAN payroll enablement of the run's entity.
    payrollEnablement: any = { id: 1 },
  ) => {
    const dianConfigurations = {
      findFirst: jest.fn().mockResolvedValue(payrollEnablement),
    };
    const prisma: any = {
      withoutScope: () => ({ dian_configurations: dianConfigurations }),
      // Flujos P1.1: approve/pay write the state and the event in a transaction.
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      payroll_runs: {
        findFirst: jest.fn().mockResolvedValue(run),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            ...run,
            ...data,
          }),
        ),
      },
      payroll_items: {
        update: jest.fn().mockResolvedValue({}),
      },
      withholding_concepts: {
        findFirst: jest.fn().mockResolvedValue({
          id: 33,
          code: 'RTE_SALARIOS',
          name: 'Salarios y pagos laborales',
          rate: 0.01,
        }),
      },
      uvt_values: {
        findFirst: jest.fn().mockResolvedValue({ value_cop: 49799 }),
      },
      withholding_calculations: {
        create: jest.fn().mockResolvedValue({ id: 900 }),
      },
    };
    // `payroll.approved` is awaited (emitAsync) so the accrual exists before
    // approve answers; the other events stay fire-and-forget (emit).
    const eventEmitter = {
      emit: jest.fn(),
      emitAsync: jest.fn().mockResolvedValue([]),
    };
    const payrollProvider = {
      sendPayroll: jest.fn().mockResolvedValue(
        providerResponse ?? {
          success: true,
          cune: 'cune-1',
          message: 'accepted',
          raw_response: {
            results: [
              {
                employee_document: '123',
                success: true,
                cune: 'cune-employee-1',
              },
            ],
          },
        },
      ),
    };
    const dianProvider = {
      sendPayroll: jest.fn(),
      checkStatus: jest.fn(),
    };

    return {
      service: new PayrollFlowService(
        prisma as any,
        {} as any,
        {} as any,
        eventEmitter as any,
        payrollProvider as any,
        dianProvider as any,
        undefined,
        planEmissionGate,
      ),
      prisma,
      eventEmitter,
      payrollProvider,
      dianProvider,
      dianConfigurations,
    };
  };

  it('does not create fiscal accounting entries when payroll is only approved internally', async () => {
    const run = runFixture({ status: 'calculated' });
    const { service, eventEmitter } = createService(run);

    await RequestContextService.run(
      {
        user_id: 9,
        organization_id: 1,
        store_id: 2,
        is_owner: false,
        is_super_admin: false,
      },
      () => service.approve(run.id),
    );

    expect(eventEmitter.emitAsync).not.toHaveBeenCalledWith(
      'payroll.approved',
      expect.anything(),
    );
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'payroll.dian_accepted',
      expect.anything(),
    );
  });

  it('emits fiscal accounting only after DIAN/provider acceptance', async () => {
    const run = runFixture();
    const { service, eventEmitter } = createService(run);

    await RequestContextService.run(
      {
        user_id: 9,
        organization_id: 1,
        store_id: 2,
        is_owner: false,
        is_super_admin: false,
      },
      () => service.send(run.id),
    );

    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'payroll.dian_accepted',
      expect.objectContaining({
        payroll_run_id: 50,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        approved_by: 9,
      }),
    );
  });

  describe('P-FQ3.1: accrual on approval for stores that do not transmit', () => {
    const ctx = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };
    const withRetention = (overrides: any = {}) => {
      const base = runFixture(overrides);
      base.payroll_items = [
        {
          ...base.payroll_items[0],
          earnings: { total: 1000, base_salary: 1000 },
          deductions: { total: 100, retention: 25 },
        },
      ];
      return base;
    };
    const blockedGate = () => ({
      assertIncludes: jest.fn().mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
          'Tu plan no incluye la nómina electrónica.',
          { module: 'payroll', reason: 'emission' },
        ),
      ),
    });

    it('approve books the accrual once (expense + withholding) when the plan cannot transmit', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, eventEmitter, prisma } = createService(
        run,
        null,
        blockedGate(),
      );

      await RequestContextService.run(ctx, () => service.approve(run.id));

      const accrual = eventEmitter.emitAsync.mock.calls.filter(
        ([name]: [string]) => name === 'payroll.approved',
      );
      expect(accrual).toHaveLength(1);
      expect(accrual[0][1]).toEqual(
        expect.objectContaining({
          payroll_run_id: 50,
          organization_id: 1,
          store_id: 2,
          total_retention: 25,
          approved_by: 9,
        }),
      );
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'payroll.dian_accepted',
        expect.anything(),
      );
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      // The run remembers its withholdings so a later DIAN acceptance skips them.
      expect(prisma.payroll_runs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            applied_rules: expect.objectContaining({ withholdings_booked: true }),
          },
        }),
      );
    });

    it('a store that transmits keeps today behaviour: approve books nothing', async () => {
      const run = withRetention({ status: 'calculated' });
      const gate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
      const { service, eventEmitter, prisma } = createService(run, null, gate);

      await RequestContextService.run(ctx, () => service.approve(run.id));

      expect(eventEmitter.emitAsync).not.toHaveBeenCalledWith(
        'payroll.approved',
        expect.anything(),
      );
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('a gate failure other than the plan denial does not book the accrual', async () => {
      const run = withRetention({ status: 'calculated' });
      const gate = { assertIncludes: jest.fn().mockRejectedValue(new Error('boom')) };
      const { service, eventEmitter } = createService(run, null, gate);

      await RequestContextService.run(ctx, () => service.approve(run.id));

      expect(eventEmitter.emitAsync).not.toHaveBeenCalledWith(
        'payroll.approved',
        expect.anything(),
      );
    });

    it('«Marcar pagada» from approved records only the payment event, no second accrual', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: 321 });
      const { service, eventEmitter } = createService(run, null, blockedGate());

      const paid = await RequestContextService.run(ctx, () => service.pay(run.id));

      expect(paid.status).toBe('paid');
      const names = eventEmitter.emit.mock.calls.map(([n]: [string]) => n);
      expect(names).toEqual(['payroll.paid']);
    });

    it('a later DIAN acceptance of an already accrued run creates no second accrual or withholding', async () => {
      const run = withRetention({
        status: 'approved',
        accounting_entry_id: 321,
        applied_rules: { withholdings_booked: true },
      });
      const { service, eventEmitter, prisma } = createService(run);

      await RequestContextService.run(ctx, () => service.send(run.id));

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'payroll.dian_accepted',
        expect.anything(),
      );
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('a transmitting store paid before DIAN still books its withholding on acceptance, without a second accrual', async () => {
      // Pay before transmitting sets accounting_entry_id (payroll.paid accrual)
      // but no withholdings were persisted: the acceptance must persist them.
      // (send() exercises the same acceptance path as sendToDian()).
      const run = withRetention({ status: 'approved', accounting_entry_id: 321 });
      const { service, eventEmitter, prisma } = createService(run);

      await RequestContextService.run(ctx, () => service.send(run.id));

      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'payroll.dian_accepted',
        expect.anything(),
      );
    });

    it('withholdings persisted on approval are not repeated even if the accrual entry is missing', async () => {
      const run = withRetention({
        status: 'approved',
        accounting_entry_id: null,
        applied_rules: { withholdings_booked: true },
      });
      const { service, prisma } = createService(run);

      await RequestContextService.run(ctx, () => service.send(run.id));

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('an approved run already booked in accounting cannot be cancelled', async () => {
      const run = withRetention({
        status: 'approved',
        accounting_entry_id: 321,
        applied_rules: { withholdings_booked: true },
      });
      const { service, prisma } = createService(run);

      await expect(
        RequestContextService.run(ctx, () => service.cancel(run.id)),
      ).rejects.toThrow(/no se puede cancelar/);
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
    });

    it('a transmitting store without prior accrual still emits dian_accepted once with its withholding', async () => {
      const run = withRetention({ status: 'approved' });
      const { service, eventEmitter, prisma } = createService(run);

      await RequestContextService.run(ctx, () => service.send(run.id));

      const accepted = eventEmitter.emit.mock.calls.filter(
        ([name]: [string]) => name === 'payroll.dian_accepted',
      );
      expect(accepted).toHaveLength(1);
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('FQ3 r1: «no transmite» = plan bloqueado || habilitación inactiva', () => {
    const ctx = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };
    const withRetention = (overrides: any = {}) => {
      const base = runFixture(overrides);
      base.payroll_items = [
        {
          ...base.payroll_items[0],
          earnings: { total: 1000, base_salary: 1000 },
          deductions: { total: 100, retention: 25 },
        },
      ];
      return base;
    };
    const fullPlan = () => ({
      assertIncludes: jest.fn().mockResolvedValue(undefined),
    });
    const blockedPlan = () => ({
      assertIncludes: jest.fn().mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
          'Tu plan no incluye la nómina electrónica.',
        ),
      ),
    });

    it('P1-2: plan completo SIN habilitación de nómina → no transmite: aprobar registra gasto y retención, can_transmit=false', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, eventEmitter, prisma, dianConfigurations } =
        createService(run, null, fullPlan(), null);

      const approved: any = await RequestContextService.run(ctx, () =>
        service.approve(run.id),
      );

      expect(approved.can_transmit).toBe(false);
      expect(
        eventEmitter.emitAsync.mock.calls.filter(
          ([name]: [string]) => name === 'payroll.approved',
        ),
      ).toHaveLength(1);
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      // The enablement is read for the run's own fiscal entity and payroll.
      expect(dianConfigurations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: 1,
            accounting_entity_id: 77,
            configuration_type: 'payroll',
          }),
        }),
      );
    });

    it('P1-2: plan bloqueado (aunque haya habilitación) → no transmite: can_transmit=false y registra al aprobar', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, eventEmitter } = createService(
        run,
        null,
        blockedPlan(),
        { id: 1 },
      );

      const approved: any = await RequestContextService.run(ctx, () =>
        service.approve(run.id),
      );

      expect(approved.can_transmit).toBe(false);
      expect(eventEmitter.emitAsync).toHaveBeenCalledWith(
        'payroll.approved',
        expect.objectContaining({ payroll_run_id: 50, total_retention: 25 }),
      );
    });

    it('P1-2: plan completo Y habilitación activa → transmite: can_transmit=true y aprobar no registra nada', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, eventEmitter, prisma } = createService(
        run,
        null,
        fullPlan(),
        { id: 1 },
      );

      const approved: any = await RequestContextService.run(ctx, () =>
        service.approve(run.id),
      );

      expect(approved.can_transmit).toBe(true);
      expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('P1-2: la respuesta del detalle trae el mismo criterio que el backend', async () => {
      const run = withRetention({ status: 'approved' });
      const noEnablement = createService(run, null, fullPlan(), null);
      const enabled = createService(run, null, fullPlan(), { id: 1 });

      await expect(noEnablement.service.withTransmission(run)).resolves.toEqual(
        expect.objectContaining({ id: 50, can_transmit: false }),
      );
      await expect(enabled.service.withTransmission(run)).resolves.toEqual(
        expect.objectContaining({ id: 50, can_transmit: true }),
      );
    });

    it('P1-1: aprobar NO responde hasta que el asiento de causación terminó', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, eventEmitter } = createService(run, null, blockedPlan());
      let finishAccrual: () => void = () => undefined;
      eventEmitter.emitAsync.mockImplementation(
        () => new Promise<void>((resolve) => (finishAccrual = resolve)),
      );

      let answered = false;
      const approving = RequestContextService.run(ctx, () =>
        service.approve(run.id),
      ).then(() => (answered = true));
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(eventEmitter.emitAsync).toHaveBeenCalledWith(
        'payroll.approved',
        expect.anything(),
      );
      expect(answered).toBe(false);

      finishAccrual();
      await approving;
      expect(answered).toBe(true);
    });

    it('P2-1: si la retención no se registra al aprobar, la respuesta lo avisa', async () => {
      const run = withRetention({ status: 'calculated' });
      const { service, prisma } = createService(run, null, blockedPlan());
      prisma.withholding_concepts.findFirst.mockResolvedValue(null);

      const approved: any = await RequestContextService.run(ctx, () =>
        service.approve(run.id),
      );

      expect(approved.accounting_warnings).toEqual([
        expect.stringContaining('no llegó a la declaración de retenciones'),
      ]);
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('P2-1: «Marcar pagada» reintenta la retención que la aprobación no registró, una sola vez', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: 321 });
      const { service, prisma } = createService(run, null, blockedPlan());

      const paid: any = await RequestContextService.run(ctx, () =>
        service.pay(run.id),
      );

      expect(paid.status).toBe('paid');
      expect(paid.accounting_warnings).toBeUndefined();
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(prisma.payroll_runs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            applied_rules: expect.objectContaining({ withholdings_booked: true }),
          },
        }),
      );
    });

    it('P2-1: «Marcar pagada» con la retención ya registrada no la repite', async () => {
      const run = withRetention({
        status: 'approved',
        accounting_entry_id: 321,
        applied_rules: { withholdings_booked: true },
      });
      const { service, prisma } = createService(run, null, blockedPlan());

      await RequestContextService.run(ctx, () => service.pay(run.id));

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('P2-1: si el reintento al pagar también falla, la nómina queda pagada y la respuesta lo avisa', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: 321 });
      const { service, prisma } = createService(run, null, blockedPlan());
      prisma.withholding_concepts.findFirst.mockResolvedValue(null);

      const paid: any = await RequestContextService.run(ctx, () =>
        service.pay(run.id),
      );

      expect(paid.status).toBe('paid');
      expect(paid.accounting_warnings).toEqual([
        expect.stringContaining('sigue sin llegar a la declaración'),
      ]);
    });

    it('una tienda que transmite no reintenta retenciones al pagar (las registra la aceptación DIAN)', async () => {
      const run = withRetention({ status: 'accepted', dian_status: 'accepted' });
      const { service, prisma } = createService(run, null, fullPlan(), { id: 1 });

      await RequestContextService.run(ctx, () => service.pay(run.id));

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });
  });

  describe('TQ3.6: user-facing text and KPI', () => {
    const ctx = { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false };

    it('a forbidden transition explains itself in Spanish, without raw statuses or ids', async () => {
      const run = runFixture({ status: 'paid' });
      const { service } = createService(run);
      await expect(
        RequestContextService.run(ctx, () => service.approve(run.id)),
      ).rejects.toMatchObject({
        errorCode: 'PAYROLL_STATUS_001',
        response: {
          message: expect.stringContaining('La nómina está «Pagada» y no puede pasar a «Aprobada»'),
        },
      });
    });

    it('«Salario promedio» is the latest period net pay over the employees paid, not the accumulated net', async () => {
      const run = runFixture();
      const { service, prisma } = createService(run);
      prisma.payroll_runs.findFirst = jest.fn().mockResolvedValue({
        period_start: new Date('2026-04-01'),
        period_end: new Date('2026-04-30'),
      });
      prisma.payroll_runs.findMany = jest.fn().mockResolvedValue([
        { total_net_pay: 3000000, _count: { payroll_items: 2 } },
        { total_net_pay: 1000000, _count: { payroll_items: 1 } },
      ]);
      const result = await service.getLatestPeriodAverageSalary();
      expect(result.avg_salary).toBe(1333333);
      expect(prisma.payroll_runs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ period_end: new Date('2026-04-30') }),
        }),
      );
    });

    it('without runs the average is 0', async () => {
      const { service, prisma } = createService(runFixture());
      prisma.payroll_runs.findFirst = jest.fn().mockResolvedValue(null);
      expect(await service.getLatestPeriodAverageSalary()).toEqual({
        avg_salary: 0,
        period_start: null,
        period_end: null,
      });
    });
  });

  /** The real 403 the plan emission gate throws (QUI-680 review P3-2). */
  const planDenied = () =>
    new VendixHttpException(
      ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
      'Tu plan Emprendedor no incluye la nómina electrónica.',
      { module: 'payroll', reason: 'emission' },
    );

  it('QUI-680: a plan without electronic payroll stops send before transmitting or changing state', async () => {
    const run = runFixture();
    const planError = planDenied();
    const planEmissionGate = {
      assertIncludes: jest.fn().mockRejectedValue(planError),
    };
    const { service, prisma, payrollProvider } = createService(
      run,
      null,
      planEmissionGate,
    );

    await expect(
      RequestContextService.run(
        {
          user_id: 9,
          organization_id: 1,
          store_id: 2,
          is_owner: false,
          is_super_admin: false,
        },
        () => service.send(run.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith('payroll', {
      organization_id: 1,
      store_id: 2,
    });
    expect(payrollProvider.sendPayroll).not.toHaveBeenCalled();
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
  });

  it('QUI-680: a plan without electronic payroll stops sendToDian before the DIAN provider', async () => {
    const run = runFixture({ status: 'paid' });
    const planError = planDenied();
    const planEmissionGate = {
      assertIncludes: jest.fn().mockRejectedValue(planError),
    };
    const { service, prisma, dianProvider } = createService(
      run,
      null,
      planEmissionGate,
    );

    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () => service.sendToDian(run.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith('payroll', {
      organization_id: 1,
      store_id: 2,
    });
    expect(dianProvider.sendPayroll).not.toHaveBeenCalled();
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
  });

  it('QUI-680: an organization payroll run (no store) is judged by the organization plan, not the session store', async () => {
    const run = runFixture({ store_id: null });
    const planError = planDenied();
    const planEmissionGate = {
      assertIncludes: jest.fn().mockRejectedValue(planError),
    };
    const { service } = createService(run, null, planEmissionGate);

    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () => service.send(run.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith('payroll', {
      organization_id: 1,
      store_id: null,
    });
  });

  it('QUI-680: a plan without electronic payroll stops sendAdjustment before the provider', async () => {
    const run = runFixture({ status: 'accepted' });
    const planEmissionGate = {
      assertIncludes: jest.fn().mockRejectedValue(planDenied()),
    };
    const { service, prisma, payrollProvider, dianProvider } = createService(
      run,
      null,
      planEmissionGate,
    );

    const error = await RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      () =>
        service.sendAdjustment(run.id, 600, {
          cune: 'cune-prev',
          document_number: 'NE-1',
          generation_date: '2026-11-30',
          adjustment_type: '1',
        }),
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(403);
    expect(error).toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });
    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith('payroll', {
      organization_id: 1,
      store_id: 2,
    });
    expect(payrollProvider.sendPayroll).not.toHaveBeenCalled();
    expect(dianProvider.sendPayroll).not.toHaveBeenCalled();
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
    expect(prisma.payroll_items.update).not.toHaveBeenCalled();
  });

  describe('labor withholding persistence on DIAN acceptance', () => {
    const requestContext = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };

    const twoItemsRun = (overrides: any = {}) =>
      runFixture({
        payroll_items: [
          {
            id: 500,
            employee_id: 700,
            base_salary: 5200000,
            worked_days: 30,
            earnings: { base_salary: 5200000, transport_subsidy: 0, total: 5200000 },
            deductions: {
              health: 208000,
              pension: 208000,
              retention: 52000,
              advance_deduction: 0,
              total: 468000,
            },
            employer_costs: { total: 1000000 },
            net_pay: 4732000,
            total_earnings: 5200000,
            total_employer_costs: 1000000,
            employee: {
              id: 700,
              employee_code: 'E-1',
              document_type: 'CC',
              document_number: '123',
              first_name: 'Ada',
              last_name: 'Lovelace',
              cost_center: 'administrative',
            },
          },
          {
            id: 501,
            employee_id: 701,
            base_salary: 1300000,
            worked_days: 30,
            earnings: { base_salary: 1300000, transport_subsidy: 162000, total: 1462000 },
            deductions: {
              health: 52000,
              pension: 52000,
              retention: 0,
              advance_deduction: 0,
              total: 104000,
            },
            employer_costs: { total: 280000 },
            net_pay: 1358000,
            total_earnings: 1462000,
            total_employer_costs: 280000,
            employee: {
              id: 701,
              employee_code: 'E-2',
              document_type: 'CC',
              document_number: '456',
              first_name: 'Grace',
              last_name: 'Hopper',
              cost_center: 'administrative',
            },
          },
        ],
        ...overrides,
      });

    const providerOk = {
      success: true,
      cune: 'cune-1',
      message: 'accepted',
      raw_response: {
        results: [
          { employee_document: '123', success: true, cune: 'cune-1' },
          { employee_document: '456', success: true, cune: 'cune-2' },
        ],
      },
    };

    it('creates exactly one withholding_calculation for the item with retention > 0', async () => {
      const run = twoItemsRun();
      const { service, prisma } = createService(run, providerOk);

      await RequestContextService.run(requestContext, () =>
        service.send(run.id),
      );

      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      const args = prisma.withholding_calculations.create.mock.calls[0][0];
      expect(args.data).toMatchObject({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        invoice_id: null,
        supplier_id: null,
        customer_id: null,
        concept_id: 33,
        role: 'practiced',
        counterparty_type: 'employee',
        withholding_type: 'retefuente',
        year: 2026,
      });
      expect(Number(args.data.base_amount)).toBe(5200000);
      expect(Number(args.data.withholding_amount)).toBe(52000);
      expect(Number(args.data.withholding_rate)).toBe(0.01);
      expect(Number(args.data.uvt_value_used)).toBe(49799);
    });

    it('uses base_depurada and marginal_rate when the art. 383 retention_details exist', async () => {
      const retention_details = {
        retention: 365600,
        base_depurada: 6900000,
        base_uvt: 131.74,
        exempt_amount: 2300000,
        marginal_rate: 0.19,
        uvt_value: 52374,
        method: 'art383_proc1',
      };
      const run = twoItemsRun();
      run.payroll_items[0].earnings = {
        base_salary: 10000000,
        transport_subsidy: 0,
        total: 10000000,
      };
      run.payroll_items[0].deductions = {
        health: 400000,
        pension: 400000,
        retention: 365600,
        advance_deduction: 0,
        total: 1165600,
        retention_details,
      };
      const { service, prisma } = createService(run, providerOk);

      await RequestContextService.run(requestContext, () =>
        service.send(run.id),
      );

      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      const args = prisma.withholding_calculations.create.mock.calls[0][0];
      expect(Number(args.data.base_amount)).toBe(6900000);
      expect(Number(args.data.withholding_rate)).toBe(0.19);
      expect(Number(args.data.withholding_amount)).toBe(365600);
    });

    it('skips creation when the run was already DIAN-accepted (re-emission guard)', async () => {
      // Realistic duplicate path: send() already set dian_status='accepted',
      // a later getDianStatus poll transitions sent -> accepted again.
      const run = twoItemsRun({
        status: 'sent',
        dian_status: 'accepted',
        cune: 'cune-1',
      });
      const { service, prisma } = createService(run);
      (service as any).dian_payroll_provider.checkStatus = jest
        .fn()
        .mockResolvedValue({ status: 'accepted' });

      await RequestContextService.run(requestContext, () =>
        service.getDianStatus(run.id),
      );

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('does not fail the acceptance when the labor concept is missing', async () => {
      const run = twoItemsRun();
      const { service, prisma, eventEmitter } = createService(run, providerOk);
      prisma.withholding_concepts.findFirst.mockResolvedValue(null);

      await RequestContextService.run(requestContext, () =>
        service.send(run.id),
      );

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      // Acceptance flow still completes and emits accounting event
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'payroll.dian_accepted',
        expect.objectContaining({ payroll_run_id: 50 }),
      );
    });
  });
});

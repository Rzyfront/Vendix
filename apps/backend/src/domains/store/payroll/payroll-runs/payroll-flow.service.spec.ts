import { RequestContextService } from '../../../../common/context/request-context.service';
import { livePayrollAccrualWhere } from '../../accounting/auto-entries/payroll-accrual.util';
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
    // QUI-1125: approved after the default sealed cutoff (see createService).
    approved_at: new Date('2026-05-02T00:00:00Z'),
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
    // QUI-1125: the withholding tracking cutoff is sealed (normal deploy).
    const platformSettings = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ value: { sealed_at: '2026-01-01T00:00:00.000Z' } }),
    };
    let savedStatus = run?.status;
    const prisma: any = {
      withoutScope: () => ({
        dian_configurations: dianConfigurations,
        platform_settings: platformSettings,
        // QUI-1451: esta nómina no descontó anticipos.
        employee_advance_payments: { findMany: jest.fn().mockResolvedValue([]) },
      }),
      // Flujos P1.1: approve/pay write the state and the event in a transaction.
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      // FQ3 r2: advisory locks (period+employee on approve, run on revert).
      $executeRaw: jest.fn().mockResolvedValue(1),
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({ id: 950, entry_number: 'AE-2026-000002' }),
      },
      bank_reconciliation_matches: { findFirst: jest.fn().mockResolvedValue(null) },
      bank_reconciliation_adjustments: { findFirst: jest.fn().mockResolvedValue(null) },
      accounting_entry_lines: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      payroll_runs: {
        // Reads give the run with the status last written, like the database.
        findFirst: jest.fn(async () => run && { ...run, status: savedStatus }),
        update: jest.fn(async ({ data }) => {
          savedStatus = data.status ?? savedStatus;
          return { ...run, ...data };
        }),
        // The run is free to be sent (`withSendClaim`).
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      accounting_entry_failures: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      payroll_items: {
        update: jest.fn().mockResolvedValue({}),
        // FQ3 r2 · P2-5: no other run of the period holds these employees.
        findMany: jest.fn().mockResolvedValue([]),
      },
      withholding_concepts: {
        findFirst: jest.fn().mockResolvedValue({
          id: 33,
          code: 'RTE_SALARIOS',
          name: 'Salarios y pagos laborales',
          rate: 0.01,
        }),
        // QUI-1417: read only when the seeded code is not there.
        findMany: jest.fn().mockResolvedValue([]),
      },
      uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
      official_uvt_values: {
        findFirst: jest.fn().mockResolvedValue({ year: 2026, value_cop: 49799 }),
      },
      withholding_calculations: {
        create: jest.fn().mockResolvedValue({ id: 900 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const auditService = { logCustom: jest.fn().mockResolvedValue(undefined) };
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
      sendAdjustment: jest.fn(),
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
        auditService as any,
      ),
      prisma,
      auditService,
      eventEmitter,
      payrollProvider,
      dianProvider,
      dianConfigurations,
    };
  };

  describe('QUI-1427: sending again to the DIAN', () => {
    const inStore = <T>(fn: () => Promise<T>) =>
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        fn,
      );
    const employee = (id: number, document: string, over: any = {}) => {
      const [base] = runFixture().payroll_items;
      return {
        ...base,
        id,
        employee: { ...base.employee, id, document_number: document },
        ...over,
      };
    };
    const accepted = employee(1, '111', {
      dian_status: 'accepted',
      cune: 'cune-1',
      provider_response: {
        employee_document: '111',
        success: true,
        cune: 'cune-1',
        document_number: 'NEVS1',
        generation_date: '2026-12-01',
      },
    });

    it('M3: only what the DIAN has not accepted goes out, and the acceptance stays', async () => {
      const run = runFixture({
        dian_status: 'rejected',
        send_status: 'sent_error',
        cune: 'cune-1',
        payroll_items: [accepted, employee(2, '222', { dian_status: 'rejected' })],
      });
      const { service, dianProvider, prisma } = createService(run);
      const result = { employee_document: '222', success: true, cune: 'cune-2' };
      dianProvider.sendPayroll.mockImplementation(async ({ on_result }: any) => {
        await on_result(result);
        return { success: true, tracking_id: 't', cune: 'cune-2', raw_response: { results: [result] } };
      });

      const response = await inStore(() => service.sendToDian(run.id));

      const [{ items }] = dianProvider.sendPayroll.mock.calls[0];
      expect(items.map((i: any) => i.document_number)).toEqual(['222']);
      expect(prisma.payroll_items.update).toHaveBeenCalledTimes(1);
      expect(prisma.payroll_items.update.mock.calls[0][0].where).toEqual({ id: 2 });
      expect(response.payroll_run).toMatchObject({ status: 'sent', dian_status: 'accepted', cune: 'cune-1' });
      expect(response.dian_summary).toMatchObject({ total_items: 2, sent: 2, failed: 0 });
    });

    it('M3: a partial rejection is saved with a status that exists', async () => {
      const run = runFixture();
      const { service, dianProvider } = createService(run);
      dianProvider.sendPayroll.mockResolvedValue({
        success: false,
        tracking_id: '',
        raw_response: { results: [{ employee_document: '123', success: false, message: 'x' }] },
      });
      const { payroll_run } = await inStore(() => service.sendToDian(run.id));
      expect(payroll_run).toMatchObject({ status: 'approved', send_status: 'sent_error' });
    });

    it.each([undefined, 'pending'])(
      'r4 m1: a rejected document (before: %s) leaves no CUNE on the run, so it can be reverted',
      async (dian_status) => {
        const run = runFixture({
          cune: dian_status && 'cune-lost',
          payroll_items: [employee(1, '123', { dian_status, cune: dian_status && 'cune-lost' })],
        });
        const { service, dianProvider, prisma } = createService(run);
        const rejected = { employee_document: '123', success: false, dian_status: 'rejected', cune: 'cune-bad' };
        dianProvider.sendPayroll.mockResolvedValue({
          success: false,
          tracking_id: 'cune-bad',
          cune: 'cune-bad',
          raw_response: { results: [rejected] },
        });
        const { payroll_run } = await inStore(() => service.sendToDian(run.id));
        expect(payroll_run).toMatchObject({ status: 'approved', dian_status: 'rejected', cune: null });
        // The payment keeps the CUNE of what was rejected.
        const { data } = prisma.payroll_items.update.mock.calls[0][0];
        expect(data).toMatchObject({ dian_status: 'rejected', cune: 'cune-bad' });

        prisma.payroll_runs.findFirst.mockResolvedValue({
          ...payroll_run,
          payroll_items: [{ ...run.payroll_items[0], ...data }],
        });
        await expect(inStore(() => service.revertApproval(run.id))).resolves.toMatchObject({
          status: 'calculated',
        });
      },
    );

    it('M1: an unconfirmed document keeps its CUNE and is not a rejection', async () => {
      const run = runFixture();
      const { service, dianProvider, prisma } = createService(run);
      const lost = {
        employee_document: '123',
        success: false,
        dian_status: 'pending',
        cune: 'cune-lost',
        document_number: 'NEVS500',
        generation_date: '2026-12-01',
      };
      dianProvider.sendPayroll.mockResolvedValue({
        success: false,
        tracking_id: 'cune-lost',
        cune: 'cune-lost',
        raw_response: { results: [lost] },
      });
      const { payroll_run } = await inStore(() => service.sendToDian(run.id));
      expect(payroll_run).toMatchObject({
        status: 'approved',
        dian_status: 'pending',
        cune: 'cune-lost',
      });
      expect(prisma.payroll_items.update.mock.calls[0][0].data).toMatchObject({
        dian_status: 'pending',
        cune: 'cune-lost',
        rejected_at: null,
      });

      // Then it cannot even go out: what was sent before stays.
      run.payroll_items = [
        { ...run.payroll_items[0], dian_status: 'pending', cune: 'cune-lost', provider_response: lost },
      ];
      prisma.payroll_items.update.mockClear();
      dianProvider.sendPayroll.mockResolvedValue({
        success: false,
        tracking_id: '',
        raw_response: {
          results: [{ employee_document: '123', success: false, dian_status: 'error', message: 'sin certificado' }],
        },
      });
      const again = await inStore(() => service.sendToDian(run.id));
      expect(again.payroll_run).toMatchObject({ dian_status: 'pending', cune: 'cune-lost' });
      expect(prisma.payroll_items.update.mock.calls[0][0].data).toEqual({
        provider_response: { ...lost, message: 'sin certificado' },
      });
    });

    it('M2: a failed query leaves a sent run as it was, and a paid one stays paid', async () => {
      const run = runFixture({ status: 'sent', dian_status: 'accepted', cune: 'cune-1' });
      const { service, dianProvider, prisma, eventEmitter } = createService(run);
      for (const status of ['pending', 'rejected']) {
        dianProvider.checkStatus.mockResolvedValue({ tracking_id: 'cune-1', status });
        await inStore(() => service.getDianStatus(50));
      }
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.payroll_runs.updateMany).not.toHaveBeenCalled();

      // Paid while the DIAN was answering.
      dianProvider.checkStatus.mockResolvedValue({ tracking_id: 'cune-1', status: 'accepted' });
      prisma.payroll_runs.updateMany.mockResolvedValue({ count: 0 });
      await inStore(() => service.getDianStatus(50));
      expect(prisma.payroll_runs.updateMany.mock.calls[0][0].where).toEqual({ id: 50, status: 'sent' });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it.each(['accepted', 'pending'])(
      'm1: a run with a document %s by the DIAN is neither cancelled nor reverted',
      async (dian_status) => {
        const run = runFixture({
          payroll_items: [employee(1, '111', { dian_status }), employee(2, '222', { dian_status: 'rejected' })],
        });
        const { service, prisma } = createService(run);
        await expect(inStore(() => service.cancel(50))).rejects.toThrow(/no se puede cancelar/);
        await expect(inStore(() => service.revertApproval(50))).rejects.toMatchObject({
          errorCode: 'PAYROLL_REVERT_001',
        });
        expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      },
    );

    it('m2: a payment that meets a send in progress does not go through', async () => {
      const { service, prisma, eventEmitter } = createService(runFixture());
      prisma.payroll_runs.update.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2025' }));
      await expect(inStore(() => service.pay(50))).rejects.toMatchObject({
        errorCode: 'PAYROLL_STATUS_001',
      });
      expect(prisma.payroll_runs.update.mock.calls[0][0].where).toMatchObject({
        id: 50,
        status: 'approved',
        NOT: { send_status: 'sending' },
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('M3: a second send at the same time, or of an accepted run, sends nothing', async () => {
      const busy = createService(runFixture());
      busy.prisma.payroll_runs.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(inStore(() => busy.service.sendToDian(50))).rejects.toMatchObject({
        errorCode: 'PAYROLL_STATUS_001',
      });
      expect(busy.dianProvider.sendPayroll).not.toHaveBeenCalled();

      const done = createService(runFixture({ status: 'paid', dian_status: 'accepted' }));
      await expect(inStore(() => done.service.sendToDian(50))).rejects.toMatchObject({
        errorCode: 'PAYROLL_STATUS_001',
      });
      expect(done.dianProvider.sendPayroll).not.toHaveBeenCalled();
    });

    it('M3: a send that breaks gives the run back', async () => {
      const { service, dianProvider, prisma } = createService(runFixture({ send_status: 'not_applicable' }));
      dianProvider.sendPayroll.mockRejectedValue(new Error('sin certificado'));
      await expect(inStore(() => service.sendToDian(50))).rejects.toThrow('sin certificado');
      expect(prisma.payroll_runs.updateMany).toHaveBeenLastCalledWith({
        where: { id: 50, send_status: 'sending' },
        data: { send_status: 'not_applicable' },
      });
    });

    it('m3: the second note cites the first one, and a deleted payment takes no more', async () => {
      const run = runFixture({ status: 'sent', send_status: 'sent_ok', payroll_items: [accepted] });
      const { service, dianProvider, prisma } = createService(run);
      const typed = {
        cune: 'cune-1',
        document_number: 'otro',
        generation_date: '2020-01-01',
        adjustment_type: '1' as const,
      };
      dianProvider.sendAdjustment.mockResolvedValue({
        success: true,
        cune: 'cune-note',
        document_number: 'NA101',
        generation_date: '2026-12-05',
      });
      await inStore(() => service.sendAdjustment(50, 1, typed));
      expect(dianProvider.sendAdjustment.mock.calls[0][2]).toMatchObject({ document_number: 'NEVS1' });

      const { provider_response } = prisma.payroll_items.update.mock.calls[0][0].data;
      expect(provider_response).toMatchObject({ cune: 'cune-1', document_number: 'NEVS1' });
      run.payroll_items = [{ ...accepted, provider_response }];
      await inStore(() => service.sendAdjustment(50, 1, typed));
      expect(dianProvider.sendAdjustment.mock.calls[1][2]).toMatchObject({
        cune: 'cune-note',
        document_number: 'NA101',
        generation_date: '2026-12-05',
      });

      provider_response.last_adjustment.adjustment_type = '2';
      await expect(inStore(() => service.sendAdjustment(50, 1, typed))).rejects.toMatchObject({
        errorCode: 'PAYROLL_STATUS_001',
      });
      expect(dianProvider.sendAdjustment).toHaveBeenCalledTimes(2);
    });

    it('M1: a note never cites the document of another month of the same employee', async () => {
      const december = {
        cune: 'cune-december',
        document_number: 'NEVS2',
        generation_date: '2026-12-31',
        adjustment_type: '1' as const,
      };
      const run = runFixture({ status: 'paid', payroll_items: [accepted] });
      const { service, dianProvider } = createService(run);
      await expect(inStore(() => service.sendAdjustment(50, 1, december))).rejects.toThrow(
        /no es el del documento de este pago/,
      );

      // November was paid and never accepted: there is nothing to adjust.
      for (const dian_status of ['not_applicable', 'rejected', 'error']) {
        run.payroll_items = [employee(1, '111', { dian_status })];
        await expect(inStore(() => service.sendAdjustment(50, 1, december))).rejects.toThrow(
          /no ha aceptado el documento/,
        );
      }
      expect(dianProvider.sendAdjustment).not.toHaveBeenCalled();
    });

    it('M1: a payment accepted before its number was stored uses the one typed', async () => {
      const old = employee(1, '111', {
        dian_status: 'accepted',
        cune: 'cune-old',
        provider_response: { employee_document: '111', success: true, cune: 'cune-old' },
      });
      const { service, dianProvider } = createService(
        runFixture({ status: 'paid', payroll_items: [old] }),
      );
      dianProvider.sendAdjustment.mockResolvedValue({ success: false });
      const typed = {
        cune: 'cune-old',
        document_number: 'NENOM-2026-00010001',
        generation_date: '2026-10-31',
        adjustment_type: '1' as const,
      };
      await inStore(() => service.sendAdjustment(50, 1, typed));
      expect(dianProvider.sendAdjustment.mock.calls[0][2]).toEqual(typed);
    });
  });

  it('m3: a send that takes the run during the revert undoes the reversal', async () => {
    const { service, prisma, auditService } = createService(runFixture());
    prisma.payroll_runs.update.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2025' }));
    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () => service.revertApproval(50),
      ),
    ).rejects.toMatchObject({ errorCode: 'PAYROLL_STATUS_001' });
    expect(prisma.payroll_runs.update.mock.calls[0][0].where).toMatchObject({
      id: 50,
      status: 'approved',
      NOT: { send_status: 'sending' },
    });
    expect(auditService.logCustom).not.toHaveBeenCalled();
  });

  it('$13: una nómina que empieza el 1 de enero de 2026 usa las reglas de 2026', async () => {
    const period_start = new Date('2026-01-01T00:00:00Z');
    // Reloj de un servidor en hora de Colombia: allí todavía es 31 de diciembre.
    jest.spyOn(period_start, 'getFullYear').mockReturnValue(2025);
    const { service } = createService(
      runFixture({ status: 'draft', period_start }),
    );
    const getRulesForYear = jest.fn().mockResolvedValue({});
    Object.assign(service, {
      payroll_rules_service: { getRulesForYear },
      calculation_service: { calculateForRun: jest.fn().mockResolvedValue([]) },
    });

    await service.calculate(50);

    expect(getRulesForYear).toHaveBeenCalledWith(2026, 2);
  });

  it('QUI-1416: avisa los valores del año del período sin calcular ni escribir', async () => {
    const { service, prisma } = createService(
      runFixture({ status: 'draft', period_start: new Date('2027-01-01T00:00:00Z') }),
    );
    const getRulesForYear = jest
      .fn()
      .mockResolvedValue({ minimum_wage: 1_750_905, transport_subsidy: 249_095 });
    Object.assign(service, { payroll_rules_service: { getRulesForYear } });

    const { notice } = await service.getLegalValuesNotice(50);

    expect(getRulesForYear).toHaveBeenCalledWith(2027, 2);
    expect(notice).toContain('de 2027');
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
  });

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
      const names = eventEmitter.emitAsync.mock.calls.map(([n]: [string]) => n);
      expect(names).toEqual(['payroll.paid']);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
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

    it.each([
      ['the withholding', { applied_rules: { withholdings_booked: true } }],
      ['the expense', { accounting_entry_id: 321 }],
    ])('QUI-1417: a payment that booked %s while cancelling stops the cancellation', async (_what, booked) => {
      const read = withRetention({ status: 'approved', accounting_entry_id: null, applied_rules: {} });
      const { service, prisma } = createService(read);
      prisma.payroll_runs.findFirst
        .mockResolvedValueOnce(read)
        .mockResolvedValueOnce({ ...read, ...booked });

      await expect(
        RequestContextService.run(ctx, () => service.cancel(read.id)),
      ).rejects.toThrow(/no se puede cancelar/);

      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      // Waits for both bookings before reading the run again.
      expect(prisma.$executeRaw.mock.calls.map(([, ...v]: any[]) => v)).toEqual([
        [471207, 50],
        [471209, 50],
      ]);
      expect(prisma.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        prisma.payroll_runs.findFirst.mock.invocationCallOrder[1],
      );
    });

    it('QUI-1417: an expense whose link did not reach the run also stops the cancellation', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: null, applied_rules: {} });
      const { service, prisma } = createService(run);
      prisma.accounting_entries.findFirst.mockResolvedValue({ id: 321 });

      await expect(
        RequestContextService.run(ctx, () => service.cancel(run.id)),
      ).rejects.toThrow(/no se puede cancelar/);

      // Same search as «Revertir aprobación»: a voided entry does not count.
      expect(prisma.accounting_entries.findFirst).toHaveBeenCalledWith({
        where: livePayrollAccrualWhere(50),
        select: { id: true },
      });
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.accounting_entry_failures.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1417: an approved run with nothing booked is still cancelled', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: null, applied_rules: {} });
      const { service } = createService(run);
      (service as any).calculation_service = { revertAdvanceDeductions: jest.fn() };

      const cancelled = await RequestContextService.run(ctx, () => service.cancel(run.id));

      expect(cancelled.status).toBe('cancelled');
      expect((service as any).calculation_service.revertAdvanceDeductions).toHaveBeenCalledWith(50);
    });

    it('QUI-1419: cancelling a run whose accrual waits for a closed month takes it out of the tray', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: null });
      const { service, prisma } = createService(run, null, blockedGate());
      Object.assign(service, {
        calculation_service: { revertAdvanceDeductions: jest.fn().mockResolvedValue(undefined) },
      });

      const cancelled = await RequestContextService.run(ctx, () => service.cancel(run.id));

      expect(cancelled.status).toBe('cancelled');
      // Same lock as the accrual, taken before anything is written.
      expect(prisma.$executeRaw.mock.calls[0].slice(1)).toEqual([471207, 50]);
      expect(prisma.accounting_entry_failures.updateMany).toHaveBeenCalledWith({
        where: {
          organization_id: 1,
          source_type: 'payroll.approved',
          source_id: 50,
          resolved_at: null,
        },
        data: { resolved_at: expect.any(Date) },
      });
    });

    it('QUI-1419: a run booked while it was being cancelled is not cancelled', async () => {
      const run = withRetention({ status: 'approved', accounting_entry_id: null });
      const { service, prisma } = createService(run, null, blockedGate());
      prisma.payroll_runs.findFirst
        .mockResolvedValueOnce(run)
        .mockResolvedValueOnce({ accounting_entry_id: 321, applied_rules: null });

      await expect(
        RequestContextService.run(ctx, () => service.cancel(run.id)),
      ).rejects.toThrow(/no se puede cancelar/);
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.accounting_entry_failures.updateMany).not.toHaveBeenCalled();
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

    describe('QUI-1417 ($17): el concepto que pide el aviso, creado a mano', () => {
      const manual = (overrides: any = {}) => ({
        id: 41,
        code: '365',
        name: 'Salarios y pagos laborales',
        rate: 0.01,
        withholding_type: 'retefuente',
        is_active: true,
        ...overrides,
      });
      const setup = (concepts: any[]) => {
        const created = createService(
          withRetention({ status: 'approved', accounting_entry_id: 321 }),
          null,
          blockedPlan(),
        );
        created.prisma.withholding_concepts.findFirst.mockResolvedValue(null);
        created.prisma.withholding_concepts.findMany.mockResolvedValue(concepts);
        return created;
      };
      const pay = (service: PayrollFlowService): Promise<any> =>
        RequestContextService.run(ctx, () => service.pay(50));

      it('se reconoce por su nombre aunque tenga otro código, y guarda la retención una vez', async () => {
        const { service, prisma } = setup([
          manual({ id: 40, name: 'Compras generales' }),
          manual({ name: '  salarios y  Pagos Laborales ' }),
        ]);

        const paid = await pay(service);

        expect(paid.accounting_warnings).toBeUndefined();
        expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
        expect(prisma.withholding_calculations.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            concept_id: 41,
            accounting_entity_id: 77,
            role: 'practiced',
            counterparty_type: 'employee',
            withholding_type: 'retefuente',
          }),
        });
        // Only this organization and entity (or its shared concepts).
        expect(prisma.withholding_concepts.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              organization_id: 1,
              withholding_type: 'retefuente',
              OR: [{ accounting_entity_id: 77 }, { accounting_entity_id: null }],
            },
          }),
        );
      });

      it('pagar dos veces no la repite', async () => {
        const { service, prisma } = setup([manual()]);
        let row: any = withRetention({ status: 'approved', accounting_entry_id: 321 });
        prisma.payroll_runs.findFirst = jest.fn(async () => ({ ...row }));
        prisma.payroll_runs.update = jest.fn(async ({ data }: any) => {
          row = { ...row, ...data };
          return { ...row };
        });

        await pay(service);
        await expect(pay(service)).rejects.toMatchObject({
          errorCode: 'PAYROLL_STATUS_001',
        });

        expect(row.applied_rules).toMatchObject({ withholdings_booked: true });
        expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      });

      it('una nómina anulada no guarda retención', async () => {
        const { service, prisma } = setup([manual()]);
        prisma.payroll_runs.findFirst.mockResolvedValue(
          withRetention({ status: 'cancelled' }),
        );

        await expect(pay(service)).rejects.toMatchObject({
          errorCode: 'PAYROLL_STATUS_001',
        });
        expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      });

      it.each([
        ['sin concepto', [], 'Falta el concepto «Salarios y pagos laborales»: créalo con ese mismo nombre'],
        ['inactivo', [manual({ is_active: false })], 'está inactivo: edítalo y actívalo'],
        [
          'el de la semilla inactivo',
          [manual({ code: 'RTE_SALARIOS', is_active: false })],
          'está inactivo: edítalo y actívalo',
        ],
        ['dos activos con el mismo nombre', [manual(), manual({ id: 42 })], 'Hay más de un concepto activo'],
      ])('%s: no adivina y el aviso dice qué falta y dónde', async (_case, concepts, text) => {
        const { service, prisma } = setup(concepts as any[]);

        const paid = await pay(service);

        expect(paid.status).toBe('paid');
        expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
        expect(paid.accounting_warnings).toHaveLength(1);
        expect(paid.accounting_warnings[0]).toContain(text);
        expect(paid.accounting_warnings[0]).toContain(
          'Contabilidad → Retenciones y declaraciones → Tipos de retención',
        );
        expect(paid.accounting_warnings[0]).not.toMatch(/RTE_SALARIOS|#\d/);
      });
    });

    it('QUI-1417 y QUI-1419: sin el concepto y con el mes cerrado, aprobar y pagar dan los dos avisos', async () => {
      for (const [status, method, withholding, entry] of [
        ['calculated', 'approve', 'no llegó a la declaración', 'quedó aprobada, pero noviembre de 2026 está cerrado'],
        ['approved', 'pay', 'sigue sin llegar a la declaración', 'quedó pagada, pero noviembre de 2026 está cerrado'],
      ] as const) {
        const { service, prisma } = createService(withRetention({ status }), null, blockedPlan());
        prisma.withholding_concepts.findFirst.mockResolvedValue(null);
        const unscoped = prisma.withoutScope();
        prisma.withoutScope = () => ({
          ...unscoped,
          accounting_entry_failures: {
            findFirst: jest.fn().mockResolvedValue({
              error_message: "Fiscal period '2026-11' (id 4) covering 2026-11-30 is closed; auto-entry rejected.",
              event_payload: { entry_date: '2026-11-30T00:00:00.000Z' },
            }),
          },
        });

        const done: any = await RequestContextService.run(ctx, () => service[method](50));

        expect(done.accounting_warnings).toEqual([
          expect.stringContaining(withholding),
          expect.stringContaining(entry),
        ]);
        expect(done.withholdings_pending).toBe(true);
      }
    });

    it('QUI-1419: al pagar con el mes cerrado, el aviso da también la salida del contador', async () => {
      const run = withRetention({
        status: 'approved',
        accounting_entry_id: null,
        applied_rules: { withholdings_booked: true },
      });
      const { service, prisma } = createService(run, null, blockedPlan());
      const unscoped = prisma.withoutScope();
      prisma.withoutScope = () => ({
        ...unscoped,
        accounting_entry_failures: {
          findFirst: jest.fn().mockResolvedValue({
            error_message: "Fiscal period '2026-11' (id 4) covering 2026-11-30 is closed; auto-entry rejected.",
            event_payload: { entry_date: '2026-11-30T00:00:00.000Z' },
          }),
        },
      });

      const paid: any = await RequestContextService.run(ctx, () => service.pay(run.id));

      expect(paid.accounting_warnings).toEqual([
        expect.stringMatching(
          /quedó pagada, pero noviembre de 2026 está cerrado.*o pide a tu contador que lo registre en un mes abierto.*quedaría dos veces/,
        ),
      ]);
    });

    it('una tienda que transmite no reintenta retenciones al pagar (las registra la aceptación DIAN)', async () => {
      const run = withRetention({ status: 'accepted', dian_status: 'accepted' });
      const { service, prisma } = createService(run, null, fullPlan(), { id: 1 });

      const paid: any = await RequestContextService.run(ctx, () =>
        service.pay(run.id),
      );

      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      // No proof of when it was sent: it is not repeated, but it is said.
      expect(paid.accounting_warnings).toEqual([
        expect.stringContaining('no pudimos confirmar'),
      ]);
    });

    describe('QUI-1417 (M1): la DIAN aceptó y la retención no se pudo registrar', () => {
      const accepted = (overrides: any = {}) =>
        withRetention({
          status: 'sent',
          dian_status: 'accepted',
          cune: 'cune-1',
          sent_at: new Date('2026-05-03T00:00:00Z'),
          ...overrides,
        });
      const pay = (service: PayrollFlowService): Promise<any> =>
        RequestContextService.run(ctx, () => service.pay(50));

      it('al pagar se reintenta y queda registrada una sola vez, sin aviso', async () => {
        const { service, prisma } = createService(accepted(), null, fullPlan(), { id: 1 });
        const paid = await pay(service);
        expect(paid.status).toBe('paid');
        expect(paid.accounting_warnings).toBeUndefined();
        expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      });

      it('si al pagar sigue faltando el concepto, lo avisa', async () => {
        const { service, prisma } = createService(accepted(), null, fullPlan(), { id: 1 });
        prisma.withholding_concepts.findFirst.mockResolvedValue(null);
        const paid = await pay(service);
        expect(paid.accounting_warnings).toEqual([
          expect.stringContaining('Falta el concepto «Salarios y pagos laborales»'),
        ]);
      });

      it('con la marca no la repite ni avisa', async () => {
        const { service, prisma } = createService(
          accepted({ applied_rules: { withholdings_booked: true } }),
          null,
          fullPlan(),
          { id: 1 },
        );
        const paid = await pay(service);
        expect(paid.accounting_warnings).toBeUndefined();
        expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      });

      it('enviada antes del corte puede estar registrada sin marca: no la duplica y pide revisarla', async () => {
        const { service, prisma } = createService(
          accepted({ sent_at: new Date('2025-12-01T00:00:00Z') }),
          null,
          fullPlan(),
          { id: 1 },
        );
        const paid = await pay(service);
        expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
        expect(paid.accounting_warnings).toEqual([
          expect.stringContaining('no pudimos confirmar'),
        ]);
      });

      it('el detalle lo sigue diciendo hasta que quede registrada', async () => {
        const pending = async (overrides: any, plan = fullPlan()) => {
          const { service } = createService(accepted(overrides), null, plan, { id: 1 });
          const run = accepted(overrides);
          return ((await service.withTransmission(run)) as any).withholdings_pending;
        };
        await expect(pending({})).resolves.toBe(true);
        await expect(pending({ status: 'paid' })).resolves.toBe(true);
        await expect(
          pending({ applied_rules: { withholdings_booked: true } }),
        ).resolves.toBe(false);
        // Before the cutoff it may be recorded without the marker.
        await expect(
          pending({ sent_at: new Date('2025-12-01T00:00:00Z') }),
        ).resolves.toBe(false);
        // Not sent yet: DIAN acceptance records it, unless the store does not transmit.
        const unsent = { status: 'approved', dian_status: null, sent_at: null };
        await expect(pending(unsent)).resolves.toBe(false);
        await expect(pending(unsent, blockedPlan())).resolves.toBe(true);
        await expect(
          pending({ ...unsent, status: 'calculated' }, blockedPlan()),
        ).resolves.toBe(false);
      });

      it('enviar responde si quedó pendiente, sin leer la marca vieja', async () => {
        for (const missing of [false, true]) {
          const { service, prisma } = createService(
            withRetention({ status: 'approved' }),
            null,
            fullPlan(),
            { id: 1 },
          );
          if (missing) prisma.withholding_concepts.findFirst.mockResolvedValue(null);
          const sent: any = await RequestContextService.run(ctx, () => service.send(50));
          expect(sent.withholdings_pending).toBe(missing);
        }
      });

      it('«Enviar a la DIAN» avisa; en una nómina ya pagada no promete otro intento', async () => {
        for (const [status, text] of [
          ['approved', 'Se vuelve a intentar al marcar la nómina como pagada'],
          ['paid', 'debe sumarla tu contador'],
        ]) {
          const { service, prisma, dianProvider } = createService(
            withRetention({ status }),
            null,
            fullPlan(),
            { id: 1 },
          );
          jest
            .spyOn(service as any, 'assertPayrollEnablementReady')
            .mockResolvedValue(undefined);
          prisma.withholding_concepts.findFirst.mockResolvedValue(null);
          dianProvider.sendPayroll.mockResolvedValue({
            success: true,
            cune: 'cune-1',
            raw_response: { results: [{ employee_document: '123', success: true }] },
          });
          const sent: any = await RequestContextService.run(ctx, () =>
            service.sendToDian(50),
          );
          expect(sent.accounting_warnings).toEqual([expect.stringContaining(text)]);
        }
      });

      it('la consulta de estado que la acepta también avisa', async () => {
        const { service, prisma, dianProvider } = createService(
          accepted({ dian_status: 'pending' }),
          null,
          fullPlan(),
          { id: 1 },
        );
        prisma.withholding_concepts.findFirst.mockResolvedValue(null);
        dianProvider.checkStatus.mockResolvedValue({ status: 'accepted' });
        const view: any = await RequestContextService.run(ctx, () =>
          service.getDianStatus(50),
        );
        expect(view.accounting_warnings).toEqual([
          expect.stringContaining('Falta el concepto'),
        ]);
      });

      it.each([
        ['después del corte promete otro intento', '2026-05-03', 'Se vuelve a intentar'],
        ['antes del corte pide sumarla al contador', '2025-12-01', 'debe sumarla tu contador'],
      ])('aceptada tarde, enviada %s', async (_case, sent_at, text) => {
        const run = accepted({ sent_at: new Date(sent_at) });
        const { service, prisma } = createService(run, null, fullPlan(), { id: 1 });
        prisma.withholding_concepts.findFirst.mockResolvedValue(null);
        await expect(
          RequestContextService.run(ctx, () =>
            (service as any).bookWithholdingsOnDianAcceptance(run, 'pending'),
          ),
        ).resolves.toEqual([expect.stringContaining(text)]);
      });
    });
  });

  describe('FQ3 r2 · P2-5: one expense and one withholding per period+employee', () => {
    const ctx = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };
    const blockedPlan = () => ({
      assertIncludes: jest.fn().mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
          'Tu plan no incluye la nómina electrónica.',
        ),
      ),
    });

    /**
     * Two runs in memory. `payroll_items.findMany` applies the same filter the
     * service sends (employee, other run, NIT, booking status, overlapping
     * period), so the spec proves the rule, not a canned answer.
     */
    const twoRuns = (second: { period_start: string; period_end: string; employee_id?: number }) => {
      const item = (run_id: number, employee_id: number) => ({
        id: run_id * 10,
        payroll_run_id: run_id,
        employee_id,
        base_salary: 1000,
        worked_days: 30,
        earnings: { total: 1000, base_salary: 1000 },
        deductions: { total: 100, retention: 25 },
        employer_costs: { total: 200 },
        net_pay: 900,
        employee: {
          id: employee_id,
          employee_code: `E-${employee_id}`,
          document_type: 'CC',
          document_number: String(employee_id),
          first_name: 'Ada',
          last_name: 'Lovelace',
          cost_center: 'administrative',
        },
      });
      const runs: Record<number, any> = {
        50: runFixture({ id: 50, status: 'calculated', payroll_number: 'NOM-2026-0001', payroll_items: [item(50, 700)] }),
        51: runFixture({
          id: 51,
          status: 'calculated',
          payroll_number: 'NOM-2026-0002',
          period_start: new Date(second.period_start),
          period_end: new Date(second.period_end),
          payroll_items: [item(51, second.employee_id ?? 700)],
        }),
      };
      const prisma: any = {
        withoutScope: () => ({ dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) } }),
        $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
        $executeRaw: jest.fn().mockResolvedValue(1),
        payroll_runs: {
          // F1 · T1.3: getPayrollRun wraps the id in the store-visibility AND.
          findFirst: jest.fn(async ({ where }: any) => {
            const id = where.id ?? where.AND?.find((c: any) => c.id)?.id;
            return runs[id] ? { ...runs[id] } : null;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            runs[where.id] = { ...runs[where.id], ...data };
            return { ...runs[where.id] };
          }),
        },
        payroll_items: {
          findMany: jest.fn(async ({ where }: any) =>
            Object.values(runs)
              .filter(
                (run: any) =>
                  run.id !== where.payroll_run_id.not &&
                  run.organization_id === where.payroll_run.organization_id &&
                  run.accounting_entity_id === where.payroll_run.accounting_entity_id &&
                  where.payroll_run.status.in.includes(run.status) &&
                  run.period_start <= where.payroll_run.period_start.lte &&
                  run.period_end >= where.payroll_run.period_end.gte,
              )
              .flatMap((run: any) =>
                run.payroll_items
                  .filter((it: any) => where.employee_id.in.includes(it.employee_id))
                  .map((it: any) => ({
                    employee_id: it.employee_id,
                    employee: it.employee,
                    payroll_run: { payroll_number: run.payroll_number },
                  })),
              ),
          ),
        },
        withholding_concepts: { findFirst: jest.fn().mockResolvedValue({ id: 33, rate: 0.01 }) },
        uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
        official_uvt_values: { findFirst: jest.fn().mockResolvedValue({ year: 2026, value_cop: 49799 }) },
        withholding_calculations: { create: jest.fn().mockResolvedValue({ id: 900 }) },
      };
      const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
      const service = new PayrollFlowService(
        prisma,
        {} as any,
        {} as any,
        eventEmitter as any,
        {} as any,
        {} as any,
        undefined,
        blockedPlan() as any,
      );
      const accruals = () =>
        eventEmitter.emitAsync.mock.calls.filter(([name]: [string]) => name === 'payroll.approved');
      return { service, prisma, runs, accruals };
    };

    it('two runs of the same period with the same employee: the second approval is refused, so expense and withholding are booked once', async () => {
      const { service, prisma, runs, accruals } = twoRuns({
        period_start: '2026-04-01T00:00:00Z',
        period_end: '2026-04-30T00:00:00Z',
      });

      await RequestContextService.run(ctx, () => service.approve(50));
      const second = RequestContextService.run(ctx, () => service.approve(51));

      await expect(second).rejects.toMatchObject({
        errorCode: 'PAYROLL_PERIOD_DUP_001',
        response: expect.objectContaining({
          message: expect.stringContaining('Ada Lovelace (nómina NOM-2026-0001)'),
        }),
      });
      expect(runs[50].status).toBe('approved');
      expect(runs[51].status).toBe('calculated');
      expect(accruals()).toHaveLength(1);
      expect(accruals()[0][1]).toEqual(expect.objectContaining({ payroll_run_id: 50 }));
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
    });

    it('a run whose period only overlaps (mid-month) is also refused', async () => {
      const { service, runs, accruals } = twoRuns({
        period_start: '2026-04-16T00:00:00Z',
        period_end: '2026-05-15T00:00:00Z',
      });

      await RequestContextService.run(ctx, () => service.approve(50));
      await expect(
        RequestContextService.run(ctx, () => service.approve(51)),
      ).rejects.toMatchObject({ errorCode: 'PAYROLL_PERIOD_DUP_001' });
      expect(runs[51].status).toBe('calculated');
      expect(accruals()).toHaveLength(1);
    });

    it('the next period with the same employee is approved normally', async () => {
      const { service, runs, accruals } = twoRuns({
        period_start: '2026-05-01T00:00:00Z',
        period_end: '2026-05-31T00:00:00Z',
      });

      await RequestContextService.run(ctx, () => service.approve(50));
      await RequestContextService.run(ctx, () => service.approve(51));

      expect(runs[51].status).toBe('approved');
      expect(accruals()).toHaveLength(2);
    });

    it('the same period with a different employee is approved normally', async () => {
      const { service, runs } = twoRuns({
        period_start: '2026-04-01T00:00:00Z',
        period_end: '2026-04-30T00:00:00Z',
        employee_id: 701,
      });

      await RequestContextService.run(ctx, () => service.approve(50));
      await RequestContextService.run(ctx, () => service.approve(51));

      expect(runs[51].status).toBe('approved');
    });

    it('a cancelled run of the period does not block a new one', async () => {
      const { service, runs } = twoRuns({
        period_start: '2026-04-01T00:00:00Z',
        period_end: '2026-04-30T00:00:00Z',
      });
      runs[50].status = 'cancelled';

      await RequestContextService.run(ctx, () => service.approve(51));

      expect(runs[51].status).toBe('approved');
    });

    it('the check runs under a per-NIT advisory lock, inside the approval transaction', async () => {
      const { service, prisma } = twoRuns({
        period_start: '2026-05-01T00:00:00Z',
        period_end: '2026-05-31T00:00:00Z',
      });

      await RequestContextService.run(ctx, () => service.approve(50));

      const [strings, ...values] = prisma.$executeRaw.mock.calls[0];
      expect(strings.join('?')).toContain('pg_advisory_xact_lock');
      expect(values).toEqual([471208, 77]);
      expect(prisma.$transaction).toHaveBeenCalled();
    });
  });

  describe('FQ3 r2 · P2-2: «Revertir aprobación»', () => {
    const ctx = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };
    const bookedRun = (overrides: any = {}) => {
      const run = runFixture({
        status: 'approved',
        accounting_entry_id: 321,
        approved_at: new Date('2026-05-02T00:00:00Z'),
        applied_rules: {
          smmlv: 1423500,
          withholdings_booked: true,
          withholdings_booked_ids: [900, 901],
        },
        ...overrides,
      });
      run.payroll_items[0].deductions = { total: 100, retention: 25 };
      return run;
    };
    const accrualEntry = {
      id: 321,
      entry_number: 'AE-2026-000001',
      entry_type: 'auto_payroll',
      status: 'posted',
      description: 'Nómina - Causación NOM-2026-0001',
      store_id: 2,
      accounting_entity_id: 77,
      fiscal_period_id: 4,
      entry_date: new Date('2026-11-30T00:00:00.000Z'),
      fiscal_period: { status: 'open' },
      total_debit: 1200,
      total_credit: 1200,
      accounting_entry_lines: [
        { account_id: 1, description: 'Sueldos', debit_amount: 1000, credit_amount: 0 },
        { account_id: 2, description: 'Nómina por pagar', debit_amount: 0, credit_amount: 1000 },
      ],
    };

    it('voids the accrual with a reversal entry, removes the withholdings it booked and returns the run to «Calculada», with a trail', async () => {
      const run = bookedRun();
      const { service, prisma, auditService } = createService(run, null, undefined, null);
      prisma.accounting_entries.findFirst.mockResolvedValue(accrualEntry);
      prisma.withholding_calculations.deleteMany.mockResolvedValue({ count: 2 });

      const result: any = await RequestContextService.run(ctx, () =>
        service.revertApproval(run.id, 'Aprobada con el periodo equivocado'),
      );

      // Same per-run lock the accrual takes.
      const [strings, ...values] = prisma.$executeRaw.mock.calls[0];
      expect(strings.join('?')).toContain('pg_advisory_xact_lock');
      expect(values).toEqual([471207, 50]);
      // Accounting: original voided, reversal posted with debits/credits swapped.
      expect(prisma.accounting_entries.update).toHaveBeenCalledWith({
        where: { id: 321 },
        data: { status: 'voided' },
      });
      expect(prisma.accounting_entries.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          source_type: 'reversal',
          source_id: 321,
          status: 'posted',
          total_debit: 1200,
          total_credit: 1200,
        }),
      });
      expect(prisma.accounting_entry_lines.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({ account_id: 1, debit_amount: 0, credit_amount: 1000 }),
          expect.objectContaining({ account_id: 2, debit_amount: 1000, credit_amount: 0 }),
        ],
      });
      // Withholdings: exactly the rows this approval booked.
      expect(prisma.withholding_calculations.deleteMany).toHaveBeenCalledWith({
        where: {
          id: { in: [900, 901] },
          organization_id: 1,
          counterparty_type: 'employee',
        },
      });
      // Run: back to calculated, unlinked, markers gone, other rules kept.
      const runUpdate = prisma.payroll_runs.update.mock.calls.at(-1)[0];
      expect(runUpdate.data).toEqual({
        status: 'calculated',
        accounting_entry_id: null,
        approved_by_user_id: null,
        approved_at: null,
        applied_rules: { smmlv: 1423500 },
      });
      expect(result.status).toBe('calculated');
      expect(result.reversal_entry_number).toBe('AE-2026-000002');
      // Trail.
      expect(auditService.logCustom).toHaveBeenCalledWith(
        9,
        'payroll_run.approval_reverted',
        'custom',
        expect.objectContaining({
          payroll_run_id: 50,
          reason: 'Aprobada con el periodo equivocado',
          voided_entry_id: 321,
          reversal_entry_number: 'AE-2026-000002',
          withholding_calculation_ids: [900, 901],
          withholdings_deleted: 2,
        }),
        50,
      );
    });

    it('QUI-1419: the reversal goes on the day of the accrual, and an accrual waiting in the tray is dropped', async () => {
      const run = bookedRun();
      const { service, prisma } = createService(run, null, undefined, null);
      prisma.accounting_entries.findFirst.mockResolvedValue(accrualEntry);
      await RequestContextService.run(ctx, () => service.revertApproval(run.id));
      expect(prisma.accounting_entries.create.mock.calls[0][0].data).toMatchObject({
        fiscal_period_id: 4,
        entry_date: accrualEntry.entry_date,
      });
      expect(prisma.accounting_entry_failures.updateMany).toHaveBeenCalledWith({
        where: { organization_id: 1, source_type: 'payroll.approved', source_id: 50, resolved_at: null },
        data: { resolved_at: expect.any(Date) },
      });
    });

    it('QUI-1419: with that month closed, the reversal goes today in the open month', async () => {
      const run = bookedRun();
      const { service, prisma } = createService(run, null, undefined, null);
      prisma.accounting_entries.findFirst.mockResolvedValue({
        ...accrualEntry,
        organization_id: 1,
        fiscal_period: { status: 'closed' },
      });
      prisma.fiscal_periods = { findFirst: jest.fn().mockResolvedValue({ id: 5, status: 'open' }) };
      await RequestContextService.run(ctx, () => service.revertApproval(run.id));
      const { data } = prisma.accounting_entries.create.mock.calls[0][0];
      expect(data.fiscal_period_id).toBe(5);
      expect(data.entry_date.getTime()).toBeGreaterThan(accrualEntry.entry_date.getTime());

      prisma.fiscal_periods.findFirst.mockResolvedValue({ id: 5, status: 'closed' });
      await expect(
        RequestContextService.run(ctx, () => service.revertApproval(run.id)),
      ).rejects.toMatchObject({ errorCode: 'PAYROLL_REVERT_001' });
    });

    it('after reverting, approving again books the expense and the withholding once more (no stale marker)', async () => {
      const run = bookedRun();
      const { service, prisma, eventEmitter } = createService(run, null, undefined, null);
      prisma.accounting_entries.findFirst.mockResolvedValue(accrualEntry);

      await RequestContextService.run(ctx, () => service.revertApproval(run.id));
      const reverted = prisma.payroll_runs.update.mock.calls.at(-1)[0].data;
      let row = { ...run, ...reverted };
      prisma.payroll_runs.findFirst.mockImplementation(async () => row);
      prisma.payroll_runs.update.mockImplementation(
        async ({ data }: any) => (row = { ...row, ...data }),
      );

      await RequestContextService.run(ctx, () => service.approve(run.id));

      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(
        eventEmitter.emitAsync.mock.calls.filter(([n]: [string]) => n === 'payroll.approved'),
      ).toHaveLength(1);
    });

    it('a store that transmits (nothing booked on approval) just returns to «Calculada»', async () => {
      const run = runFixture({ status: 'approved', accounting_entry_id: null, applied_rules: {} });
      const { service, prisma } = createService(run);

      const result: any = await RequestContextService.run(ctx, () => service.revertApproval(run.id));

      expect(prisma.accounting_entries.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.deleteMany).not.toHaveBeenCalled();
      expect(result.status).toBe('calculated');
    });

    it.each([
      ['paid', { status: 'paid' }, 'Pagada'],
      ['sent', { status: 'sent' }, 'Enviada'],
    ])('a %s run cannot be reverted and nothing is touched', async (_label, overrides, label) => {
      const run = bookedRun(overrides);
      const { service, prisma, auditService } = createService(run, null, undefined, null);

      await expect(
        RequestContextService.run(ctx, () => service.revertApproval(run.id)),
      ).rejects.toMatchObject({
        errorCode: 'PAYROLL_REVERT_001',
        response: expect.objectContaining({ message: expect.stringContaining(`«${label}»`) }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.deleteMany).not.toHaveBeenCalled();
      expect(auditService.logCustom).not.toHaveBeenCalled();
    });

    it('an approved run already transmitted to DIAN cannot be reverted', async () => {
      const run = bookedRun({ cune: 'cune-1', dian_status: 'accepted' });
      const { service, prisma } = createService(run, null, undefined, null);

      await expect(
        RequestContextService.run(ctx, () => service.revertApproval(run.id)),
      ).rejects.toMatchObject({
        errorCode: 'PAYROLL_REVERT_001',
        response: expect.objectContaining({ message: expect.stringContaining('nota de ajuste') }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('withholdings booked before this release (no ids) are not deleted blindly: the revert is refused', async () => {
      const run = bookedRun({ applied_rules: { withholdings_booked: true } });
      const { service, prisma } = createService(run, null, undefined, null);

      await expect(
        RequestContextService.run(ctx, () => service.revertApproval(run.id)),
      ).rejects.toMatchObject({ errorCode: 'PAYROLL_REVERT_001' });
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.accounting_entries.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.deleteMany).not.toHaveBeenCalled();
    });

    it('QUI-1417: a payment that booked the withholding while reverting leaves no row behind', async () => {
      const booked = bookedRun();
      const read = { ...booked, applied_rules: { smmlv: 1423500 } };
      const { service, prisma } = createService(read, null, undefined, null);
      prisma.payroll_runs.findFirst
        .mockResolvedValueOnce(read)
        .mockResolvedValueOnce(booked);

      await RequestContextService.run(ctx, () => service.revertApproval(50));

      // Waits for the lock of the booking before reading the marker again.
      const lock = prisma.$executeRaw.mock.calls.findIndex(
        ([, key, id]: any[]) => key === 471209 && id === 50,
      );
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(prisma.$executeRaw.mock.invocationCallOrder[lock]).toBeLessThan(
        prisma.payroll_runs.findFirst.mock.invocationCallOrder[1],
      );
      expect(
        prisma.withholding_calculations.deleteMany.mock.calls[0][0].where.id,
      ).toEqual({ in: [900, 901] });
      expect(
        prisma.payroll_runs.update.mock.calls.at(-1)[0].data.applied_rules,
      ).toEqual({ smmlv: 1423500 });
    });

    it('QUI-1417: a payment that arrives after the revert books nothing', async () => {
      const run = bookedRun({ applied_rules: {} });
      const { service, prisma } = createService(run, null, undefined, null);
      prisma.payroll_runs.findFirst.mockResolvedValue({ ...run, status: 'calculated' });

      const problem = await RequestContextService.run(ctx, () =>
        (service as any).persistAcceptedRunWithholdings(run, null),
      );

      expect(problem).toBeNull();
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
    });

    it('if the run was paid while reverting, the transaction aborts without voiding anything', async () => {
      const run = bookedRun();
      const { service, prisma } = createService(run, null, undefined, null);
      prisma.payroll_runs.findFirst
        .mockResolvedValueOnce(run)
        .mockResolvedValueOnce({ ...run, status: 'paid' });

      await expect(
        RequestContextService.run(ctx, () => service.revertApproval(run.id)),
      ).rejects.toMatchObject({ errorCode: 'PAYROLL_REVERT_001' });
      expect(prisma.accounting_entries.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.deleteMany).not.toHaveBeenCalled();
    });

    it('approval stores the ids of the withholdings it booked, so a revert can remove exactly those', async () => {
      const run = runFixture({ status: 'calculated', applied_rules: {} });
      run.payroll_items[0].earnings = { total: 1000, base_salary: 1000 };
      run.payroll_items[0].deductions = { total: 100, retention: 25 };
      const { service, prisma } = createService(run, null, undefined, null);

      await RequestContextService.run(ctx, () => service.approve(run.id));

      expect(prisma.payroll_runs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            applied_rules: expect.objectContaining({
              withholdings_booked: true,
              withholdings_booked_ids: [900],
            }),
          },
        }),
      );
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

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith(
      'payroll',
      { organization_id: 1, store_id: 2 },
      { document: 'payroll' },
    );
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

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith(
      'payroll',
      { organization_id: 1, store_id: 2 },
      { document: 'payroll' },
    );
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

    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith(
      'payroll',
      { organization_id: 1, store_id: null },
      { document: 'payroll' },
    );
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
    expect(planEmissionGate.assertIncludes).toHaveBeenCalledWith(
      'payroll',
      { organization_id: 1, store_id: 2 },
      { document: 'payroll_adjustment' },
    );
    expect(payrollProvider.sendPayroll).not.toHaveBeenCalled();
    expect(dianProvider.sendPayroll).not.toHaveBeenCalled();
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
    expect(prisma.payroll_items.update).not.toHaveBeenCalled();
  });

  // F2-R9 (DT-4): plan first, then data. With the plan, transmitting to the
  // DIAN without an active payroll enablement answers the existing
  // PAYROLL_PROVIDER_002 with what is missing; the run keeps its state.
  it('F2-R9: plan OK and no DIAN payroll enablement ⇒ PAYROLL_PROVIDER_002 with pending, nothing sent', async () => {
    const run = runFixture({ status: 'approved' });
    const planEmissionGate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
    const { service, prisma, dianProvider } = createService(run, null, planEmissionGate, null);

    const error: any = await RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      () => service.sendToDian(run.id),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PAYROLL_PROVIDER_002');
    expect(error.getStatus()).toBe(412);
    expect(error.message).toMatch(/^Así no va a funcionar la emisión: falta la habilitación de nómina electrónica ante la DIAN\./);
    expect(error.getResponse().details).toEqual({
      family: 'payroll',
      store_id: 2,
      pending: [
        {
          key: 'dian.payroll_enablement',
          label: 'Habilitación de nómina electrónica',
          action_route: '/admin/invoicing/dian-config/payroll',
        },
      ],
      wizard_url: '/admin/fiscal/wizard',
    });
    expect(planEmissionGate.assertIncludes).toHaveBeenCalledTimes(1);
    expect(dianProvider.sendPayroll).not.toHaveBeenCalled();
    expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
  });

  it('F2 (DT-4): plan without payroll AND no enablement ⇒ the plan answers; the data is not read', async () => {
    const run = runFixture({ status: 'approved' });
    const planEmissionGate = { assertIncludes: jest.fn().mockRejectedValue(planDenied()) };
    const { service, prisma } = createService(run, null, planEmissionGate, null);

    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () => service.sendToDian(run.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });
    expect(prisma.withoutScope().dian_configurations.findFirst).not.toHaveBeenCalled();
  });

  it('F2-R9: a draft run without enablement still answers PAYROLL_STATUS_001 (state before data, as before)', async () => {
    const run = runFixture({ status: 'draft' });
    const planEmissionGate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
    const { service } = createService(run, null, planEmissionGate, null);

    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () => service.sendToDian(run.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'PAYROLL_STATUS_001' });
  });

  it('F2-R9: sendAdjustment without enablement ⇒ PAYROLL_PROVIDER_002, provider untouched', async () => {
    const run = runFixture({ status: 'accepted' });
    const planEmissionGate = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
    const { service, dianProvider } = createService(run, null, planEmissionGate, null);

    await expect(
      RequestContextService.run(
        { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
        () =>
          service.sendAdjustment(run.id, 600, {
            cune: 'cune-prev',
            document_number: 'NE-1',
            generation_date: '2026-11-30',
            adjustment_type: '1',
          }),
      ),
    ).rejects.toMatchObject({ errorCode: 'PAYROLL_PROVIDER_002' });
    expect(dianProvider.sendPayroll).not.toHaveBeenCalled();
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

      const sent: any = await RequestContextService.run(requestContext, () =>
        service.send(run.id),
      );

      expect(sent.accounting_warnings).toEqual([
        expect.stringContaining('La DIAN aceptó la nómina, pero su retención'),
      ]);
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      // Acceptance flow still completes and emits accounting event
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'payroll.dian_accepted',
        expect.objectContaining({ payroll_run_id: 50 }),
      );
    });
  });

  describe('QUI-1125 · DT-88: runs approved before withholding tracking', () => {
    const ctx = {
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      is_owner: false,
      is_super_admin: false,
    };
    const CUTOFF = '2026-12-04T15:00:00.000Z';
    const BEFORE = new Date('2026-11-20T10:00:00.000Z');
    const AFTER = new Date('2026-12-05T10:00:00.000Z');

    const oldRun = (overrides: any = {}) => {
      const base = runFixture({ status: 'approved', approved_at: BEFORE, ...overrides });
      base.payroll_items = [
        {
          ...base.payroll_items[0],
          earnings: { total: 1000, base_salary: 1000 },
          deductions: { total: 100, retention: 25 },
        },
      ];
      return base;
    };

    /**
     * Service whose run is a mutable row (updates persist, so a later call sees
     * the marker) and whose `platform_settings` holds the sealed cutoff.
     */
    const setup = (run: any, cutoff: string | null = CUTOFF) => {
      const created = createService(run);
      const { prisma } = created;
      const state = { row: { ...run } };
      prisma.payroll_runs.findFirst = jest.fn(async () => ({ ...state.row }));
      prisma.payroll_runs.update = jest.fn(async ({ data }: any) => {
        state.row = { ...state.row, ...data };
        return { ...state.row };
      });
      const platformSettings = {
        findUnique: jest.fn().mockResolvedValue(
          cutoff ? { value: { sealed_at: cutoff } } : null,
        ),
      };
      prisma.withoutScope = () => ({
        dian_configurations: created.dianConfigurations,
        platform_settings: platformSettings,
      });
      return { ...created, state, platformSettings };
    };

    const errorOf = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (error) {
        return error as VendixHttpException;
      }
      throw new Error('expected an error');
    };

    it('a run approved before the cutoff without its withholding cannot be marked as paid, with a clear Spanish message', async () => {
      const { service, prisma, eventEmitter } = setup(oldRun());

      const error = await errorOf(() =>
        RequestContextService.run(ctx, () => service.pay(50)),
      );

      expect(error.errorCode).toBe('PAYROLL_WHT_REG_001');
      expect(error.getStatus()).toBe(409);
      const message = (error.getResponse() as any).message as string;
      expect(message).toContain('antes de que Vendix registrara la retención');
      expect(message).toContain('«Regularizar retención»');
      // QUI-1144: the notice says where to do it, in the store and in the organization.
      expect(message).toContain('en la tienda, desde el detalle de la nómina');
      expect(message).toContain('en la organización, desde Nómina › Nóminas');
      expect(message).not.toMatch(/#\d|\bid\b|RTE_SALARIOS/);
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
    });

    it('a run approved after the cutoff is paid without a block', async () => {
      const { service, eventEmitter } = setup(oldRun({ approved_at: AFTER }));

      const paid = await RequestContextService.run(ctx, () => service.pay(50));

      expect(paid.status).toBe('paid');
      expect(eventEmitter.emitAsync).toHaveBeenCalledWith('payroll.paid', expect.anything());
    });

    it('old runs that need nothing are not blocked: no retention, already booked, or DIAN accepted', async () => {
      const noRetention = runFixture({ status: 'approved', approved_at: BEFORE });
      const booked = oldRun({ applied_rules: { withholdings_booked: true } });
      const accepted = oldRun({ status: 'accepted', dian_status: 'accepted' });

      for (const run of [noRetention, booked, accepted]) {
        const { service } = setup(run);
        const paid = await RequestContextService.run(ctx, () => service.pay(50));
        expect(paid.status).toBe('paid');
      }
    });

    const expectCutoffBlock = (error: VendixHttpException) => {
      expect(error.errorCode).toBe('PAYROLL_WHT_REG_003');
      expect(error.getStatus()).toBe(409);
      const message = (error.getResponse() as any).message as string;
      expect(message).toContain('No se puede verificar el corte de retención; contacta a soporte');
      expect(message).not.toMatch(/#\d|\bid\b|platform_settings|payroll_withholdings_tracking_from/);
    };

    it('P1 · without the cutoff row the run is not paid (fail closed) and says to contact support', async () => {
      const { service, prisma, eventEmitter } = setup(oldRun(), null);

      expectCutoffBlock(
        await errorOf(() => RequestContextService.run(ctx, () => service.pay(50))),
      );
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('P1 · an unreadable cutoff blocks payment and regularization, and the detail says so', async () => {
      const { service, prisma, platformSettings } = setup(oldRun({ approved_at: AFTER }));
      platformSettings.findUnique.mockRejectedValue(new Error('connection reset'));

      expectCutoffBlock(
        await errorOf(() => RequestContextService.run(ctx, () => service.pay(50))),
      );
      expectCutoffBlock(
        await errorOf(() =>
          RequestContextService.run(ctx, () => service.regularizeWithholdings(50)),
        ),
      );
      const detail = await service.withTransmission(oldRun({ approved_at: AFTER }));
      expect(detail.withholdings_cutoff_unverifiable).toBe(true);
      expect(detail.withholdings_regularization_required).toBe(false);
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('P1 · an invalid sealed value counts as a missing cutoff', async () => {
      const { service, platformSettings } = setup(oldRun());
      platformSettings.findUnique.mockResolvedValue({ value: { sealed_at: 'not-a-date' } });

      expectCutoffBlock(
        await errorOf(() => RequestContextService.run(ctx, () => service.pay(50))),
      );
    });

    it('P1 · without a cutoff, runs that cannot need it (no retention, booked, DIAN accepted) are still paid', async () => {
      const noRetention = runFixture({ status: 'approved', approved_at: BEFORE });
      const booked = oldRun({ applied_rules: { withholdings_booked: true } });
      const accepted = oldRun({ status: 'accepted', dian_status: 'accepted' });

      for (const run of [noRetention, booked, accepted]) {
        const { service } = setup(run, null);
        const paid = await RequestContextService.run(ctx, () => service.pay(50));
        expect(paid.status).toBe('paid');
      }
    });

    it('P1 · with the cutoff present the detail does not flag it', async () => {
      const { service } = setup(oldRun({ approved_at: AFTER }));

      const detail = await service.withTransmission(oldRun({ approved_at: AFTER }));

      expect(detail.withholdings_cutoff_unverifiable).toBe(false);
    });

    it('P2-1 · regularization and DIAN acceptance at the same time book the withholding once, under the same lock', async () => {
      const { service, prisma, state } = setup(oldRun({ status: 'sent', dian_status: 'sent' }));
      // Same advisory lock → the two transactions run one after the other.
      let chain: Promise<unknown> = Promise.resolve();
      prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => {
        const next = chain.then(() => cb(prisma));
        chain = next.catch(() => undefined);
        return next;
      });
      // The regularization holds the lock while the DIAN acceptance arrives.
      let inLock!: () => void;
      const regularizationInLock = new Promise<void>((resolve) => (inLock = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      prisma.$executeRaw = jest.fn(async () => {
        if (prisma.$executeRaw.mock.calls.length === 1) {
          inLock();
          await released;
        }
        return 1;
      });
      // DIAN acceptance carries the run as read before the regularization.
      const stale = { ...state.row };

      const regularizing = RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50),
      );
      await regularizationInLock;
      const accepting = RequestContextService.run(ctx, () =>
        (service as any).persistAcceptedRunWithholdings(stale, 'sent'),
      );
      release();
      const [regularized, accepted] = await Promise.all([regularizing, accepting]);

      expect(regularized.withholdings_regularized_now).toBe(true);
      expect(accepted).toBeNull(); // nothing left to record
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(state.row.applied_rules).toEqual(
        expect.objectContaining({
          withholdings_booked: true,
          withholdings_booked_ids: [900],
          withholdings_regularized: expect.objectContaining({ by_user_id: 9 }),
        }),
      );
      const lockCalls = prisma.$executeRaw.mock.calls.filter(
        ([, key, runId]: any[]) => key === 471209 && runId === 50,
      );
      expect(lockCalls).toHaveLength(2);
    });

    it('P2-1 · DIAN acceptance first: a later regularization is refused and books nothing more', async () => {
      const { service, prisma, auditService, state } = setup(
        oldRun({ status: 'sent', dian_status: 'sent' }),
      );
      const stale = { ...state.row };

      await RequestContextService.run(ctx, () =>
        (service as any).persistAcceptedRunWithholdings(stale, 'sent'),
      );
      const error = await errorOf(() =>
        RequestContextService.run(ctx, () => service.regularizeWithholdings(50)),
      );

      expect(error.errorCode).toBe('PAYROLL_WHT_REG_002');
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(state.row.applied_rules).toEqual(
        expect.objectContaining({ withholdings_booked: true, withholdings_booked_ids: [900] }),
      );
      expect(auditService.logCustom).not.toHaveBeenCalled();
    });

    it('P2-1 · a DIAN acceptance whose run was booked meanwhile (stale copy) books nothing under the lock', async () => {
      const { service, prisma, state } = setup(oldRun({ status: 'sent', dian_status: 'sent' }));
      const stale = { ...state.row };
      state.row = {
        ...state.row,
        applied_rules: { withholdings_booked: true, withholdings_booked_ids: [800] },
      };

      const accepted = await RequestContextService.run(ctx, () =>
        (service as any).persistAcceptedRunWithholdings(stale, 'sent'),
      );

      expect(accepted).toBeNull(); // nothing left to record
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });

    it('P2-2 · a run paid before the cutoff can be regularized retroactively, once, without changing its status', async () => {
      const paidRun = oldRun({ status: 'paid', payment_date: BEFORE });
      const { service, prisma, auditService, state } = setup(paidRun);

      expect(
        (await service.withTransmission(paidRun)).withholdings_regularization_required,
      ).toBe(true);

      const result = await RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50, 'Regularización retroactiva'),
      );
      const again = await RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50),
      );

      expect(result.withholdings_regularized_now).toBe(true);
      expect(result.status).toBe('paid');
      expect(again.withholdings_regularized_now).toBe(false);
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(prisma.accounting_entries.create).not.toHaveBeenCalled();
      expect(state.row.status).toBe('paid');
      expect(state.row.applied_rules).toEqual(
        expect.objectContaining({
          withholdings_booked: true,
          withholdings_regularized: expect.objectContaining({ note: 'Regularización retroactiva' }),
        }),
      );
      expect(auditService.logCustom).toHaveBeenCalledTimes(1);
    });

    it('the run detail says whether it needs regularizing', async () => {
      const old = setup(oldRun());
      const recent = setup(oldRun({ approved_at: AFTER }));

      expect(
        (await old.service.withTransmission(oldRun())).withholdings_regularization_required,
      ).toBe(true);
      expect(
        (await recent.service.withTransmission(oldRun({ approved_at: AFTER })))
          .withholdings_regularization_required,
      ).toBe(false);
    });

    it('«Regularizar retención» books the withholding once with a trail, and then the run can be paid without booking it again', async () => {
      const { service, prisma, auditService, state } = setup(oldRun());

      const result = await RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50, '  Revisado con el contador  '),
      );

      expect(result.withholdings_regularized_now).toBe(true);
      expect(result.withholdings_regularization_required).toBe(false);
      expect(result.status).toBe('approved');
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(prisma.withholding_calculations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          concept_id: 33,
          role: 'practiced',
          counterparty_type: 'employee',
          withholding_type: 'retefuente',
          year: 2026,
        }),
      });
      expect(prisma.$executeRaw).toHaveBeenCalled();
      expect(state.row.applied_rules).toEqual(
        expect.objectContaining({
          withholdings_booked: true,
          withholdings_booked_ids: [900],
          withholdings_regularized: expect.objectContaining({
            by_user_id: 9,
            tracking_from: CUTOFF,
            note: 'Revisado con el contador',
          }),
        }),
      );
      expect(auditService.logCustom).toHaveBeenCalledWith(
        9,
        'payroll_run.withholdings_regularized',
        expect.anything(),
        expect.objectContaining({
          payroll_run_id: 50,
          withholding_calculation_ids: [900],
          total_retention: 25,
          note: 'Revisado con el contador',
        }),
        50,
      );

      const paid = await RequestContextService.run(ctx, () => service.pay(50));
      expect(paid.status).toBe('paid');
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
    });

    it('regularizing twice is idempotent: the second call books nothing and leaves no second trail', async () => {
      const { service, prisma, auditService } = setup(oldRun());

      await RequestContextService.run(ctx, () => service.regularizeWithholdings(50));
      const again = await RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50),
      );

      expect(again.withholdings_regularized_now).toBe(false);
      expect(prisma.withholding_calculations.create).toHaveBeenCalledTimes(1);
      expect(auditService.logCustom).toHaveBeenCalledTimes(1);
    });

    it('two regularizations at once: the one that finds the marker under the lock books nothing', async () => {
      const { service, prisma, auditService, state } = setup(oldRun());
      // The first read (outside the lock) sees no marker; the read inside the
      // transaction sees the marker another request just wrote.
      prisma.payroll_runs.findFirst = jest
        .fn()
        .mockResolvedValueOnce({ ...state.row })
        .mockResolvedValueOnce({
          ...state.row,
          applied_rules: { withholdings_booked: true, withholdings_booked_ids: [800] },
        })
        .mockResolvedValue({ ...state.row });

      const result = await RequestContextService.run(ctx, () =>
        service.regularizeWithholdings(50),
      );

      expect(result.withholdings_regularized_now).toBe(false);
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
      expect(prisma.payroll_runs.update).not.toHaveBeenCalled();
      expect(auditService.logCustom).not.toHaveBeenCalled();
    });

    it('a run that does not need it is refused with a clear message', async () => {
      const { service, prisma } = setup(oldRun({ approved_at: AFTER }));

      const error = await errorOf(() =>
        RequestContextService.run(ctx, () => service.regularizeWithholdings(50)),
      );

      expect(error.errorCode).toBe('PAYROLL_WHT_REG_002');
      const message = (error.getResponse() as any).message as string;
      expect(message).toContain('no necesita regularizar su retención');
      // P2-2: it does not claim a withholding is booked when it may not be.
      expect(message).not.toContain('ya está registrada');
      expect(prisma.withholding_calculations.create).not.toHaveBeenCalled();
    });

    it('without the labor withholding concept nothing is marked and the message says what to create', async () => {
      const { service, prisma, state } = setup(oldRun());
      prisma.withholding_concepts.findFirst = jest.fn().mockResolvedValue(null);

      const error = await errorOf(() =>
        RequestContextService.run(ctx, () => service.regularizeWithholdings(50)),
      );

      expect(error.errorCode).toBe('WHT_CONCEPT_NOT_FOUND');
      const message = (error.getResponse() as any).message as string;
      expect(message).toContain('«Salarios y pagos laborales»');
      expect(message).not.toMatch(/#\d|RTE_SALARIOS/);
      expect(state.row.applied_rules).toBeUndefined();
      await expect(
        RequestContextService.run(ctx, () => service.pay(50)),
      ).rejects.toMatchObject({ errorCode: 'PAYROLL_WHT_REG_001' });
    });
  });
});

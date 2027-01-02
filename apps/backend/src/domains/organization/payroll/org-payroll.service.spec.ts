import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WITHHOLDING_CONCEPTS_PLACE_ES } from '../../store/payroll/payroll-runs/payroll-flow.service';
import { OrgPayrollService } from './org-payroll.service';

/**
 * F7b · T7.3 (F7-R1, F7-R12..R15): the organization operates payroll through
 * the store services, inside a child store context, and never sees a resource
 * of another organization.
 */
describe('OrgPayrollService (F7b)', () => {
  const ORG = 10;
  const orgContext = (): RequestContext => ({
    user_id: 7,
    organization_id: ORG,
    store_id: undefined,
    app_type: 'ORG_ADMIN',
    roles: ['owner'],
    permissions: ['organization:payroll:runs:manage'],
    is_super_admin: false,
    is_owner: true,
  });
  const inOrg = <T>(cb: () => Promise<T>) =>
    RequestContextService.runIsolated(orgContext(), cb);

  const stores = [
    { id: 1, name: 'Norte' },
    { id: 2, name: 'Sur' },
  ];

  const denial = () =>
    new VendixHttpException(
      ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
      'Tu plan no incluye la nómina electrónica.',
      { reason: 'emission' },
    );

  const build = (
    opts: {
      scope?: 'STORE' | 'ORGANIZATION';
      run?: Record<string, unknown> | null;
      items?: Array<Record<string, unknown>>;
      blockedStores?: number[];
      suspendedStores?: number[];
      existingOrgRun?: boolean;
      ready?: boolean;
      employeePrimaryStore?: { id: number; name: string } | null;
      novelty?: { id: number; store_id: number | null } | null;
      settlement?: { id: number; store_id: number | null } | null;
      accrualEntry?: { id: number; store: { id: number; name: string } | null } | null;
      accrualLines?: Array<{ third_party_id: number; store: { id: number; name: string } | null }>;
      regularizationStates?: Record<number, string>;
    } = {},
  ) => {
    const seen: Record<string, unknown> = {};
    const run =
      opts.run === undefined
        ? { id: 50, organization_id: ORG, store_id: null, status: 'approved', send_status: 'not_applicable' }
        : opts.run;
    const orgPrisma = {
      payroll_runs: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          if (where.period_start !== undefined) {
            return opts.existingOrgRun ? { id: 9 } : null;
          }
          return run && where.organization_id === ORG && where.id === run.id ? run : null;
        }),
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
      payroll_items: { findMany: jest.fn(async () => opts.items ?? []) },
      payroll_novelties: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          opts.novelty && where.organization_id === ORG && where.id === opts.novelty.id ? opts.novelty : null,
        ),
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
      accounting_entries: { findFirst: jest.fn(async () => opts.accrualEntry ?? null) },
      accounting_entry_lines: { findMany: jest.fn(async () => opts.accrualLines ?? []) },
      employees: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          where.organization_id === ORG && where.id === 3
            ? {
                id: 3,
                first_name: 'Ana',
                last_name: 'Pérez',
                employee_stores: opts.employeePrimaryStore
                  ? [
                      {
                        store_id: opts.employeePrimaryStore.id,
                        is_primary: true,
                        status: 'active',
                        store: opts.employeePrimaryStore,
                      },
                    ]
                  : [],
              }
            : null,
        ),
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
    };
    const tx = {
      employee_stores: { updateMany: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
      payroll_runs: orgPrisma.payroll_runs,
      $executeRaw: jest.fn(async () => 1),
    };
    const globalPrisma = {
      tx,
      $transaction: jest.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      payroll_settlements: {
        findFirst: jest.fn(async ({ where }: { where: { id: number; organization_id: number } }) =>
          opts.settlement && where.organization_id === ORG && where.id === opts.settlement.id
            ? opts.settlement
            : null,
        ),
      },
      employees: {
        findFirst: jest.fn(async ({ where }: { where: { id: number; organization_id: number } }) =>
          where.organization_id === ORG && where.id === 3 ? { id: 3 } : null,
        ),
        // Sin tienda activa: 7 quedó así al deshacer su importación; 8, por otra razón.
        findMany: jest.fn(async () => [{ id: 7 }, { id: 8 }]),
      },
      import_run_items: { findMany: jest.fn(async () => [{ entity_id: 7 }]) },
      stores: {
        findFirst: jest.fn(async ({ where }: { where: { id: number; organization_id: number } }) =>
          where.organization_id === ORG ? (stores.find((s) => s.id === where.id) ?? null) : null,
        ),
      },
    };
    const fiscalScope = { getFiscalScope: jest.fn(async () => opts.scope ?? 'ORGANIZATION') };
    const employees = {
      create: jest.fn(async () => ({ id: 3 })),
      update: jest.fn(async () => ({ id: 3 })),
      terminate: jest.fn(async () => ({ id: 3 })),
      assignPrimaryStore: jest.fn(async () => undefined),
    };
    const runs = {
      create: jest.fn(async (dto: Record<string, unknown>) => {
        seen.createStore = RequestContextService.getStoreId();
        seen.createDto = dto;
        return { id: 51 };
      }),
      findOne: jest.fn(async () => ({ id: 50, store_id: null, payroll_items: [] })),
      remove: jest.fn(async () => undefined),
    };
    const flow = {
      calculate: jest.fn(async () => {
        seen.calculateStore = RequestContextService.getStoreId();
        return { id: 50 };
      }),
      approve: jest.fn(async () => ({ id: 50 })),
      pay: jest.fn(async () => ({ id: 50 })),
      cancel: jest.fn(async () => ({ id: 50 })),
      revertApproval: jest.fn(async () => ({ id: 50 })),
      getDianStatus: jest.fn(async () => ({})),
      withTransmission: jest.fn(async (r: unknown) => r),
      canTransmitPayroll: jest.fn(async (r: { store_id: number | null }) => {
        seen.transmitStores = [
          ...((seen.transmitStores as unknown[]) ?? []),
          RequestContextService.getStoreId() ?? null,
        ];
        return r.store_id === 10;
      }),
      sendToDian: jest.fn(async () => ({ dian_summary: { sent: 1 } })),
      regularizeWithholdings: jest.fn(async () => {
        seen.regularizeStore = RequestContextService.getStoreId();
        return { id: 50, withholdings_regularized_now: true };
      }),
      getWithholdingsRegularizationState: jest.fn(
        async (r: { id: number }) => opts.regularizationStates?.[r.id] ?? 'not_needed',
      ),
    };
    const planGate = {
      assertIncludes: jest.fn(async (_family: string, ctx: { store_id: number }) => {
        if ((opts.blockedStores ?? []).includes(ctx.store_id)) throw denial();
      }),
    };
    const storeGate = {
      assertStoreOperable: jest.fn(async (id: number) => {
        if ((opts.suspendedStores ?? []).includes(id)) {
          throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_004);
        }
      }),
    };
    const readiness = {
      isProcessReady: jest.fn(async () => ({
        ready: opts.ready ?? true,
        action_label: 'liquidar la nómina',
        missing: [{ code: 'x', message: 'Falta un empleado activo.' }],
      })),
    };
    const novelties = {
      create: jest.fn(async () => ({ id: 70 })),
      update: jest.fn(async () => ({ id: 70 })),
      remove: jest.fn(async () => undefined),
      findOne: jest.fn(async () => ({ id: 70 })),
    };
    const settlementFlow = {
      createAndCalculate: jest.fn(async () => ({ id: 80 })),
      recalculate: jest.fn(async () => ({ id: 80 })),
      approve: jest.fn(async () => ({ id: 80 })),
      pay: jest.fn(async () => ({ id: 80 })),
      cancel: jest.fn(async () => ({ id: 80 })),
    };
    const service = new OrgPayrollService(
      orgPrisma as never,
      globalPrisma as never,
      fiscalScope as never,
      employees as never,
      runs as never,
      flow as never,
      novelties as never,
      { locateInOrganization: jest.fn(), findAllOfOrganization: jest.fn(), findOne: jest.fn() } as never,
      settlementFlow as never,
      planGate as never,
      readiness as never,
      storeGate as never,
    );
    return {
      service,
      orgPrisma,
      globalPrisma,
      employees,
      runs,
      flow,
      novelties,
      settlementFlow,
      planGate,
      readiness,
      storeGate,
      seen,
    };
  };

  const expectHttp = async (promise: Promise<unknown>, status: number, code?: string, message?: string) => {
    const error = await promise.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(status);
    if (code) expect((error as VendixHttpException).errorCode).toBe(code);
    if (message) expect(JSON.stringify((error as VendixHttpException).getResponse())).toContain(message);
  };

  describe('tenant isolation (F7-R1)', () => {
    it('a run of another organization answers 404 without calling the store services', async () => {
      const { service, flow, runs } = build({ run: null });
      await inOrg(async () => {
        await expectHttp(service.getRun(999), 404, 'PAYROLL_FIND_002');
        await expectHttp(service.calculate(999), 404, 'PAYROLL_FIND_002');
        await expectHttp(service.sendToDian(999), 404, 'PAYROLL_FIND_002');
      });
      expect(flow.calculate).not.toHaveBeenCalled();
      expect(flow.sendToDian).not.toHaveBeenCalled();
      expect(runs.findOne).not.toHaveBeenCalled();
    });

    it('an employee of another organization answers 404 on update and terminate', async () => {
      const { service, employees } = build();
      await inOrg(async () => {
        await expectHttp(service.updateEmployee(77, { base_salary: 1 } as never), 404, 'PAYROLL_FIND_001');
        await expectHttp(service.terminateEmployee(77), 404, 'PAYROLL_FIND_001');
      });
      expect(employees.update).not.toHaveBeenCalled();
      expect(employees.terminate).not.toHaveBeenCalled();
    });

    it('a store of another organization answers 404 when creating an employee or a run', async () => {
      const { service, employees, runs } = build({ scope: 'STORE' });
      await inOrg(async () => {
        await expectHttp(service.createEmployee({ primary_store_id: 99 } as never), 404, 'STORE_FIND_001');
        await expectHttp(
          service.createRun({ store_id: 99, frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' } as never),
          404,
          'STORE_FIND_001',
        );
      });
      expect(employees.create).not.toHaveBeenCalled();
      expect(runs.create).not.toHaveBeenCalled();
    });

    it('creating an employee runs the store service inside the child context of the chosen store', async () => {
      const { service, employees } = build();
      let seenStore: number | undefined;
      employees.create.mockImplementation(async () => {
        seenStore = RequestContextService.getStoreId();
        return { id: 3 };
      });
      await inOrg(() => service.createEmployee({ primary_store_id: 2, first_name: 'Ana' } as never));
      expect(seenStore).toBe(2);
      expect(employees.create).toHaveBeenCalledWith(expect.not.objectContaining({ primary_store_id: 2 }));
    });
  });

  it('quien salió al deshacer su importación no está en la lista de la organización (QUI-1471)', async () => {
    const { service, orgPrisma } = build();
    await inOrg(() => service.listEmployees({ status: 'active' } as never));
    const where = expect.objectContaining({ organization_id: ORG, status: 'active', id: { notIn: [7] } });
    expect(orgPrisma.employees.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(orgPrisma.employees.count).toHaveBeenCalledWith({ where });
  });

  describe('primary store of an employee (F7-R13)', () => {
    it('assigns the chosen store as the only primary store, scoped to the organization', async () => {
      const { service, globalPrisma } = build();
      await inOrg(() => service.updateEmployee(3, { primary_store_id: 2 } as never));
      expect(globalPrisma.employees.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 3, organization_id: ORG } }),
      );
      expect(globalPrisma.tx.employee_stores.updateMany).toHaveBeenCalledWith({
        where: { employee_id: 3, is_primary: true, store_id: { not: 2 } },
        data: { is_primary: false },
      });
      expect(globalPrisma.tx.employee_stores.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { employee_id_store_id: { employee_id: 3, store_id: 2 } },
          update: { is_primary: true, status: 'active' },
        }),
      );
    });

    it('a store of another organization never touches the employee stores', async () => {
      const { service, globalPrisma } = build();
      await inOrg(() =>
        expectHttp(service.updateEmployee(3, { primary_store_id: 99 } as never), 404, 'STORE_FIND_001'),
      );
      expect(globalPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('one run per period in ORGANIZATION mode (F7-R12)', () => {
    const dto = { frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' } as never;

    it('a second run of the same period is rejected with the exact message', async () => {
      const { service, runs } = build({ existingOrgRun: true });
      await inOrg(() =>
        expectHttp(
          service.createRun(dto),
          409,
          'PAYROLL_ORG_PERIOD_DUP_001',
          'Ya existe la nómina de diciembre de 2026 de la organización.',
        ),
      );
      expect(runs.create).not.toHaveBeenCalled();
    });

    it('the first run is created for the organization: no store, no store in context', async () => {
      const { service, seen } = build();
      await inOrg(() => service.createRun({ ...(dto as object), store_id: 2 } as never));
      expect(seen.createStore).toBeUndefined();
      expect(seen.createDto).not.toHaveProperty('store_id', 2);
    });

    it('in STORE mode the run belongs to the chosen store and needs it', async () => {
      const { service, seen } = build({ scope: 'STORE' });
      await inOrg(async () => {
        await expectHttp(service.createRun(dto), 400, 'PAYROLL_VALIDATE_001');
        await service.createRun({ ...(dto as object), store_id: 1 } as never);
      });
      expect(seen.createStore).toBe(1);
    });
  });

  describe('employee without primary store (F7-R13)', () => {
    const items = [
      {
        id: 1,
        employee_id: 3,
        dian_status: 'not_applicable',
        total_earnings: 100,
        total_deductions: 10,
        total_employer_costs: 20,
        net_pay: 90,
        employee: { id: 3, first_name: 'Ana', last_name: 'Pérez', employee_stores: [] },
      },
      {
        id: 2,
        employee_id: 4,
        dian_status: 'not_applicable',
        total_earnings: 200,
        total_deductions: 20,
        total_employer_costs: 40,
        net_pay: 180,
        employee: {
          id: 4,
          first_name: 'Luis',
          last_name: 'Gómez',
          employee_stores: [{ store_id: 2, is_primary: true, status: 'active', store: { id: 2, name: 'Sur' } }],
        },
      },
    ];

    it('is a pending item that does not block calculating, and its cost goes to «Sin establecimiento»', async () => {
      const { service, flow } = build({ items });
      const result = (await inOrg(() => service.calculate(50))) as {
        store_breakdown: {
          stores: Array<{ store_name: string; total_employer_costs: number }>;
          unassigned: { label: string; employee_count: number; total_employer_costs: number } | null;
          pending: Array<{ message: string }>;
        };
      };
      expect(flow.calculate).toHaveBeenCalledWith(50);
      expect(result.store_breakdown.pending.map((p) => p.message)).toEqual(['Asigna la tienda de Ana Pérez']);
      expect(result.store_breakdown.unassigned).toMatchObject({
        label: 'Sin establecimiento',
        employee_count: 1,
        total_employer_costs: 20,
      });
      expect(result.store_breakdown.stores).toEqual([
        expect.objectContaining({ store_name: 'Sur', total_employer_costs: 40 }),
      ]);
    });
  });

  describe('DIAN transmission per employee (F7-R15, conservative while P-F7.1 is open)', () => {
    const item = (id: number, name: string, store: { id: number; name: string } | null, dian = 'not_applicable') => ({
      id,
      employee_id: id,
      dian_status: dian,
      employee: {
        id,
        first_name: name,
        last_name: 'X',
        employee_stores: store ? [{ store_id: store.id, is_primary: true, status: 'active', store }] : [],
      },
    });

    it('judges each employee with the plan of their primary store and sends nothing if one store lacks it', async () => {
      const { service, flow, planGate } = build({
        blockedStores: [2],
        items: [item(1, 'Ana', stores[0]), item(2, 'Beto', stores[1])],
      });
      const error = await inOrg(() => service.sendToDian(50)).then(
        () => null,
        (e) => e,
      );
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(JSON.stringify(error.getResponse())).toContain('el plan de Sur no incluye la nómina electrónica');
      expect(flow.sendToDian).not.toHaveBeenCalled();
      // one verdict per store, never the «any store has emission» rule of the organization
      expect(planGate.assertIncludes).toHaveBeenCalledWith('payroll', { organization_id: ORG, store_id: 1 });
      expect(planGate.assertIncludes).toHaveBeenCalledWith('payroll', { organization_id: ORG, store_id: 2 });
      expect(planGate.assertIncludes).not.toHaveBeenCalledWith('payroll', { organization_id: ORG, store_id: null });
    });

    it('transmits the whole run when every primary store includes payroll', async () => {
      const { service, flow } = build({
        items: [item(1, 'Ana', stores[0]), item(2, 'Beto', stores[1])],
      });
      await inOrg(() => service.sendToDian(50));
      expect(flow.sendToDian).toHaveBeenCalledWith(50);
    });

    it('an employee without primary store blocks the transmission with a readable task', async () => {
      const { service, flow } = build({ items: [item(1, 'Ana', stores[0]), item(3, 'Caro', null)] });
      await inOrg(() =>
        expectHttp(service.sendToDian(50), 409, 'PAYROLL_STATUS_001'),
      );
      expect(flow.sendToDian).not.toHaveBeenCalled();
    });

    it('B2: a primary store with a blocked subscription stops the transmission', async () => {
      const { service, flow } = build({
        suspendedStores: [2],
        items: [item(1, 'Ana', stores[0]), item(2, 'Beto', stores[1])],
      });
      await inOrg(() => expectHttp(service.sendToDian(50), 403, 'SUBSCRIPTION_004'));
      expect(flow.sendToDian).not.toHaveBeenCalled();
    });

    it('a run of a store is judged by that store only: no per-employee skipping', async () => {
      const { service, flow } = build({ run: { id: 50, organization_id: ORG, store_id: 2, status: 'approved' } });
      await inOrg(() => service.sendToDian(50));
      expect(flow.sendToDian).toHaveBeenCalledWith(50);
    });
  });

  describe('B2 · subscription gate on every store write from the organization (P1-1)', () => {
    const SUR = stores[1];
    const blocked = { suspendedStores: [SUR.id] };
    const storeRun = { id: 50, organization_id: ORG, store_id: SUR.id, status: 'calculated', send_status: 'not_applicable' };
    const deny = (p: Promise<unknown>) => expectHttp(p, 403, 'SUBSCRIPTION_004');

    it('employees: create in a blocked store, update or terminate an employee of a blocked store, or move one into it', async () => {
      const { service, employees, globalPrisma } = build({ ...blocked, employeePrimaryStore: SUR });
      await inOrg(async () => {
        await deny(service.createEmployee({ primary_store_id: SUR.id, first_name: 'Ana' } as never));
        await deny(service.updateEmployee(3, { base_salary: 1 } as never));
        await deny(service.terminateEmployee(3));
      });
      expect(employees.create).not.toHaveBeenCalled();
      expect(employees.update).not.toHaveBeenCalled();
      expect(employees.terminate).not.toHaveBeenCalled();

      const moving = build({ ...blocked, employeePrimaryStore: stores[0] });
      await inOrg(() => deny(moving.service.updateEmployee(3, { primary_store_id: SUR.id } as never)));
      expect(moving.globalPrisma.$transaction).not.toHaveBeenCalled();
      expect(globalPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('runs of a store: create, delete, calculate, approve, revert, mark paid and cancel answer the store 403', async () => {
      const { service, runs, flow } = build({ ...blocked, scope: 'STORE', run: storeRun });
      await inOrg(async () => {
        await deny(
          service.createRun({ store_id: SUR.id, frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' } as never),
        );
        await deny(service.deleteRun(50));
        await deny(service.calculate(50));
        await deny(service.approve(50));
        await deny(service.revertApproval(50, 'error'));
        await deny(service.markPaid(50));
        await deny(service.cancel(50));
      });
      expect(runs.create).not.toHaveBeenCalled();
      expect(runs.remove).not.toHaveBeenCalled();
      for (const fn of [flow.calculate, flow.approve, flow.revertApproval, flow.pay, flow.cancel]) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('reads of a blocked store stay open (detail and DIAN status)', async () => {
      const { service, runs, storeGate } = build({ ...blocked, run: storeRun });
      await inOrg(async () => {
        await service.getRun(50);
        await service.getDianStatus(50);
      });
      expect(runs.findOne).toHaveBeenCalledWith(50);
      expect(storeGate.assertStoreOperable).not.toHaveBeenCalled();
    });

    it('novelties: create for an employee of a blocked store, update and delete a novelty of that store', async () => {
      const { service, novelties } = build({ ...blocked, employeePrimaryStore: SUR, novelty: { id: 70, store_id: SUR.id } });
      await inOrg(async () => {
        await deny(service.createNovelty({ employee_id: 3, novelty_type: 'bonus' } as never));
        await deny(service.updateNovelty(70, { notes: 'x' } as never));
        await deny(service.removeNovelty(70));
      });
      expect(novelties.create).not.toHaveBeenCalled();
      expect(novelties.update).not.toHaveBeenCalled();
      expect(novelties.remove).not.toHaveBeenCalled();
    });

    it('settlements: create, recalculate, approve, pay and cancel of a blocked store answer the store 403', async () => {
      const { service, settlementFlow } = build({
        ...blocked,
        employeePrimaryStore: SUR,
        settlement: { id: 80, store_id: SUR.id },
      });
      await inOrg(async () => {
        await deny(service.createSettlement({ employee_id: 3 } as never));
        await deny(service.recalculateSettlement(80));
        await deny(service.approveSettlement(80, {} as never));
        await deny(service.paySettlement(80));
        await deny(service.cancelSettlement(80));
      });
      for (const fn of Object.values(settlementFlow)) expect(fn).not.toHaveBeenCalled();
    });

    it('an operable store writes normally, and the gate is asked for that store before entering its context', async () => {
      const { service, flow, storeGate } = build({ run: { ...storeRun, store_id: 1 } });
      await inOrg(() => service.calculate(50));
      expect(storeGate.assertStoreOperable).toHaveBeenCalledWith(1);
      expect(flow.calculate).toHaveBeenCalledWith(50);
    });

    it('a run of the organization (no store) is not judged by any store subscription', async () => {
      const { service, flow, storeGate } = build({ ...blocked });
      await inOrg(() => service.calculate(50));
      expect(flow.calculate).toHaveBeenCalledWith(50);
      expect(storeGate.assertStoreOperable).not.toHaveBeenCalled();
    });
  });

  describe('one organization run per period is atomic (P2-1)', () => {
    it('two simultaneous clicks create ONE run; the second gets the 409 with the period', async () => {
      const { service, globalPrisma, orgPrisma, runs } = build();
      // Simulates Postgres: the advisory lock serializes the transactions and
      // the run inserted by the first is visible to the second after commit.
      const created: Array<Record<string, unknown>> = [];
      let queue = Promise.resolve();
      globalPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => {
        let release!: () => void;
        const previous = queue;
        queue = new Promise<void>((r) => (release = r));
        const tx = {
          $executeRaw: jest.fn(async () => {
            await previous;
            return 1;
          }),
          payroll_runs: orgPrisma.payroll_runs,
        };
        try {
          return await cb(tx);
        } finally {
          release();
        }
      });
      orgPrisma.payroll_runs.findFirst.mockImplementation(async () => (created.length ? { id: 51 } : null));
      runs.create.mockImplementation(async (dto: Record<string, unknown>) => {
        await new Promise((r) => setTimeout(r, 5));
        created.push(dto);
        return { id: 51 };
      });
      const dto = { frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' } as never;

      const results = await inOrg(() =>
        Promise.allSettled([service.createRun(dto), service.createRun(dto)]),
      );

      expect(created).toHaveLength(1);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(VendixHttpException);
      expect(rejected.reason.getStatus()).toBe(409);
      expect(rejected.reason.errorCode).toBe('PAYROLL_ORG_PERIOD_DUP_001');
      expect(JSON.stringify(rejected.reason.getResponse())).toContain(
        'Ya existe la nómina de diciembre de 2026 de la organización.',
      );
    });

    it('locks per organization before checking the period', async () => {
      const { service, globalPrisma } = build();
      await inOrg(() =>
        service.createRun({ frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' } as never),
      );
      const sql = (globalPrisma.tx.$executeRaw.mock.calls[0] as unknown[])[0] as TemplateStringsArray;
      expect(sql.join('?')).toContain('pg_advisory_xact_lock');
      expect((globalPrisma.tx.$executeRaw.mock.calls[0] as unknown[]).slice(1)).toEqual([471208, ORG]);
    });
  });

  describe('cost by store of a booked run uses the F9 line dimension (P2-2)', () => {
    // Luis was in Sur when the run was booked and now has Norte as primary.
    const items = [
      {
        id: 2,
        employee_id: 4,
        total_earnings: 200,
        total_deductions: 20,
        total_employer_costs: 40,
        net_pay: 180,
        employee: {
          id: 4,
          first_name: 'Luis',
          last_name: 'Gómez',
          employee_stores: [{ store_id: 1, is_primary: true, status: 'active', store: stores[0] }],
        },
      },
    ];

    it('a booked (paid) run keeps the store of its entry lines when the employee moves', async () => {
      const { service, orgPrisma } = build({
        items,
        accrualEntry: { id: 900, store: null },
        accrualLines: [{ third_party_id: 4, store: stores[1] }],
      });
      const breakdown = await inOrg(() => service.storeBreakdown(50));
      expect(orgPrisma.accounting_entries.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: { not: 'voided' },
            OR: [
              { source_type: 'payroll.approved', source_id: 50 },
              // Causación de una nómina revertida y aprobada de nuevo (QUI-1419).
              { source_type: 'payroll.reapproved', source_document_type: 'payroll_run', source_document_id: 50 },
            ],
          },
        }),
      );
      expect(breakdown.stores).toEqual([
        expect.objectContaining({ store_id: 2, store_name: 'Sur', total_employer_costs: 40 }),
      ]);
      expect(breakdown.unassigned).toBeNull();
    });

    it('a booked line without store reads the entry header store, else «Sin establecimiento» without a task', async () => {
      const header = build({ items, accrualEntry: { id: 900, store: stores[1] }, accrualLines: [{ third_party_id: 4, store: null }] });
      const withHeader = await inOrg(() => header.service.storeBreakdown(50));
      expect(withHeader.stores).toEqual([expect.objectContaining({ store_name: 'Sur' })]);

      const none = build({ items, accrualEntry: { id: 900, store: null }, accrualLines: [{ third_party_id: 4, store: null }] });
      const withoutStore = await inOrg(() => none.service.storeBreakdown(50));
      expect(withoutStore.stores).toEqual([]);
      expect(withoutStore.unassigned).toMatchObject({ label: 'Sin establecimiento', employee_count: 1 });
      expect(withoutStore.pending).toEqual([]);
    });

    it('a run not booked yet goes by the current primary store', async () => {
      const { service } = build({ items });
      const breakdown = await inOrg(() => service.storeBreakdown(50));
      expect(breakdown.stores).toEqual([expect.objectContaining({ store_name: 'Norte' })]);
    });
  });

  it.each([
    [1, 'Retención en la fuente (elige la tienda de esta nómina en «Establecimiento»)'],
    [null, 'Retención en la fuente'],
  ])('QUI-1417: the notices send to the tab of the organization (run of store %s)', async (store_id, place) => {
    const { service, flow } = build({
      run: { id: 50, organization_id: ORG, store_id, status: 'approved', send_status: 'not_applicable' },
    });
    const warned = {
      accounting_warnings: [`Falta el concepto: créalo en ${WITHHOLDING_CONCEPTS_PLACE_ES}. El código es libre.`],
    };
    for (const method of ['approve', 'pay', 'getDianStatus', 'sendToDian'] as const) {
      flow[method].mockResolvedValue(warned as never);
    }
    const answers = [
      await inOrg(() => service.approve(50)),
      await inOrg(() => service.markPaid(50)),
      await inOrg(() => service.getDianStatus(50)),
      await inOrg(() => service.sendToDian(50)),
    ];
    for (const answer of answers) {
      expect((answer as { accounting_warnings?: string[] }).accounting_warnings).toEqual([
        `Falta el concepto: créalo en Contabilidad → Retenciones y declaraciones → ${place}. El código es libre.`,
      ]);
    }
  });

  it('QUI-1417: the list says which runs can be transmitted, asked once per store in its context', async () => {
    const { service, orgPrisma, seen } = build({});
    const run = (id: number, store_id: number | null) => ({
      id,
      organization_id: ORG,
      store_id,
      accounting_entity_id: 7,
    });
    orgPrisma.payroll_runs.findMany.mockResolvedValueOnce([
      run(1, 10),
      run(2, 10),
      run(3, 20),
      run(4, null),
    ] as never);
    const { data } = await inOrg(() => service.listRuns({} as never));
    expect(data.map((r) => r.can_transmit)).toEqual([true, true, false, false]);
    expect(seen.transmitStores).toEqual([10, 20, null]);
  });

  describe('plan gate only on DIAN transmission (F7-R15, R10)', () => {
    it('calculate, approve, mark-paid, cancel and revert never ask for the plan', async () => {
      const { service, planGate, flow } = build({ items: [] });
      await inOrg(async () => {
        await service.calculate(50);
        await service.approve(50);
        await service.markPaid(50);
        await service.cancel(50);
        await service.revertApproval(50, 'error');
      });
      expect(flow.approve).toHaveBeenCalledWith(50);
      expect(flow.pay).toHaveBeenCalledWith(50);
      expect(planGate.assertIncludes).not.toHaveBeenCalled();
    });

    it('calculate and approve answer the readiness 422 of the store when the setup is missing', async () => {
      const { service, flow } = build({ ready: false });
      await inOrg(async () => {
        await expectHttp(service.calculate(50), 422, 'FISCAL_PROCESS_NOT_READY', 'Falta un empleado activo.');
        await expectHttp(service.approve(50), 422, 'FISCAL_PROCESS_NOT_READY');
      });
      expect(flow.calculate).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1144 · regularize withholdings from the organization', () => {
    const SUR = stores[1];
    const storeRun = { id: 50, organization_id: ORG, store_id: SUR.id, status: 'approved', send_status: 'not_applicable' };

    it('regularizes a blocked run of a store inside that store context, with the note', async () => {
      const { service, flow, storeGate, seen } = build({ run: storeRun });
      const result = await inOrg(() => service.regularizeWithholdings(50, 'revisado con el contador'));
      expect(flow.regularizeWithholdings).toHaveBeenCalledWith(50, 'revisado con el contador');
      expect(seen.regularizeStore).toBe(SUR.id);
      expect(storeGate.assertStoreOperable).toHaveBeenCalledWith(SUR.id);
      expect(result).toEqual(expect.objectContaining({ withholdings_regularized_now: true }));
    });

    it('a run of the organization (no store) is regularized without a store in context', async () => {
      const { service, flow, storeGate, seen } = build();
      await inOrg(() => service.regularizeWithholdings(50));
      expect(flow.regularizeWithholdings).toHaveBeenCalledWith(50, undefined);
      expect(seen.regularizeStore).toBeUndefined();
      expect(storeGate.assertStoreOperable).not.toHaveBeenCalled();
    });

    it.each([
      [SUR.id, 'Retención en la fuente (elige la tienda de esta nómina en «Establecimiento»)'],
      [null, 'Retención en la fuente'],
    ])('QUI-1417: without the concept, the error sends to the tab of the organization (run of store %s)', async (store_id, place) => {
      const { service, flow } = build({ run: { ...storeRun, store_id } });
      flow.regularizeWithholdings.mockRejectedValueOnce(
        new VendixHttpException(
          ErrorCodes.WHT_CONCEPT_NOT_FOUND,
          `No se pudo registrar la retención. Falta el concepto: créalo en ${WITHHOLDING_CONCEPTS_PLACE_ES}. El código es libre.`,
        ),
      );
      const error = await inOrg(() => service.regularizeWithholdings(50)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      const http = error as VendixHttpException;
      expect(http.errorCode).toBe(ErrorCodes.WHT_CONCEPT_NOT_FOUND.code);
      expect(http.getStatus()).toBe(ErrorCodes.WHT_CONCEPT_NOT_FOUND.httpStatus);
      expect((http.getResponse() as { message: string }).message).toBe(
        `No se pudo registrar la retención. Falta el concepto: créalo en Contabilidad → Retenciones y declaraciones → ${place}. El código es libre.`,
      );
    });

    it('any other error of regularizing passes unchanged', async () => {
      const { service, flow } = build({ run: storeRun });
      const original = new VendixHttpException(ErrorCodes.PAYROLL_WHT_REG_002);
      flow.regularizeWithholdings.mockRejectedValueOnce(original);
      const error = await inOrg(() => service.regularizeWithholdings(50)).catch((e: unknown) => e);
      expect(error).toBe(original);
    });

    it('a run of another organization answers 404 and books nothing', async () => {
      const { service, flow } = build({ run: null });
      await inOrg(() => expectHttp(service.regularizeWithholdings(999), 404, 'PAYROLL_FIND_002'));
      expect(flow.regularizeWithholdings).not.toHaveBeenCalled();
    });

    it('a blocked store answers its subscription 403 and books nothing', async () => {
      const { service, flow } = build({ run: storeRun, suspendedStores: [SUR.id] });
      await inOrg(() => expectHttp(service.regularizeWithholdings(50), 403, 'SUBSCRIPTION_004'));
      expect(flow.regularizeWithholdings).not.toHaveBeenCalled();
    });

    it('lists only the runs of the organization that need regularizing, from every store, without their items', async () => {
      const { service, orgPrisma } = build({
        regularizationStates: { 1: 'required', 2: 'not_needed', 3: 'required', 4: 'cutoff_unverifiable' },
      });
      orgPrisma.payroll_runs.findMany.mockResolvedValueOnce([
        { id: 1, store_id: 1, store: stores[0], status: 'approved', payroll_items: [{ deductions: { retention: 1000 } }, { deductions: { retention: 500 } }], applied_rules: {} },
        { id: 2, store_id: 2, store: SUR, status: 'approved', payroll_items: [], applied_rules: {} },
        { id: 3, store_id: null, store: null, status: 'paid', payroll_items: [{ deductions: { retention: 200 } }], applied_rules: {} },
        { id: 4, store_id: 2, store: SUR, status: 'sent', payroll_items: [], applied_rules: {} },
      ] as never);
      const result = await inOrg(() => service.listWithholdingsPending({}));
      expect(orgPrisma.payroll_runs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: ORG,
            status: { in: ['approved', 'sent', 'accepted', 'paid'] },
            dian_status: { not: 'accepted' },
          }),
        }),
      );
      expect(result.map((r) => r.id)).toEqual([1, 3, 4]);
      expect(result[0]).toEqual(
        expect.objectContaining({ withholdings_regularization_required: true, total_retention: 1500, store: stores[0] }),
      );
      expect(result[2]).toEqual(
        expect.objectContaining({ withholdings_regularization_required: false, withholdings_cutoff_unverifiable: true }),
      );
      for (const row of result) {
        expect(row).not.toHaveProperty('payroll_items');
        expect(row).not.toHaveProperty('applied_rules');
      }
    });

    it('filters by a store of the organization and rejects a store of another one', async () => {
      const { service, orgPrisma } = build();
      await inOrg(() => service.listWithholdingsPending({ store_id: 2 }));
      expect(orgPrisma.payroll_runs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ organization_id: ORG, store_id: 2 }) }),
      );
      orgPrisma.payroll_runs.findMany.mockClear();
      await inOrg(() => expectHttp(service.listWithholdingsPending({ store_id: 99 }), 404, 'STORE_FIND_001'));
      expect(orgPrisma.payroll_runs.findMany).not.toHaveBeenCalled();
    });
  });
});

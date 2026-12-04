import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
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
      payroll_novelties: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
      employees: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          where.organization_id === ORG && where.id === 3
            ? { id: 3, first_name: 'Ana', last_name: 'Pérez', employee_stores: [] }
            : null,
        ),
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
    };
    const tx = {
      employee_stores: { updateMany: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
    };
    const globalPrisma = {
      tx,
      $transaction: jest.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      employees: {
        findFirst: jest.fn(async ({ where }: { where: { id: number; organization_id: number } }) =>
          where.organization_id === ORG && where.id === 3 ? { id: 3 } : null,
        ),
      },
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
      sendToDian: jest.fn(async () => ({ dian_summary: { sent: 1 } })),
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
    const service = new OrgPayrollService(
      orgPrisma as never,
      globalPrisma as never,
      fiscalScope as never,
      employees as never,
      runs as never,
      flow as never,
      { create: jest.fn(), update: jest.fn(), remove: jest.fn(), findOne: jest.fn() } as never,
      { locateInOrganization: jest.fn(), findAllOfOrganization: jest.fn() } as never,
      {} as never,
      planGate as never,
      readiness as never,
      storeGate as never,
    );
    return { service, orgPrisma, globalPrisma, employees, runs, flow, planGate, readiness, storeGate, seen };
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

  describe('DIAN transmission per employee (P-F7.1 = A, F7-R15)', () => {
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
});

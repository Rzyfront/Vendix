import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { EmployeesService } from './employees.service';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

describe('EmployeesService createOrAssociate fiscal scope gate', () => {
  const baseDto = {
    first_name: 'Ada',
    last_name: 'Lovelace',
    document_type: 'CC',
    document_number: '1010101',
    hire_date: '2026-01-15',
    contract_type: 'indefinite' as const,
    base_salary: 1500000,
    payment_frequency: 'monthly' as const,
  };

  const buildPrismaMocks = ({
    existing,
    existingRelation,
    fiscalScope,
    costCenters,
  }: {
    existing: any;
    existingRelation: any;
    fiscalScope: 'STORE' | 'ORGANIZATION';
    costCenters?: Array<{
      id: number;
      store_id: number;
      code: string;
      name: string;
      kind: 'administrative' | 'sales' | 'operational';
      is_active: boolean;
    }>;
  }) => {
    const centers = costCenters ?? [
      { id: 11, store_id: 2, code: 'ADM', name: 'Administrativo', kind: 'administrative', is_active: true },
      { id: 13, store_id: 2, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
      { id: 14, store_id: 2, code: 'BOD', name: 'Bodega', kind: 'operational', is_active: false },
    ];
    const tx = {
      employees: {
        create: jest.fn().mockResolvedValue({ id: 999 }),
        findFirst: jest.fn().mockResolvedValue({ id: 999 }),
      },
      employee_stores: {
        create: jest.fn().mockResolvedValue({}),
      },
    };

    const unscoped: any = {
      employees: {
        findFirst: jest.fn().mockResolvedValue(existing),
      },
      employee_stores: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: any) => {
            if (where?.store_id) return existingRelation;
            if (where?.is_primary)
              return {
                id: 1,
                store_id: 5,
                is_primary: true,
                store: { name: 'Tienda Primaria' },
              };
            return null;
          }),
        count: jest.fn().mockResolvedValue(1),
        create: jest.fn().mockResolvedValue({}),
      },
      import_run_items: { findFirst: jest.fn().mockResolvedValue(null) },
      organizations: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ fiscal_scope: fiscalScope }),
      },
    };

    const prisma: any = {
      withoutScope: () => unscoped,
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      employees: { findFirst: jest.fn().mockResolvedValue(null) },
      cost_centers: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any = {}) =>
          centers.find(
            (c) =>
              (where?.id === undefined || c.id === where.id) &&
              (where?.code === undefined || c.code === where.code) &&
              (where?.kind === undefined || c.kind === where.kind) &&
              (where?.is_active === undefined || c.is_active === where.is_active) &&
              (where?.store_id === undefined || c.store_id === where.store_id),
          ) ?? null,
        ),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    return { prisma, unscoped, tx };
  };

  const withContext = async <T>(fn: () => Promise<T>): Promise<T> => {
    return RequestContextService.run(
      { organization_id: 1, store_id: 2 } as any,
      fn,
    );
  };

  it('blocks cross-store association under fiscal_scope=STORE', async () => {
    const existing = {
      id: 500,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
    };
    const { prisma } = buildPrismaMocks({
      existing,
      existingRelation: null,
      fiscalScope: 'STORE',
    });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      await expect(service.createOrAssociate(baseDto as any)).rejects.toThrow(
        VendixHttpException,
      );
      await expect(
        service.createOrAssociate(baseDto as any),
      ).rejects.toMatchObject({
        errorCode: 'PAYROLL_CROSS_STORE_FISCAL_001',
      });
    });
  });

  it('QUI-1471 · con facturación por tienda, quien salió de otra al deshacer una importación se puede asignar aquí', async () => {
    const { prisma, unscoped } = buildPrismaMocks({
      existing: { id: 500, first_name: 'Ada', last_name: 'Lovelace', document_number: '1010101' },
      existingRelation: null,
      fiscalScope: 'STORE',
    });
    unscoped.import_run_items.findFirst.mockImplementation(async ({ where }: any) => (where.organization_id === 1 && where.store_id === undefined ? { id: 1 } : null));
    unscoped.employee_stores.count.mockResolvedValue(0);
    prisma.employees.update = jest.fn().mockResolvedValue({ id: 500 });
    await withContext(async () => {
      await expect(new EmployeesService(prisma).createOrAssociate(baseDto as any)).resolves.toMatchObject({ action: 'updated' });
    });
    expect(unscoped.employee_stores.create).toHaveBeenCalledWith({ data: { employee_id: 500, store_id: 2, is_primary: true } });
  });

  it('requires explicit flag under fiscal_scope=ORGANIZATION', async () => {
    const existing = {
      id: 500,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
    };
    const { prisma } = buildPrismaMocks({
      existing,
      existingRelation: null,
      fiscalScope: 'ORGANIZATION',
    });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      await expect(
        service.createOrAssociate(baseDto as any),
      ).rejects.toMatchObject({
        errorCode: 'PAYROLL_ASSOCIATE_CONFIRM_001',
      });
    });
  });

  it('associates with explicit flag under fiscal_scope=ORGANIZATION', async () => {
    const existing = {
      id: 500,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
    };
    const { prisma, tx } = buildPrismaMocks({
      existing,
      existingRelation: null,
      fiscalScope: 'ORGANIZATION',
    });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      const result = await service.createOrAssociate({
        ...baseDto,
        associate_if_exists: true,
      } as any);

      expect(result.action).toBe('associated');
      expect(tx.employee_stores.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            employee_id: existing.id,
            store_id: 2,
          }),
        }),
      );
    });
  });

  it('Flujos P1.1: records employee.created only when a new employee is created, in its transaction', async () => {
    (recordTriggerEvent as jest.Mock).mockClear();
    const { prisma, tx } = buildPrismaMocks({
      existing: null,
      existingRelation: null,
      fiscalScope: 'STORE',
    });
    tx.employees.create.mockResolvedValue({
      id: 999,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
      position: 'Analista',
    });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      const result = await service.createOrAssociate({
        ...baseDto,
        employee_code: 'EMP-1',
        position: 'Analista',
      } as any);
      expect(result.action).toBe('created');
    });

    expect(recordTriggerEvent).toHaveBeenCalledWith(tx, 'employee.created', {
      store_id: 2,
      employee_id: 999,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
      position: 'Analista',
    });

    (recordTriggerEvent as jest.Mock).mockClear();
    const associated = buildPrismaMocks({
      existing: { id: 500, first_name: 'Ada', last_name: 'Lovelace', document_number: '1010101' },
      existingRelation: null,
      fiscalScope: 'ORGANIZATION',
    });
    await withContext(async () => {
      await new EmployeesService(associated.prisma).createOrAssociate({
        ...baseDto,
        associate_if_exists: true,
      } as any);
    });
    expect(recordTriggerEvent).not.toHaveBeenCalled();
  });

  it('Flujos P1.1: does not persist the employee when the event write fails', async () => {
    const { prisma } = buildPrismaMocks({
      existing: null,
      existingRelation: null,
      fiscalScope: 'STORE',
    });
    (recordTriggerEvent as jest.Mock).mockRejectedValueOnce(new Error('outbox down'));
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      await expect(
        service.createOrAssociate({ ...baseDto, employee_code: 'EMP-1' } as any),
      ).rejects.toThrow('outbox down');
    });
  });

  it('updates when employee already linked to the current store', async () => {
    const existing = {
      id: 500,
      first_name: 'Ada',
      last_name: 'Lovelace',
      document_number: '1010101',
    };
    const existingRelation = { id: 77, employee_id: 500, store_id: 2 };
    const { prisma } = buildPrismaMocks({
      existing,
      existingRelation,
      fiscalScope: 'STORE',
    });
    prisma.employees.update = jest.fn().mockResolvedValue({ id: 500 });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      const result = await service.createOrAssociate(baseDto as any);
      expect(result.action).toBe('updated');
    });
  });

  it('QUI-1471: an employee an import undo took out of this store is linked back, unless another store has them now', async () => {
    const existing = { id: 500, first_name: 'Ada', last_name: 'Lovelace', document_number: '1010101' };
    const { prisma, unscoped } = buildPrismaMocks({ existing, existingRelation: null, fiscalScope: 'STORE' });
    unscoped.import_run_items.findFirst.mockResolvedValue({ id: 9 });
    prisma.employees.update = jest.fn().mockResolvedValue({ id: 500 });
    const service = new EmployeesService(prisma);

    await withContext(async () => {
      await expect(service.createOrAssociate(baseDto as any)).rejects.toThrow(VendixHttpException);
      expect(unscoped.employee_stores.create).not.toHaveBeenCalled();
      unscoped.employee_stores.count.mockResolvedValue(0);
      expect((await service.createOrAssociate(baseDto as any)).action).toBe('updated');
    });
    expect(unscoped.employee_stores.create).toHaveBeenCalledWith({ data: { employee_id: 500, store_id: 2, is_primary: true } });
  });

  describe('FV6 fix2 · paridad de centro de costo (P2-2) y edición con centro inactivo (P2-3)', () => {
    it('P2-2: al crear un empleado sin cost_center ni cost_center_id guarda cost_center_id del centro administrativo activo', async () => {
      const { prisma, tx } = buildPrismaMocks({
        existing: null,
        existingRelation: null,
        fiscalScope: 'STORE',
      });
      const service = new EmployeesService(prisma);

      await withContext(async () => {
        await service.createOrAssociate({ ...baseDto, employee_code: 'EMP-10' } as any);
      });

      expect(tx.employees.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cost_center: 'administrative',
            cost_center_id: 11,
          }),
        }),
      );
    });

    it('P2-2: si el código ADM se renombró a ADMIN, crear empleado sin centro resuelve al centro ADMIN activo (nunca NULL)', async () => {
      const { prisma, tx } = buildPrismaMocks({
        existing: null,
        existingRelation: null,
        fiscalScope: 'STORE',
        costCenters: [
          { id: 21, store_id: 2, code: 'ADMIN', name: 'Administración', kind: 'administrative', is_active: true },
          { id: 13, store_id: 2, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
        ],
      });
      const service = new EmployeesService(prisma);

      await withContext(async () => {
        await service.createOrAssociate({ ...baseDto, employee_code: 'EMP-11' } as any);
      });

      expect(tx.employees.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            cost_center: 'administrative',
            cost_center_id: 21,
          }),
        }),
      );
    });

    it('P2-2: al crear o editar con un código de centro inexistente rechaza con error claro en español (nunca NULL)', async () => {
      const { prisma } = buildPrismaMocks({
        existing: null,
        existingRelation: null,
        fiscalScope: 'STORE',
      });
      const service = new EmployeesService(prisma);

      await withContext(async () => {
        await expect(
          service.createOrAssociate({
            ...baseDto,
            employee_code: 'EMP-12',
            cost_center: 'FANTASMA',
          } as any),
        ).rejects.toMatchObject({
          errorCode: 'PAYROLL_COST_CENTER_FIND_001',
          response: expect.objectContaining({
            message: expect.stringContaining('FANTASMA'),
          }),
        });
      });

      prisma.employees.findFirst = jest.fn().mockResolvedValue({
        id: 500,
        cost_center_id: 11,
        cost_center: 'administrative',
      });
      prisma.employees.update = jest.fn();

      await withContext(async () => {
        await expect(
          service.update(500, { cost_center: 'FANTASMA' as any }),
        ).rejects.toMatchObject({
          errorCode: 'PAYROLL_COST_CENTER_FIND_001',
          response: expect.objectContaining({
            message: expect.stringContaining('FANTASMA'),
          }),
        });
      });
      expect(prisma.employees.update).not.toHaveBeenCalled();
    });

    it('P2-3: editar otros campos de un empleado con centro inactivo guarda sin 409 (incluso si el formulario reenvía el mismo cost_center_id)', async () => {
      const { prisma } = buildPrismaMocks({
        existing: null,
        existingRelation: null,
        fiscalScope: 'STORE',
      });
      prisma.employees.findFirst = jest.fn().mockResolvedValue({
        id: 500,
        cost_center_id: 14,
        cost_center: 'operational',
      });
      prisma.employees.update = jest.fn().mockResolvedValue({
        id: 500,
        cost_center_id: 14,
        base_salary: 2200000,
      });
      const service = new EmployeesService(prisma);

      await withContext(async () => {
        await service.update(500, {
          base_salary: 2200000,
          cost_center_id: 14,
        });
      });

      expect(prisma.employees.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 500 },
          data: expect.not.objectContaining({ cost_center_id: expect.anything() }),
        }),
      );
    });

    it('P2-3: cambiar el centro de costo de un empleado hacia un centro inactivo sí falla con 409 PAYROLL_COST_CENTER_INACTIVE_001', async () => {
      const { prisma } = buildPrismaMocks({
        existing: null,
        existingRelation: null,
        fiscalScope: 'STORE',
      });
      prisma.employees.findFirst = jest.fn().mockResolvedValue({
        id: 500,
        cost_center_id: 11,
        cost_center: 'administrative',
      });
      prisma.employees.update = jest.fn();
      const service = new EmployeesService(prisma);

      await withContext(async () => {
        await expect(
          service.update(500, { cost_center_id: 14 }),
        ).rejects.toMatchObject({
          errorCode: 'PAYROLL_COST_CENTER_INACTIVE_001',
        });
      });
      expect(prisma.employees.update).not.toHaveBeenCalled();
    });
  });
});

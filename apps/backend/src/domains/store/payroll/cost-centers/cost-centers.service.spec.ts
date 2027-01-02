import { RequestContextService } from '../../../../common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { CostCentersController } from './cost-centers.controller';
import { CostCentersService } from './cost-centers.service';
import { resolveEmployeeCostCenter } from './cost-center.shared';

/**
 * FV6 fix1 (P-FV6.1 = A): la pantalla de centros de costo (Nómina >
 * Configuración) y la asignación al empleado.
 */
const CTX = { organization_id: 2, store_id: 7, user_id: 3, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn) as Promise<T>;

const CENTERS = [
  { id: 11, store_id: 7, code: 'ADM', name: 'Administrativo', kind: 'administrative', is_active: true },
  { id: 13, store_id: 7, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
  { id: 14, store_id: 7, code: 'BOD', name: 'Bodega', kind: 'operational', is_active: false },
];

function db(over: { active?: number; centers?: any[]; undone?: number[] } = {}) {
  const rows = over.centers ?? CENTERS;
  const find = (where: any = {}) =>
    rows.find(
      (c) =>
        (where.id === undefined || c.id === where.id) &&
        (where.code === undefined || c.code === where.code) &&
        (where.kind === undefined || c.kind === where.kind) &&
        (where.is_active === undefined || c.is_active === where.is_active) &&
        (where.store_id === undefined || c.store_id === where.store_id),
    ) ?? null;
  const prisma: any = {
    cost_centers: {
      findFirst: jest.fn(async ({ where }: any) => (where?.OR ? null : find(where))),
      findMany: jest.fn(async () => rows),
      createMany: jest.fn(),
      update: jest.fn(),
    },
    employees: {
      groupBy: jest.fn(async ({ where }: any) => [{ cost_center_id: 13, _count: { _all: (over.active ?? 2) - (where.id?.notIn.length ?? 0) } }]),
      updateMany: jest.fn(),
    },
  };
  prisma.withoutScope = () => ({
    employees: { findMany: async () => (over.undone ?? []).map((id) => ({ id })) },
    import_run_items: { findMany: async () => (over.undone ?? []).map((entity_id) => ({ entity_id })) },
  });
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return prisma;
}

describe('CostCentersController · permisos de la pantalla', () => {
  const perms = (method: keyof CostCentersController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, CostCentersController.prototype[method]);

  it('lee con el permiso de empleados y escribe con el de configuración de nómina', () => {
    expect(perms('findAll')).toEqual(['store:payroll:employees:read']);
    expect(perms('create')).toEqual(['store:payroll:settings:write']);
    expect(perms('update')).toEqual(['store:payroll:settings:write']);
  });
});

describe('CostCentersService.update', () => {
  it('no desactiva un centro con empleados activos (409) y no escribe ni audita', () =>
    run(async () => {
      const prisma = db();
      const audit = { log: jest.fn() };
      const service = new CostCentersService(prisma, audit as any);
      await expect(service.update(13, { is_active: false })).rejects.toMatchObject({
        errorCode: 'PAYROLL_COST_CENTER_IN_USE_001',
      });
      expect(prisma.cost_centers.update).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    }));

  it('QUI-1471 · los empleados de una importación deshecha no cuentan: el centro se puede desactivar', () =>
    run(async () => {
      const prisma = db({ active: 2, undone: [41, 42] });
      prisma.cost_centers.update.mockResolvedValue({ ...CENTERS[1], is_active: false });
      const service = new CostCentersService(prisma, { log: jest.fn() } as any);
      expect(await service.update(13, { is_active: false })).toMatchObject({ is_active: false, active_employees: 0 });
    }));

  it('sin cambios reales no escribe ni deja auditoría', () =>
    run(async () => {
      const prisma = db();
      const audit = { log: jest.fn() };
      const service = new CostCentersService(prisma, audit as any);
      const view = await service.update(13, { name: 'Ventas', code: 'ven' });
      expect(view).toMatchObject({ code: 'VEN', name: 'Ventas', active_employees: 2 });
      expect(prisma.cost_centers.update).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    }));

  it('un centro de otra tienda o inexistente → 404', () =>
    run(async () => {
      const service = new CostCentersService(db(), { log: jest.fn() } as any);
      await expect(service.update(999, { name: 'X' })).rejects.toMatchObject({
        errorCode: 'PAYROLL_COST_CENTER_FIND_001',
      });
    }));
});

describe('resolveEmployeeCostCenter (alta y edición de empleados)', () => {
  const scope = { organization_id: 2, store_id: 7 };

  it('con el centro elegido guarda el centro y su grupo (lo que lee la causación)', async () => {
    expect(await resolveEmployeeCostCenter(db(), scope, { cost_center_id: 13 })).toEqual({
      cost_center_id: 13,
      cost_center: 'sales',
    });
  });

  it('con solo el grupo toma el centro sembrado de ese grupo', async () => {
    expect(await resolveEmployeeCostCenter(db(), scope, { cost_center: 'administrative' })).toEqual({
      cost_center_id: 11,
      cost_center: 'administrative',
    });
  });

  it('un centro inactivo o de otra tienda no se asigna', async () => {
    await expect(resolveEmployeeCostCenter(db(), scope, { cost_center_id: 14 })).rejects.toMatchObject({
      errorCode: 'PAYROLL_COST_CENTER_INACTIVE_001',
    });
    await expect(resolveEmployeeCostCenter(db(), { ...scope, store_id: 8 }, { cost_center_id: 13 })).rejects.toMatchObject({
      errorCode: 'PAYROLL_COST_CENTER_FIND_001',
    });
  });

  it('sin centro ni grupo no cambia nada', async () => {
    expect(await resolveEmployeeCostCenter(db(), scope, {})).toBeNull();
  });

  it('FV6 fix2 (P2-2): si se renombró ADM a ADMIN, el grupo administrative resuelve al centro activo del mismo grupo', async () => {
    const renamed = db({
      centers: [
        { id: 11, store_id: 7, code: 'ADMIN', name: 'Administración', kind: 'administrative', is_active: true },
        { id: 13, store_id: 7, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
      ],
    });
    expect(await resolveEmployeeCostCenter(renamed, scope, { cost_center: 'administrative' })).toEqual({
      cost_center_id: 11,
      cost_center: 'administrative',
    });
  });

  it('FV6 fix2 (P2-2): si viene un código válido resuelve a su id; si el código no existe falla en español (nunca NULL)', async () => {
    expect(await resolveEmployeeCostCenter(db(), scope, { cost_center: 'ven' })).toEqual({
      cost_center_id: 13,
      cost_center: 'sales',
    });
    await expect(
      resolveEmployeeCostCenter(db(), scope, { cost_center: 'NOEXISTE' }),
    ).rejects.toMatchObject({
      errorCode: 'PAYROLL_COST_CENTER_FIND_001',
      response: expect.objectContaining({
        message: expect.stringContaining('NOEXISTE'),
      }),
    });
  });

  it('FV6 fix2 (P2-2): si un grupo no tiene ningún centro activo en la tienda falla en español (nunca NULL)', async () => {
    const no_admin = db({
      centers: [
        { id: 11, store_id: 7, code: 'ADM', name: 'Administrativo', kind: 'administrative', is_active: false },
        { id: 13, store_id: 7, code: 'VEN', name: 'Ventas', kind: 'sales', is_active: true },
      ],
    });
    await expect(
      resolveEmployeeCostCenter(no_admin, scope, { cost_center: 'administrative' }),
    ).rejects.toMatchObject({
      errorCode: 'PAYROLL_COST_CENTER_FIND_001',
      response: expect.objectContaining({
        message: expect.stringContaining('Administrativo'),
      }),
    });
  });
});

describe('CostCentersService.findAll · consulta sin escribir (Vex)', () => {
  it('una tienda sin centros ve los tres por defecto y no se guarda nada', () =>
    run(async () => {
      const prisma = db({ centers: [] });
      const service = new CostCentersService(prisma, { log: jest.fn() } as any);
      const centers = await service.findAll({ read_only: true });
      expect(centers.map((c) => c.code)).toEqual(['ADM', 'OPE', 'VEN']);
      expect(prisma.cost_centers.createMany).not.toHaveBeenCalled();
    }));

  it('la pantalla los sigue creando en la primera lectura', () =>
    run(async () => {
      const prisma = db({ centers: [] });
      await new CostCentersService(prisma, { log: jest.fn() } as any).findAll();
      expect(prisma.cost_centers.createMany).toHaveBeenCalledTimes(1);
    }));
});

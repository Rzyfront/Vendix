/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { VendixHttpException } from '@common/errors';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { ImportsController } from './imports.controller';
import { ImportRunAccessService } from './staging/import-run-access.service';
import { MemoryDb, asUser, memoryPrisma } from './staging/testing/staging-memory.double';

/**
 * T0.5 + u2-04 (§7 Permisos, §11.1): `@Permissions` sin `PermissionsGuard` es
 * metadata inerte, así que se fija que el guard esté y qué permiso exige cada
 * ruta. Toda mutación exige `store:imports:use` (y ser el autor, en el
 * servicio); las lecturas aceptan `use` o `read`.
 */
describe('ImportsController', () => {
  const permissionsOf = (method: keyof ImportsController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, ImportsController.prototype[method]);

  const READS: (keyof ImportsController)[] = ['get', 'decisions', 'rows', 'columns'];
  const MUTATIONS: (keyof ImportsController)[] = [
    'create',
    'cancel',
    'confirm',
    'extend',
    'continue',
    'retryErrors',
    'analyze',
    'uploadUrl',
    'uploadSmall',
    'attachVex',
    'excludePages',
    'createManualTable',
    'moveTable',
    'setMovement',
    'setColumn',
    'setRelation',
    'setLayout',
    'setHeader',
    'addRows',
    'excludeByError',
    'bulk',
    'editRow',
    'excludeRow',
    'includeRow',
    'deleteRow',
    'decide',
  ];

  it('vive en store/imports y aplica PermissionsGuard a toda la clase', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ImportsController)).toBe('store/imports');
    expect(Reflect.getMetadata(GUARDS_METADATA, ImportsController)).toContain(PermissionsGuard);
  });

  it('toda mutación exige store:imports:use; las lecturas aceptan use o read', () => {
    for (const m of MUTATIONS) expect([m, permissionsOf(m)]).toEqual([m, ['store:imports:use']]);
    for (const m of READS) expect([m, permissionsOf(m)]).toEqual([m, ['store:imports:use', 'store:imports:read']]);
    // every route handler is covered by one of the two lists
    const routes = Object.getOwnPropertyNames(ImportsController.prototype).filter(
      (k) => k !== 'constructor' && Reflect.getMetadata(PATH_METADATA, (ImportsController.prototype as any)[k]) !== undefined,
    );
    expect(routes.sort()).toEqual([...READS, ...MUTATIONS].sort());
  });

  it('«rows/bulk» se declara antes de «rows/:row_ref» (Express resuelve en orden)', () => {
    const order = Object.getOwnPropertyNames(ImportsController.prototype);
    expect(order.indexOf('bulk')).toBeLessThan(order.indexOf('editRow'));
    expect(order.indexOf('excludeByError')).toBeLessThan(order.indexOf('editRow'));
  });

  it('crea el run con origen «ui» y el contexto del botón, ignorando cualquier otro origen', async () => {
    const runs = { create: jest.fn(async () => ({ public_id: 'p' })) };
    const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new ImportsController(runs as any, response as any, {} as any, {} as any, {} as any, {} as any, {} as any);

    await controller.create({ context: { module: 'customers' } } as any);

    expect(runs.create).toHaveBeenCalledWith({
      context: { module: 'customers', movement: undefined },
      origin: 'ui',
    });
  });

  it('crear desde un módulo o para un movimiento apagados se rechaza sin crear el run (u6-00)', async () => {
    const runs = { create: jest.fn() };
    const controller = new ImportsController(runs as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    for (const [context, reason] of [
      [{ module: 'employees' }, 'target_off'],
      [{ module: 'products', movement: 'price_update' }, 'movement_off'],
    ] as const) {
      const error = await controller.create({ context } as any).catch((e) => e);
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse().details.reason).toBe(reason);
    }
    expect(runs.create).not.toHaveBeenCalled();
  });

  it('retry-errors pasa por el alcance antes de crear el hijo (u6-00)', async () => {
    const control = { retryErrors: jest.fn() };
    const lifecycle = { assertRetryInScope: jest.fn(async () => Promise.reject(new Error('off'))) };
    const controller = new ImportsController({} as any, {} as any, {} as any, {} as any, {} as any, lifecycle as any, control as any);
    await expect(controller.retryErrors('p')).rejects.toThrow('off');
    expect(control.retryErrors).not.toHaveBeenCalled();
  });

  describe('regla de autor y tenencia', () => {
    const STORE_A = { store_id: 1, organization_id: 10 };
    const setup = () => {
      const db = new MemoryDb();
      const access = new ImportRunAccessService(memoryPrisma(db));
      const runs = {};
      const control = { cancel: jest.fn(async () => 'moved') };
      const views = {
        view: jest.fn(async (run: any) => ({ public_id: run.public_id, status: run.status })),
        decisionsOf: jest.fn(async (run: any) => ({ revision: run.revision ?? 0, decisions: [{ id: '7', kind: 'column_movement' }] })),
      };
      const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
      const controller = new ImportsController(runs as any, response as any, access, views as any, {} as any, {} as any, control as any);
      const run = db.insert('import_runs', {
        public_id: randomUUID(),
        ...STORE_A,
        user_id: 100,
        number: 1,
        status: 'ready',
        created_at: new Date(),
      });
      return { controller, control, views, run };
    };

    it('descartar (cancel) por otro usuario de la tienda → 403 y no cancela', async () => {
      const { controller, control, run } = setup();
      const error = await asUser({ ...STORE_A, user_id: 200, permissions: ['store:imports:use', 'store:imports:read'] }, () =>
        controller.cancel(run.public_id),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(403);
      expect(control.cancel).not.toHaveBeenCalled();
    });

    it('el autor descarta y recibe la vista', async () => {
      const { controller, control, run } = setup();
      const res: any = await asUser({ ...STORE_A, user_id: 100 }, () => controller.cancel(run.public_id));
      expect(control.cancel).toHaveBeenCalledWith(run.public_id);
      expect(res.data.public_id).toBe(run.public_id);
    });

    it('GET: 200 para un lector con :read, 404 para otra tienda', async () => {
      const { controller, run } = setup();
      const ok: any = await asUser({ ...STORE_A, user_id: 200, permissions: ['store:imports:read'] }, () => controller.get(run.public_id));
      expect(ok.data.public_id).toBe(run.public_id);
      const error = await asUser({ store_id: 2, organization_id: 10, user_id: 100 }, () => controller.get(run.public_id)).catch((e) => e);
      expect(error.getStatus()).toBe(404);
    });

    it('GET …/decisions: el lector con :read recibe las tarjetas; otra tienda → 404 sin tocar la vista', async () => {
      const { controller, views, run } = setup();
      const ok: any = await asUser({ ...STORE_A, user_id: 200, permissions: ['store:imports:read'] }, () =>
        controller.decisions(run.public_id),
      );
      expect(ok.data.decisions).toEqual([{ id: '7', kind: 'column_movement' }]);
      expect(views.decisionsOf).toHaveBeenCalledWith(expect.objectContaining({ public_id: run.public_id }));
      views.decisionsOf.mockClear();
      const error = await asUser({ store_id: 2, organization_id: 10, user_id: 100 }, () => controller.decisions(run.public_id)).catch(
        (e) => e,
      );
      expect(error.getStatus()).toBe(404);
      expect(views.decisionsOf).not.toHaveBeenCalled();
    });

    it('un id de tabla que no es numérico es 404 sin tocar el servicio', async () => {
      const { controller, run } = setup();
      const error = await asUser({ ...STORE_A, user_id: 100 }, () => controller.rows(run.public_id, 'abc', {})).catch((e) => e);
      expect(error.getStatus()).toBe(404);
    });
  });
});

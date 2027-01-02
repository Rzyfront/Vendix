/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { VendixHttpException } from '@common/errors';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { useImportScope } from './contracts/testing/import-scope.testing';
import { CreateImportRunDto } from './dto/create-import-run.dto';
import { IMPORT_ENABLED_SCOPE } from './contracts/import-decisions';
import { IMPORT_DEFERRED_KINDS, IMPORT_TARGET_KEYS } from './contracts/imports-contract';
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

  const READS: (keyof ImportsController)[] = ['get', 'decisions', 'rows', 'columns', 'relationPreview'];
  const MUTATIONS: (keyof ImportsController)[] = [
    'checkApprovals',
    'excludeAdjustments',
    'create',
    'cancel',
    'confirm',
    'extend',
    'continue',
    'retryErrors',
    'setExistingChoice',
    'setExistingChoices',
    'analyze',
    'uploadUrl',
    'uploadSmall',
    'attachVex',
    'removeSource',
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

  it('«Quitar archivo» sin store:imports:use → 403 (guard real); con él pasa', () => {
    const guard = new PermissionsGuard(new Reflector());
    const request = (name: string) =>
      ({
        getHandler: () => ImportsController.prototype.removeSource,
        getClass: () => ImportsController,
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'DELETE',
            route: { path: '/api/store/imports/:public_id/sources/:source_id' },
            user: { id: 1, roles: ['employee'], permissions: [{ name, status: 'active' }] },
          }),
        }),
      }) as any;
    let status = 0;
    try {
      guard.canActivate(request('store:imports:read'));
    } catch (error) {
      status = (error as VendixHttpException).getStatus();
    }
    expect(status).toBe(403);
    expect(guard.canActivate(request('store:imports:use'))).toBe(true);
  });

  it('«rows/bulk» se declara antes de «rows/:row_ref» (Express resuelve en orden)', () => {
    const order = Object.getOwnPropertyNames(ImportsController.prototype);
    expect(order.indexOf('bulk')).toBeLessThan(order.indexOf('editRow'));
    expect(order.indexOf('excludeByError')).toBeLessThan(order.indexOf('editRow'));
  });

  it('crea el run con origen «ui» y el contexto del botón, ignorando cualquier otro origen', async () => {
    const runs = { create: jest.fn(async () => ({ public_id: 'p' })) };
    const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new ImportsController(runs as any, response as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

    await controller.create({ context: { module: 'customers' } } as any);

    expect(runs.create).toHaveBeenCalledWith({
      context: { module: 'customers', movement: undefined },
      origin: 'ui',
    });
  });

  it('crear desde un módulo apagado se rechaza sin crear el run (u6-00); los de O3 en adelante siguen así (u6-29)', async () => {
    const runs = { create: jest.fn() };
    const controller = new ImportsController(runs as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    for (const [context, reason] of [
      ...Object.keys(IMPORT_DEFERRED_KINDS)
        .filter((kind) => (IMPORT_TARGET_KEYS as readonly string[]).includes(kind))
        .map((module) => [{ module }, 'target_off']),
      [{ module: 'chart_of_accounts', movement: 'chart_upsert' }, 'target_off'],
    ] as const) {
      const error = await controller.create({ context } as any).catch((e) => e);
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse().details.reason).toBe(reason);
    }
    expect(runs.create).not.toHaveBeenCalled();
  });

  it('O2 · desde Ajustes de inventario, contando, sí crea el run (u6-29)', async () => {
    const runs = { create: jest.fn(async () => ({ public_id: 'p' })) };
    const controller = new ImportsController(runs as any, { success: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await controller.create({ context: { module: 'inventory_adjustments', movement: 'stock_count' } } as any);
    expect(runs.create).toHaveBeenCalledTimes(1);
  });

  describe('importación de la organización (SP33, u5-19)', () => {
    useImportScope();
    const ORG_CREATE = 'organization:inventory:adjustments:create';
    const attempt = async (context: Record<string, unknown>, permissions: string[]) => {
      const runs = { create: jest.fn(async () => ({ public_id: 'p' })) };
      const response = { success: jest.fn() };
      const access = new ImportRunAccessService({} as any);
      const controller = new ImportsController(runs as any, response as any, access, {} as any, {} as any, {} as any, {} as any, {} as any);
      const error = await asUser({ store_id: 1, organization_id: 10, user_id: 100, permissions }, () =>
        controller.create({ context } as any),
      ).then(() => null, (e) => e);
      return { runs, status: error?.getStatus() ?? null };
    };

    it('con permiso de ajustes de la organización, el run guarda context.scope', async () => {
      const { runs, status } = await attempt({ module: 'org_inventory_adjustments', scope: 'organization' }, ['store:imports:use', ORG_CREATE]);
      expect(status).toBeNull();
      expect(runs.create).toHaveBeenCalledWith({
        context: { module: 'org_inventory_adjustments', movement: undefined, scope: 'organization' },
        origin: 'ui',
      });
    });

    it('sin ese permiso responde 403, y otro módulo no puede pedirla (422); no se crea nada', async () => {
      const denied = await attempt({ module: 'org_inventory_adjustments', scope: 'organization' }, ['store:imports:use']);
      expect(denied.status).toBe(403);
      expect(denied.runs.create).not.toHaveBeenCalled();
      const other = await attempt({ module: 'products', scope: 'organization' }, ['store:imports:use', ORG_CREATE, 'store:products:create']);
      expect(other.status).toBe(422);
      expect(other.runs.create).not.toHaveBeenCalled();
    });

    it('el DTO solo acepta «store» u «organization»', async () => {
      const errorsOf = (scope: string) =>
        validate(plainToInstance(CreateImportRunDto, { context: { module: 'org_inventory_adjustments', scope } }), {
          whitelist: true,
          forbidNonWhitelisted: true,
        });
      expect(await errorsOf('organization')).toEqual([]);
      expect(await errorsOf('platform')).toHaveLength(1);
    });
  });

  it('retry-errors pasa por el alcance antes de crear el hijo (u6-00)', async () => {
    const control = { retryErrors: jest.fn() };
    const lifecycle = { assertRetryInScope: jest.fn(async () => Promise.reject(new Error('off'))) };
    const controller = new ImportsController({} as any, {} as any, {} as any, {} as any, {} as any, lifecycle as any, control as any, {} as any);
    await expect(controller.retryErrors('p')).rejects.toThrow('off');
    expect(control.retryErrors).not.toHaveBeenCalled();
  });

  it('retry-errors vuelve a leer en el hijo las filas que solo perdieron su turno (u6-17)', async () => {
    const control = { retryErrors: jest.fn(async () => ({ public_id: 'hijo', number: 2 })) };
    const staging = { reviewRetried: jest.fn(async () => undefined) };
    const response = { success: (data: unknown) => data };
    const lifecycle = { assertRetryInScope: jest.fn(async () => undefined) };
    const controller = new ImportsController({} as any, response as any, {} as any, {} as any, staging as any, lifecycle as any, control as any, {} as any);
    await expect(controller.retryErrors('p')).resolves.toEqual({ public_id: 'hijo', number: 2 });
    expect(staging.reviewRetried).toHaveBeenCalledWith('hijo');
  });

  it('excluir ajustes y revisar aprobaciones piden primero el permiso de lanzar la carga (u5-36)', async () => {
    const control = { excludeAdjustments: jest.fn(async () => ({ excluded: 3 })), checkApprovals: jest.fn(async () => 'waiting') };
    const lifecycle = { assertCanResume: jest.fn(async () => Promise.reject(new Error('403'))) };
    const response = { success: (data: unknown, message: string) => ({ data, message }) };
    const controller = new ImportsController({} as any, response as any, {} as any, {} as any, {} as any, lifecycle as any, control as any, {} as any);
    await expect(controller.excludeAdjustments('p', { revision: 4 })).rejects.toThrow('403');
    await expect(controller.checkApprovals('p')).rejects.toThrow('403');
    expect(control.excludeAdjustments).not.toHaveBeenCalled();
    expect(control.checkApprovals).not.toHaveBeenCalled();

    lifecycle.assertCanResume.mockResolvedValue(undefined as never);
    await expect(controller.excludeAdjustments('p', { revision: 4 })).resolves.toMatchObject({ data: { excluded: 3 } });
    expect(control.excludeAdjustments).toHaveBeenCalledWith('p', 4);
    await expect(controller.checkApprovals('p')).resolves.toEqual({ data: { outcome: 'waiting' }, message: 'Todavía faltan aprobaciones' });
  });

  it('un adjunto del chat de Vex se rechaza sin copiarlo hasta O5; con el alcance completo entra', async () => {
    const lifecycle = { attachVex: jest.fn(async () => ({ source_id: 7 })) };
    const response = { success: (data: unknown) => data };
    const controller = new ImportsController({} as any, response as any, {} as any, {} as any, {} as any, lifecycle as any, {} as any, {} as any);
    const error = await controller.attachVex('p', { attachment_id: 'att_1' }).catch((e) => e);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().details).toEqual({ reason: 'vex_off' });
    expect(lifecycle.attachVex).not.toHaveBeenCalled();

    const scope = jest.replaceProperty(IMPORT_ENABLED_SCOPE, 'free_text', true);
    try {
      await expect(controller.attachVex('p', { attachment_id: 'att_1' })).resolves.toEqual({ source_id: 7 });
    } finally {
      scope.restore();
    }
  });

  describe('regla de autor y tenencia', () => {
    const STORE_A = { store_id: 1, organization_id: 10 };
    const setup = () => {
      const db = new MemoryDb();
      const access = new ImportRunAccessService(memoryPrisma(db));
      const runs = {};
      const control = { cancel: jest.fn(async () => 'moved') };
      const removal = { remove: jest.fn(async () => ({ revision: 4 })) };
      const views = {
        view: jest.fn(async (run: any) => ({ public_id: run.public_id, status: run.status })),
        decisionsOf: jest.fn(async (run: any) => ({ revision: run.revision ?? 0, decisions: [{ id: '7', kind: 'column_movement' }] })),
      };
      const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
      // The stock sheets left are validated again, on the revision of the removal.
      const staging = {
        refreshStockSheets: jest.fn(async (_id: string, revision: number) => ({ revision: revision + 1 })),
        open: jest.fn(async (run: any) => views.view(run)),
      };
      const controller = new ImportsController(runs as any, response as any, access, views as any, staging as any, {} as any, control as any, removal as any);
      const run = db.insert('import_runs', {
        public_id: randomUUID(),
        ...STORE_A,
        user_id: 100,
        number: 1,
        status: 'ready',
        created_at: new Date(),
      });
      return { controller, control, removal, views, run };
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

    it('«Quitar archivo»: el autor lo quita, con o sin la revisión que veía', async () => {
      const { controller, removal, run } = setup();
      const res: any = await asUser({ ...STORE_A, user_id: 100 }, () => controller.removeSource(run.public_id, '12'));
      expect(res.data).toEqual({ revision: 5 });
      expect(removal.remove).toHaveBeenLastCalledWith(expect.objectContaining({ id: run.id }), 12, undefined);
      await asUser({ ...STORE_A, user_id: 100 }, () => controller.removeSource(run.public_id, '12', '3'));
      expect(removal.remove).toHaveBeenLastCalledWith(expect.objectContaining({ id: run.id }), 12, 3);
    });

    it('«Quitar archivo»: otro usuario → 403, otra tienda → 404, id o revisión inválidos → 404 y 422, sin tocar el servicio', async () => {
      const { controller, removal, run } = setup();
      const attempt = (user: any, ...args: [string, string?]) =>
        asUser(user, () => controller.removeSource(run.public_id, ...args)).catch((e) => e.getStatus());
      expect(await attempt({ ...STORE_A, user_id: 200, permissions: ['store:imports:use', 'store:imports:read'] }, '12')).toBe(403);
      expect(await attempt({ store_id: 2, organization_id: 10, user_id: 100 }, '12')).toBe(404);
      expect(await attempt({ ...STORE_A, user_id: 100 }, 'abc')).toBe(404);
      expect(await attempt({ ...STORE_A, user_id: 100 }, '12', 'x')).toBe(422);
      expect(removal.remove).not.toHaveBeenCalled();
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

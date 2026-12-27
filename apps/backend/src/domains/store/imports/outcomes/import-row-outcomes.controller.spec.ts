/* eslint-disable @typescript-eslint/no-explicit-any */
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { MemoryDb, memoryPrisma } from '../staging/testing/staging-memory.double';
import { ImportRowOutcomesController } from './import-row-outcomes.controller';
import { ImportRowOutcomesService } from './import-row-outcomes.service';

/**
 * u6-21 · `GET store/imports/:public_id/outcomes` (§18.1): quién lo ve y con
 * qué filtros. Las cifras salen de Postgres en
 * `import-row-outcomes.postgres.spec.ts`.
 */
const RUN = '0b1e8a52-6a3c-4c7e-9d3a-2f1c7c1d9e01';

describe('GET store/imports/:public_id/outcomes', () => {
  let app: INestApplication;
  let who: Record<string, any>;
  const outcomes = { page: jest.fn(async (_run: unknown, q: any) => ({ data: [], total: 0, page: q.page, limit: q.limit })) };

  beforeEach(async () => {
    const db = new MemoryDb();
    db.insert('import_runs', { public_id: RUN, store_id: 1, organization_id: 10, user_id: 100, number: 1, origin: 'importer', status: 'completed' });
    outcomes.page.mockClear();
    who = { user_id: 100, store_id: 1, organization_id: 10, permissions: ['store:imports:use'] };
    const module = await Test.createTestingModule({
      controllers: [ImportRowOutcomesController],
      providers: [
        { provide: ImportRunAccessService, useValue: new ImportRunAccessService(memoryPrisma(db) as any) },
        { provide: ImportRowOutcomesService, useValue: outcomes },
        ResponseService,
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = { id: who.user_id, roles: [], permissions: who.permissions.map((name: string) => ({ name, path: '', method: 'GET', status: 'active' })) };
      void RequestContextService.runIsolated({ roles: [], is_super_admin: false, is_owner: false, ...who } as any, async () => next());
    });
    await app.init();
  });
  afterEach(() => app.close());

  const get = (query = '') => request(app.getHttpServer()).get(`/store/imports/${RUN}/outcomes${query}`);

  it('el autor lo ve, por tabla y resultado, en páginas', async () => {
    expect((await get('?table_id=7&outcome=error&page=2&limit=20')).status).toBe(200);
    expect(outcomes.page).toHaveBeenCalledWith(expect.objectContaining({ public_id: RUN }), { table_id: '7', outcome: 'error', page: 2, limit: 20 });
  });

  it('puede pedir solo las filas guardadas sin su inventario (u5-04)', async () => {
    expect((await get('?outcome=created&without_stock=true')).status).toBe(200);
    expect(outcomes.page).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'created', without_stock: 'true' }));
  });

  it('otra persona necesita store:imports:read; sin permiso del importador, 403; otra tienda, 404', async () => {
    who = { ...who, user_id: 200, permissions: ['store:imports:read'] };
    expect((await get()).status).toBe(200);
    who = { ...who, permissions: ['store:imports:use'] };
    expect((await get()).status).toBe(404);
    who = { ...who, user_id: 100, permissions: ['store:products:read'] };
    expect((await get()).status).toBe(403);
    who = { ...who, store_id: 2, permissions: ['store:imports:use', 'store:imports:read'] };
    expect((await get()).status).toBe(404);
    expect(outcomes.page).toHaveBeenCalledTimes(1);
  });

  it('un resultado o una tabla que no existen, o páginas de más de 200, se rechazan', async () => {
    for (const query of ['?outcome=perdida', '?without_stock=quizas', '?table_id=1;drop', '?limit=5000', '?page=0']) expect([query, (await get(query)).status]).toEqual([query, 400]);
    expect(outcomes.page).not.toHaveBeenCalled();
  });
});

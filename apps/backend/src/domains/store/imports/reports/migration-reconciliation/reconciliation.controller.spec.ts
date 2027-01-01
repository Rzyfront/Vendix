/* eslint-disable @typescript-eslint/no-explicit-any */
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { ResponseService } from '@common/responses/response.service';
import { FULL_IMPORT_SCOPE, useImportScope } from '../../contracts/testing/import-scope.testing';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

/**
 * u6-13 · `store/imports/:public_id/reconciliation` (§18.2): quién entra y qué
 * se puede pedir. Las cifras salen de Postgres en `reconciliation.postgres.spec.ts`.
 */
const RUN = '0b1e8a52-6a3c-4c7e-9d3a-2f1c7c1d9e01';
const OTHER = '0b1e8a52-6a3c-4c7e-9d3a-2f1c7c1d9e02';

describe('store/imports/:public_id/reconciliation', () => {
  let app: INestApplication;
  let permissions: string[];
  const service = {
    view: jest.fn(async () => ({ lines: [] })),
    rows: jest.fn(async (_id: string, q: any) => ({ data: [], total: 0, page: q.page, limit: q.limit })),
    imports: jest.fn(async () => []),
    group: jest.fn(async () => ({ lines: [] })),
    saveTotal: jest.fn(async () => ({ lines: [] })),
    pdf: jest.fn(async () => ({ buffer: Buffer.from('%PDF'), filename: 'cuadre.pdf' })),
    xlsx: jest.fn(async () => ({ buffer: Buffer.from('PK'), filename: 'cuadre.xlsx' })),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    permissions = ['store:imports:use'];
    const module = await Test.createTestingModule({
      controllers: [ReconciliationController],
      providers: [{ provide: ReconciliationService, useValue: service }, ResponseService],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = { id: 100, roles: [], permissions: permissions.map((name) => ({ name, path: '', method: 'GET', status: 'active' })) };
      void RequestContextService.runIsolated({ user_id: 100, store_id: 1, organization_id: 10, permissions, roles: [], is_super_admin: false, is_owner: false } as any, async () => next());
    });
    // One server for the whole test: opening one per request cuts the next one off.
    await app.listen(0, '127.0.0.1');
  });
  afterEach(() => app.close());

  const base = `/store/imports/${RUN}/reconciliation`;
  const http = () => request(app.getHttpServer());

  it('quien solo consulta lo lee y lo descarga, pero no escribe', async () => {
    permissions = ['store:imports:read'];
    for (const path of ['', '/rows?line=receivables', '/pdf', '/xlsx', '/imports']) expect((await http().get(`${base}${path}`)).status).toBe(200);
    expect((await http().put(`${base}/source-totals`).send({ line: 'receivables', amount: '1' })).status).toBe(403);
    expect((await http().put(`${base}/imports`).send({ public_ids: [] })).status).toBe(403);
    expect(service.saveTotal).not.toHaveBeenCalled();
    expect(service.group).not.toHaveBeenCalled();
  });

  it('sin permisos del importador no se ve', async () => {
    permissions = ['store:products:read'];
    expect((await http().get(base)).status).toBe(403);
  });

  it('guarda y quita un total exacto; rechaza lo que no es una cifra o una línea', async () => {
    const put = (body: object) => http().put(`${base}/source-totals`).send(body);
    expect((await put({ line: 'receivables', amount: '12400000.55' })).status).toBe(200);
    expect(service.saveTotal).toHaveBeenLastCalledWith(RUN, 'receivables', '12400000.55');
    expect((await put({ line: 'journal_debit:2025', amount: null })).status).toBe(200);
    expect(service.saveTotal).toHaveBeenLastCalledWith(RUN, 'journal_debit:2025', null);
    expect((await put({ line: 'inventory_units', amount: '12.375' })).status).toBe(200);
    expect((await put({ line: 'products', amount: '42' })).status).toBe(200);
    for (const body of [
      { line: 'receivables' },
      { line: 'inventory_units', amount: '1.0000005' },
      { line: 'inventory_units', amount: '-1' },
      { line: 'products', amount: '-3' },
      { line: 'products', amount: '3.5' },
      { line: 'customers', amount: '-1' },
      { line: 'customers', amount: '2.5' },
      { line: 'receivables', amount: '1.234,50' },
      { line: 'receivables', amount: '1.005' },
      { line: 'otra', amount: '1' },
      { line: 'receivables', amount: '1', store_id: 2 },
    ]) {
      expect((await put(body)).status).toBe(400);
    }
    expect(service.saveTotal).toHaveBeenCalledTimes(4);
  });

  it('las filas van en páginas y las importaciones se nombran por su identificador', async () => {
    expect((await http().get(`${base}/rows?line=receivables&page=2&limit=20`)).status).toBe(200);
    expect(service.rows).toHaveBeenCalledWith(RUN, { line: 'receivables', page: 2, limit: 20 });
    expect((await http().get(`${base}/rows?line=receivables&limit=5000`)).status).toBe(400);
    expect((await http().put(`${base}/imports`).send({ public_ids: [OTHER] })).status).toBe(200);
    expect(service.group).toHaveBeenCalledWith(RUN, [OTHER]);
    expect((await http().put(`${base}/imports`).send({ public_ids: ['12'] })).status).toBe(400);
  });
});

describe('informe de cuadre apagado', () => {
  useImportScope({ ...FULL_IMPORT_SCOPE, reconciliation: false });

  it('no responde nada ni lee la tienda antes de encender la compuerta', async () => {
    const never = new Proxy({}, { get: () => { throw new Error('leyó la tienda'); } });
    const service = new ReconciliationService(never as any, never as any);
    const calls = [
      () => service.view(RUN), () => service.rows(RUN, { line: 'receivables' }), () => service.pdf(RUN), () => service.xlsx(RUN),
      () => service.imports(RUN), () => service.group(RUN, []), () => service.saveTotal(RUN, 'receivables', '1'),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ message: expect.stringContaining('todavía no está disponible') });
  });
});

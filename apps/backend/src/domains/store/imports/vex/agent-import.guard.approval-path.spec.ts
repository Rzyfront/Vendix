/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import { RequestContextService } from '@common/context/request-context.service';
import type { VendixHttpException } from '@common/errors';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { createApiBridgeTools } from '../../../../ai-engine/tools/bridge/api-bridge.tools';
import { ApiCatalogService } from '../../../../ai-engine/tools/bridge/api-catalog.service';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { BankTransactionsController } from '../../accounting/bank-reconciliation/bank-transactions.controller';
import { BankTransactionsService } from '../../accounting/bank-reconciliation/bank-transactions.service';
import { BulkImportController } from '../../bulk-import/bulk-import.controller';
import { BulkImportRowsSource } from '../../bulk-import/services/bulk-import-rows.source';
import { BulkImportSessionService } from '../../bulk-import/services/bulk-import-session.service';
import { BulkImportService } from '../../bulk-import/services/bulk-import.service';
import { BulkUploadJobsService } from '../../bulk-uploads/bulk-upload-jobs.service';
import { CustomerAiImportController } from '../../customers/ai-import/customer-ai-import.controller';
import { CustomerAiImportService } from '../../customers/ai-import/customer-ai-import.service';
import { CustomersBulkController } from '../../customers/customers-bulk.controller';
import { CustomersBulkService } from '../../customers/customers-bulk.service';
import { InventoryAdjustmentsBulkService } from '../../inventory/adjustments/inventory-adjustments-bulk.service';
import { InventoryAdjustmentsController } from '../../inventory/adjustments/inventory-adjustments.controller';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { InventorySerialNumbersController } from '../../inventory/serial-numbers/inventory-serial-numbers.controller';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { CrmSegmentMembersService } from '../../customers/crm/segments/crm-segment-members.service';
import { CrmSegmentsController } from '../../customers/crm/segments/crm-segments.controller';
import { MemberBulkScannerController } from '../../memberships/member-bulk-scanner.controller';
import { MemberBulkScannerService } from '../../memberships/member-bulk-scanner.service';
import { EmployeesBulkController } from '../../payroll/employees/employees-bulk.controller';
import { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import { ProductsBulkImageController } from '../../products/products-bulk-image.controller';
import { ProductsBulkImageService } from '../../products/products-bulk-image.service';
import { ProductsBulkController } from '../../products/products-bulk.controller';
import { ProductsBulkService } from '../../products/products-bulk.service';
import { WriteBatchExecutorService } from '../../vex/services/write-batch-executor.service';
import { writeBatchArgsHash } from '../../vex/services/write-batch.service';
import { AiConsentService } from '../ai/ai-consent.service';
import { ImportAiController } from '../ai/import-ai.controller';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportsController } from '../imports.controller';
import { ImportHistoryController } from '../history/import-history.controller';
import { ImportRowOutcomesController } from '../outcomes/import-row-outcomes.controller';
import { ImportRevertsController } from '../revert/import-reverts.controller';
import { ImportRevertService } from '../revert/import-revert.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { agentImportRowsKey, AgentImportCounterService } from './agent-import-counter.service';
import { AgentImportRowsSource } from './agent-import-rows.interceptor';
import { ImportVexEligibility } from './import-vex-eligibility';
import { importRouteApproval, importRouteCard } from './import-tools.registrar';
import { ANA, customers, LOAD, world } from './testing/import-tools-world';

/**
 * u5-12b (§10.3, D7). Como dueño de tienda, quiero que aprobar una tarjeta de
 * Vex no se salte la regla: lo que se carga en el Importador se carga ahí, por
 * cualquier ruta; y que mis pantallas de siempre sigan igual.
 *
 * Real controllers, marks, interceptor, bridge catalog, bridge tools, registry
 * and batch executor over a real HTTP server; the services that write are doubles.
 */

/** What any of the old services answers: enough for its controller to go on. */
const ANSWER = {
  total: 1, successful: 1, succeeded: 1, created: 1, updated: 0, failed: 0, skipped: 0, imported: 1, total_parsed: 1,
  duplicates_skipped: 0, isValid: true, validProducts: [], validEmployees: [], job_id: 'job', id: 5, results: [],
};

/** Every method answers `ANSWER` and is counted; the Nest hooks stay out. */
function serviceDouble(): any {
  const methods = new Map<string, jest.Mock>();
  return new Proxy({}, {
    get: (_target, key) => {
      if (typeof key === 'symbol' || key === 'then' || /^(on|before)[A-Z]/.test(key)) return undefined;
      if (!methods.has(key)) methods.set(key, jest.fn(() => ({ ...ANSWER })));
      return methods.get(key);
    },
  });
}

const CONTROLLERS = [
  BulkImportController, InventoryAdjustmentsController, InventorySerialNumbersController, BankTransactionsController,
  ProductsBulkController, ProductsBulkImageController, EmployeesBulkController, CustomersBulkController,
  CustomerAiImportController, MemberBulkScannerController, ImportAiController, ImportRevertsController,
  // Before `ImportsController`, as in the module: `history` is not a `:public_id`.
  ImportHistoryController, ImportsController, CrmSegmentsController, ImportRowOutcomesController,
];

type Token = abstract new (...args: any[]) => unknown;
type Reach = [Token, string];

/** path · body · with file · what writes · reason · module of the link */
const MARKED: [string, object, boolean, Reach, string, string | undefined][] = [
  ['inventory/adjustments/bulk/upload', { location_id: 1 }, true, [InventoryAdjustmentsBulkService, 'uploadFromFile'], 'stock', 'inventory_adjustments'],
  ['inventory/adjustments/bulk/upload-session', { session_id: 's' }, false, [InventoryAdjustmentsBulkService, 'uploadFromSession'], 'stock', 'inventory_adjustments'],
  ['inventory/adjustments/bulk/jobs', { session_id: 's' }, false, [BulkUploadJobsService, 'enqueue'], 'stock', 'inventory_adjustments'],
  ['inventory/adjustments/batch', { location_id: 1, items: [] }, false, [InventoryAdjustmentsService, 'batchCreateAdjustments'], 'stock', 'inventory_adjustments'],
  ['inventory/adjustments/batch-complete', { location_id: 1, items: [] }, false, [InventoryAdjustmentsService, 'batchCreateAndComplete'], 'stock', 'inventory_adjustments'],
  ['inventory/serial-numbers/bulk', { items: [] }, false, [InventorySerialNumbersService, 'bulkBackfill'], 'stock', 'serial_numbers'],
  ['accounting/bank-reconciliation/transactions/import', { bank_account_id: '1' }, true, [BankTransactionsService, 'importStatement'], 'accounting', 'bank_statement'],
  ['products/bulk/upload', { products: [] }, false, [ProductsBulkService, 'uploadProducts'], 'file', 'products'],
  ['products/bulk/upload/file', {}, true, [ProductsBulkService, 'uploadProducts'], 'file', 'products'],
  ['products/bulk/upload-session', { session_id: 's' }, false, [ProductsBulkService, 'uploadProductsFromSession'], 'file', 'products'],
  ['products/bulk/jobs', { session_id: 's' }, false, [BulkUploadJobsService, 'enqueue'], 'file', 'products'],
  ['payroll/employees/bulk/upload', { employees: [] }, false, [EmployeesBulkService, 'uploadEmployees'], 'file', 'employees'],
  ['payroll/employees/bulk/upload/file', {}, true, [EmployeesBulkService, 'uploadEmployees'], 'file', 'employees'],
  ['payroll/employees/bulk/upload-session', { session_id: 's' }, false, [EmployeesBulkService, 'uploadFromSession'], 'file', 'employees'],
  ['payroll/employees/bulk/jobs', { session_id: 's' }, false, [BulkUploadJobsService, 'enqueue'], 'file', 'employees'],
  ['customers/bulk/upload', { customers: [] }, false, [CustomersBulkService, 'uploadCustomers'], 'file', 'customers'],
  ['customers/bulk/jobs', { customers: [] }, false, [BulkUploadJobsService, 'enqueue'], 'file', 'customers'],
  ['customers/ai-import/async', {}, true, [AiScanJobService, 'enqueue'], 'file', 'customers'],
  ['memberships/bulk-scan/async', {}, true, [AiScanJobService, 'enqueue'], 'file', 'memberships'],
  ['products/bulk-images/upload', {}, true, [ProductsBulkImageService, 'processImageZip'], 'file', 'product_images_zip'],
  ['products/bulk-images/upload-session', { session_id: 's' }, false, [ProductsBulkImageService, 'processImageZipFromSession'], 'file', 'product_images_zip'],
  ['customers/crm/segments/5/members/import', { identifiers: ['a@correo.co'] }, false, [CrmSegmentMembersService, 'importIdentifiers'], 'file', 'crm_segment_members'],
  ['customers/ai-import/commit', { customers: [] }, false, [CustomerAiImportService, 'commit'], 'ai_rows', 'customers'],
  ['memberships/bulk-scan/commit', { members: [] }, false, [MemberBulkScannerService, 'commitRoster'], 'ai_rows', 'memberships'],
];

describe('Rutas viejas y rutas del Importador, pedidas por un asistente', () => {
  const w = world();
  const doubles = new Map<unknown, any>();
  const double = (token: unknown) => {
    if (!doubles.has(token)) doubles.set(token, serviceDouble());
    return doubles.get(token);
  };
  const spy = ([token, method]: Reach): jest.Mock => double(token)[method];
  const sessions = new Map<string, any>();
  const env = { PORT: process.env.PORT, API_PREFIX: process.env.API_PREFIX };
  let app: INestApplication;
  let catalog: ApiCatalogService;
  let registry: AIToolRegistry;

  /** The person's session: the bridge replays its token against the real routes. */
  const as = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        ...ANA, is_super_admin: false, is_owner: false, roles: [], app_type: 'STORE_ADMIN', access_token: 'token-de-prueba',
        permissions: [...ANA.permissions, ...LOAD, 'store:imports:read', 'store:imports:revert', ...catalog.coveredPermissions()],
      } as any,
      fn,
    );

  beforeAll(async () => {
    const use = (provide: any, useValue: any) => ({ provide, useValue });
    const module = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: CONTROLLERS,
      providers: [
        ResponseService,
        ApiCatalogService,
        use(AgentImportCounterService, w.counter),
        use(ImportVexEligibility, w.eligibility),
        use(ImportRunLifecycleService, w.lifecycle),
        use(ImportRunAccessService, w.access),
        use(BulkImportSessionService, {
          getOrThrow: async (id: string) => {
            if (!sessions.has(id)) throw new Error(`sin sesión ${id}`);
            return sessions.get(id);
          },
        }),
        { provide: AgentImportRowsSource, useClass: BulkImportRowsSource },
      ],
    })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard).useValue({ canActivate: () => true })
      .overrideGuard(IndustryModuleGuard).useValue({ canActivate: () => true })
      .useMocker(double)
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = { id: ANA.user_id, store_id: ANA.store_id, organization_id: ANA.organization_id };
      void RequestContextService.runIsolated({ ...ANA, is_super_admin: false, is_owner: false, roles: [] } as any, async () => next());
    });
    await app.listen(0, '127.0.0.1');
    process.env.PORT = String((app.getHttpServer().address() as AddressInfo).port);
    delete process.env.API_PREFIX;
    catalog = app.get(ApiCatalogService);
    const routeCard = importRouteCard(w.tools);
    catalog.registerAgentImportCheck('chat', routeCard, importRouteApproval(routeCard));
    registry = w.toolRegistry;
    registry.registerMany(
      createApiBridgeTools({
        catalog,
        attachments: {
          read: async () => ({ buffer: Buffer.from('a,b'), mime_type: 'text/csv', original_name: 'clientes.csv', record: { id: 41, s3_key: 'k' } }),
          storageKey: async () => ({ s3_key: 'k', original_name: 'clientes.csv' }),
          linkTo: jest.fn(),
        } as any,
      }),
    );
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await app.close();
  });
  beforeEach(() => {
    sessions.clear();
    w.redis.values.clear();
    jest.clearAllMocks();
    // It writes every row of the page.
    spy([BulkImportService, 'apply']).mockImplementation((_entity: string, _endpoint: string, dto: any) => ({
      ...ANSWER, successful: sessions.get(dto.session_id)?.rows.length ?? 1,
    }));
  });

  const post = (path: string, body: object, file = false, headers: Record<string, string> = {}) => {
    const call = request(app.getHttpServer()).post(`/api/store/${path}`).set(headers);
    if (!file) return call.send(body);
    for (const [key, value] of Object.entries(body)) call.field(key, String(value));
    return call.attach('file', Buffer.from('a,b\n1,2'), { filename: 'datos.csv', contentType: 'text/csv' });
  };
  const VEX = (conversation?: number) => ({ 'X-Vendix-Agent': 'vex', ...(conversation ? { 'X-Vendix-Conversation': String(conversation) } : {}) });
  /** `list_endpoints` of the importer for this person. */
  const mapOfImports = () => catalog.listFor(RequestContextService.getContext()?.permissions ?? [], 'store', 'imports');
  /** `write_endpoint` as the loop calls it: the card, or the reason there is none. */
  const card = (path: string, body: object = {}, more: object = {}, conversationId = 77) =>
    as(async () => {
      const error = (await registry
        .executeTool('write_endpoint', { path, method: 'POST', body, ...more }, { conversationId, invokingAgentKey: 'vex' })
        .then((out) => { throw new Error(`se ejecutó sin aprobar: ${out}`); }, (e: unknown) => e)) as VendixHttpException;
      const answer = error.getResponse?.() as any;
      if (answer?.error_code !== 'AI_AGENT_005') throw error;
      return { message: String(answer.message), token: answer.details?.confirmation_token ?? null };
    });
  /** The person approves a card issued before the rule could refuse it. */
  const approveOld = (path: string, body: object, more: object = {}) =>
    as(async () =>
      JSON.parse(
        await registry.executeTool('write_endpoint', { path, method: 'POST', body, ...more }, {
          confirmationToken: 'token-viejo', conversationId: 77, invokingAgentKey: 'vex',
        }),
      ),
    );
  const bulkSession = (id: string, entity: string, rows: number) =>
    sessions.set(id, {
      session_id: id, store_id: ANA.store_id, user_id: ANA.user_id, entity, apply_endpoint: `store/bulk-import/${entity}/apply`,
      applied_row_numbers: [], orphan_variant_policy: 'ask',
      rows: Array.from({ length: rows }, (_, i) => ({ row_number: i + 1, action: 'create', issues: [] })),
    });

  describe('con el Importador abierto a Vex (O5)', () => {
    useImportScope();

    it.each(MARKED)('%s: el asistente recibe 409 con el enlace; la pantalla carga como hoy', async (path, body, file, reach, reason, target) => {
      const agent = await post(path, body, file, VEX(77));
      expect(agent.status).toBe(409);
      expect(agent.body).toMatchObject({
        error_code: 'IMPORT_VEX_HANDOFF_REQUIRED',
        details: { reason, handoff: { context: target, url: `/admin/settings/imports/new?context=${target}&from=vex&conversation=77` } },
      });
      // Nothing of the module ran: neither the write nor the reading of the file.
      expect(spy(reach)).not.toHaveBeenCalled();

      const screen = await post(path, body, file);
      expect({ status: screen.status < 300, body: screen.body }).toMatchObject({ status: true, body: { success: true } });
      expect(spy(reach)).toHaveBeenCalledTimes(1);
      expect(w.redis.values.size).toBe(0);
    });

    it('leer con IA y deshacer: 409, sin gastar saldo ni tocar datos, también si se aprobó la tarjeta', async () => {
      for (const [path, body, reach] of [
        ['imports/run-1/ai-read', { mode: 'all', revision: 1 }, [AiConsentService, 'read']],
        ['imports/run-1/revert', { scope: 'all' }, [ImportRevertService, 'start']],
      ] as [string, object, Reach][]) {
        expect((await post(path, body, false, VEX(77))).body).toMatchObject({
          error_code: 'IMPORT_VEX_HANDOFF_REQUIRED',
          details: { reason: 'importer_action', handoff: { public_id: 'run-1', url: '/admin/settings/imports/run-1?from=vex&conversation=77' } },
        });
        const { token, message } = await card(`store/${path}`, body);
        expect(token).toBeNull();
        expect(message).toContain('/admin/settings/imports/run-1?from=vex&conversation=77');
        expect(await approveOld(`store/${path}`, body)).toMatchObject({ applied: false, error_code: 'REQUIRES_IMPORTER', handoff: { reason: 'importer_action' } });
        expect(spy(reach)).not.toHaveBeenCalled();
      }
      expect(w.pool.used).toBe(0);
      expect(w.pool.consume).not.toHaveBeenCalled();
    });

    it('aprobar la tarjeta de write_endpoint a adjustments/batch no se salta la regla', async () => {
      const body = { location_id: 1, items: [{ product_id: 1, new_quantity: 5 }] };
      expect(await approveOld('store/inventory/adjustments/batch', body)).toMatchObject({
        applied: false, error_code: 'REQUIRES_IMPORTER', requires_importer: true,
        handoff: { reason: 'stock', url: '/admin/settings/imports/new?context=inventory_adjustments&from=vex&conversation=77' },
      });
      expect(spy([InventoryAdjustmentsService, 'batchCreateAdjustments'])).not.toHaveBeenCalled();
    });

    it('un lote aprobado que trae serial-numbers/bulk tampoco', async () => {
      const args = { path: 'store/inventory/serial-numbers/bulk', method: 'POST', body: { items: [] } };
      const step = {
        step_id: 's1', order: 1, tool: 'write_endpoint', arguments: args, label: 'Cargar seriales', args_hash: writeBatchArgsHash('write_endpoint', args),
        preview_hash: 'p', tool_version: '1', preview: { status: 'ok', target: 't', changes: [] }, affected_records: 1, compensable: false, status: 'pending',
      };
      const row = {
        id: 'b1', store_id: ANA.store_id, organization_id: ANA.organization_id, user_id: ANA.user_id, conversation_id: 77,
        goal: 'Seriales', status: 'proposed', steps: [step], created_at: new Date(),
      };
      const updateMany = jest.fn(async (_args: any) => ({ count: 1 }));
      const outputs: any[] = [];
      const executor = new WriteBatchExecutorService(
        { ai_agent_write_batches: { updateMany } } as any,
        { loadOwned: async () => row, getView: async () => ({ id: 'b1' }) } as any,
        registry,
        { issue: async () => 'token' } as any,
        {
          applyDurableEffect: async (_input: unknown, dispatch: () => Promise<string>) => {
            const output = await dispatch();
            outputs.push(JSON.parse(output));
            const applied = JSON.parse(output).applied === true;
            return { output, result: { status: applied ? 'ok' : 'error', effect_status: applied ? 'applied' : 'not_applied' } };
          },
        } as any,
        serviceDouble(),
        { log: async () => undefined } as any,
        { consumeAIQuota: async () => undefined } as any,
        { emit: jest.fn() } as any,
      );
      await as(() => executor.approve({ batchId: 'b1', userId: ANA.user_id, stepIds: ['s1'] }));
      expect(outputs).toEqual([
        expect.objectContaining({
          applied: false, error_code: 'REQUIRES_IMPORTER',
          handoff: expect.objectContaining({ reason: 'stock', url: '/admin/settings/imports/new?context=serial_numbers&from=vex&conversation=77' }),
        }),
      ]);
      const last = updateMany.mock.calls.map(([call]) => call.data).filter((data) => data.summary).pop();
      expect(last.status).toBe('failed');
      expect(spy([InventorySerialNumbersService, 'bulkBackfill'])).not.toHaveBeenCalled();
    });

    it('proponer una carga vieja no muestra tarjeta: da el motivo, el enlace y el archivo', async () => {
      const file = await card('store/customers/bulk/upload', { customers: [] });
      expect(file.token).toBeNull();
      expect(file.message).toContain('/admin/settings/imports/new?context=customers&from=vex&conversation=77');
      const withFile = await approveOld('store/customers/ai-import/async', {}, { attachment_id: 'att_41' });
      expect(withFile).toMatchObject({ applied: false, error_code: 'REQUIRES_IMPORTER', handoff: { reason: 'file', attachment_id: 'att_41' } });
      expect(spy([AiScanJobService, 'enqueue'])).not.toHaveBeenCalled();
      expect(w.confirmations.issue).not.toHaveBeenCalled();
    });

    it('con el archivo en el chat, la tarjeta y el siguiente paso mandan a import_start con ese adjunto', async () => {
      const preview = await card('store/customers/ai-import/async', {}, { attachment_id: 'att_41' });
      expect(preview).toMatchObject({ token: null, message: expect.stringMatching(/import_start.*"att_41"/) });
      const old = await approveOld('store/customers/ai-import/async', {}, { attachment_id: 'att_41' });
      expect(old.next_step).toMatch(/import_start.*"att_41"/);
      // Without a file there is nothing to start.
      expect((await approveOld('store/customers/bulk/upload', { customers: [] })).next_step).not.toContain('import_start');
    });

    it('sin permiso del Importador, el 409 dice por qué no hay enlace', async () => {
      const without = <T>(fn: () => Promise<T>) =>
        as(async () => {
          const context = RequestContextService.getContext()!;
          return RequestContextService.runIsolated(
            { ...context, permissions: (context.permissions ?? []).filter((p) => p !== 'store:imports:use') } as any, fn,
          );
        });
      const out = await without(async () =>
        JSON.parse(await registry.executeTool('write_endpoint', { path: 'store/customers/ai-import/async', method: 'POST', body: {}, attachment_id: 'att_41' }, {
          confirmationToken: 'token-viejo', conversationId: 77, invokingAgentKey: 'vex',
        })),
      );
      expect(out).toMatchObject({ applied: false, error_code: 'REQUIRES_IMPORTER' });
      expect(out.handoff.url).toBeUndefined();
      expect(out.handoff.message).toMatch(/No tienes acceso al Importador/);
      expect(out.next_step).not.toContain('import_start');
    });

    describe('confirmar una importación por write_endpoint', () => {
      const confirmArgs = (run: any) => ({ path: `store/imports/${run.public_id}/confirm`, method: 'POST', body: { revision: run.revision } });
      const options = { conversationId: 77, invokingAgentKey: 'vex' };
      const propose = (args: any) =>
        as(async () => {
          const error = (await registry.executeTool('write_endpoint', args, options).catch((e: unknown) => e)) as any;
          return error.getResponse().details;
        });
      const approve = (args: any) =>
        as(async () => JSON.parse(await registry.executeTool('write_endpoint', args, { ...options, confirmationToken: 'token-de-tarjeta' })));

      it('dice que quedó en cola, no que ya se creó', async () => {
        const { run } = await w.ready(customers(3));
        const args = confirmArgs(run);
        await propose(args);
        const out = await approve(args);
        expect(w.launcher.launch).toHaveBeenCalledTimes(1);
        expect(out.applied).toBe(true);
        expect(out.summary).toMatch(/en cola/);
        expect(out.note).toMatch(/import_status/);
        expect(JSON.stringify(out)).not.toMatch(/lo creé|quedó aplicado/);
      });

      it('si el aviso de archivo repetido aparece después de la tarjeta, no carga y vuelve a preguntar', async () => {
        const { run } = await w.ready(customers(3));
        const args = confirmArgs(run);
        expect((await propose(args)).preview.message).not.toContain('ya se cargó');
        w.repeated.set(w.db.rows('import_sources', { run_id: run.id })[0].id, { via: 'bulk', loaded_at: '2026-12-04T15:00:00.000Z' });
        try {
          const blind = await approve(args);
          expect(blind).toMatchObject({ applied: false, error: expect.stringContaining('Este archivo ya se cargó el 04/12/2026') });
          expect(w.launcher.launch).not.toHaveBeenCalled();
          expect((await propose(args)).preview.message).toContain('ya se cargó');
          expect((await approve(args)).summary).toMatch(/en cola/);
          expect(w.launcher.launch).toHaveBeenCalledTimes(1);
        } finally {
          w.repeated.clear();
        }
      });

      it('si no se puede volver a leer la importación, lo dice y no carga (u5-42)', async () => {
        const { run } = await w.ready(customers(3));
        const args = confirmArgs(run);
        await propose(args);
        const down = jest.spyOn(w.access, 'authored').mockRejectedValueOnce(new Error('base ocupada'));
        try {
          const blind = await approve(args);
          expect(down).toHaveBeenCalledTimes(1);
          expect(blind).toMatchObject({ applied: false, error: expect.stringContaining('No pudimos comprobar si este archivo ya se había cargado') });
          expect(w.launcher.launch).not.toHaveBeenCalled();
        } finally {
          down.mockRestore();
        }
        expect((await approve(args)).summary).toMatch(/en cola/);
        // What the import itself refuses is still said by its own route.
        const old = { ...args, body: { revision: run.revision + 5 } };
        expect(JSON.stringify(await approve(old))).not.toContain('No pudimos comprobar');
      });
    });

    it('call_endpoint no lee filas, columnas ni decisiones de una importación; el historial sí', async () => {
      const read = (path: string) => as(async () => JSON.parse(await registry.executeTool('call_endpoint', { path }, { conversationId: 77, invokingAgentKey: 'vex' })));
      for (const path of ['run-1', 'run-1/decisions', 'run-1/tables/1/columns', 'run-1/tables/1/rows', 'run-1/outcomes', 'run-1/reverts/latest/blocked']) {
        expect(await read(`store/imports/${path}`)).toMatchObject({ error: expect.any(String), note: expect.stringContaining('import_status') });
      }
      expect(await read('store/imports/history')).not.toHaveProperty('error');
      // u5-42: `reverts/..` matched the counts of an undo and asked for the whole import.
      const asked = jest.spyOn(global, 'fetch');
      for (const last of ['..', '%2e%2e', '%2E%2E', '%252e%252e', '%\t2e%\t2e', '%2\ne%2\ne']) {
        expect(await read(`store/imports/run-1/reverts/${last}`)).toMatchObject({ error_code: 'API_BRIDGE_PATH_INVALID' });
      }
      expect(asked).not.toHaveBeenCalled();
      asked.mockRestore();
    });

    it('confirmar por la ruta muestra la misma regla que import_confirm: 501 filas van por enlace', async () => {
      const { run } = await w.ready(customers(501));
      const path = `store/imports/${run.public_id}/confirm`;
      const { token, message } = await card(path, { revision: run.revision });
      expect(token).toBeNull();
      expect(message).toContain('Son 501 filas');
      expect((await post(`imports/${run.public_id}/confirm`, { revision: run.revision }, false, VEX(77))).status).toBe(409);
      expect(w.launcher.launch).not.toHaveBeenCalled();
      const { run: small } = await w.ready(customers(3));
      expect((await card(`store/imports/${small.public_id}/confirm`, { revision: small.revision })).token).not.toBeNull();
    });

    describe('bulk-import/*/apply suma con todo lo demás de la conversación', () => {
      const apply = (entity: string, id: string, headers: Record<string, string>, more: object = {}) =>
        post(`bulk-import/${entity}/apply`, { session_id: id, ...more }, false, headers);
      const KEY = agentImportRowsKey(ANA.store_id, 77);

      it('300 clientes y luego 250 proveedores: el segundo, 409 con el enlace', async () => {
        bulkSession('c', 'customers', 300);
        bulkSession('p', 'suppliers', 250);
        expect((await apply('customers', 'c', VEX(77))).status).toBe(200);
        const second = await apply('suppliers', 'p', VEX(77));
        expect(second.status).toBe(409);
        expect(second.body).toMatchObject({
          message: 'Son 250 filas y en esta conversación ya van 300: más de las 500 que puedo confirmar aquí',
          details: { reason: 'rows', handoff: { url: '/admin/settings/imports/new?context=suppliers&from=vex&conversation=77' } },
        });
        expect(spy([BulkImportService, 'apply'])).toHaveBeenCalledTimes(1);
        expect(w.redis.values.get(KEY)).toBe(300);
        // Asked again as a card, it is not even proposed.
        const proposal = await card('store/bulk-import/suppliers/apply', { session_id: 'p' });
        expect(proposal).toMatchObject({ token: null, message: expect.stringContaining('ya van 300') });
      });

      it('300 por bulk-import y 250 por import_confirm: el segundo no carga', async () => {
        bulkSession('c', 'customers', 300);
        await apply('customers', 'c', VEX(77));
        const { run } = await w.ready(customers(250));
        const proposal = await w.propose('import_confirm', { public_id: run.public_id, revision: run.revision }, ANA, { conversationId: 77 });
        expect(proposal).toMatchObject({ token: null, message: expect.stringContaining('ya van 300') });
        expect((await post(`imports/${run.public_id}/confirm`, { revision: run.revision }, false, VEX(77))).body.details.reason).toBe('rows');
        expect(w.launcher.launch).not.toHaveBeenCalled();
      });

      it('dos de 300 a la vez: uno 200, otro 409, y quedan 300', async () => {
        bulkSession('a', 'customers', 300);
        bulkSession('b', 'suppliers', 300);
        const both = await Promise.all([apply('customers', 'a', VEX(77)), apply('suppliers', 'b', VEX(77))]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(w.redis.values.get(KEY)).toBe(300);
      });

      it('sin conversación: dos de 300 pasan y una de 501 no', async () => {
        bulkSession('a', 'customers', 300);
        bulkSession('b', 'customers', 501);
        expect((await apply('customers', 'a', VEX())).status).toBe(200);
        expect((await apply('customers', 'a', VEX())).status).toBe(200);
        expect((await apply('customers', 'b', VEX(), { limit: 501 })).status).toBe(409);
        expect(w.redis.values.size).toBe(0);
      });

      it('con stock inicial, 409 aunque sea una fila; la pantalla carga las que sean', async () => {
        bulkSession('a', 'products', 1);
        expect((await apply('products', 'a', VEX(77), { initial_load_ack: true })).body.details.reason).toBe('stock');
        bulkSession('b', 'products', 500);
        for (let i = 0; i < 2; i++) expect((await apply('products', 'b', {}, { initial_load_ack: true })).status).toBe(200);
        expect(spy([BulkImportService, 'apply'])).toHaveBeenCalledTimes(2);
        expect(w.redis.values.size).toBe(0);
      });
    });

    it('el mapa del asistente trae el historial y los conteos del deshacer, confirmar y responder; nada con valores del archivo', async () => {
      const routes = await as(async () => mapOfImports().map((e) => `${e.method} ${e.path}`));
      expect(routes.filter((route) => !route.startsWith('GET ')).sort()).toEqual([
        'PATCH store/imports/:public_id/decisions/:decision_id', 'POST store/imports/:public_id/confirm',
      ]);
      expect(routes.filter((route) => route.startsWith('GET ')).sort()).toEqual([
        'GET store/imports/:public_id/reverts/:revert_public_id', 'GET store/imports/:public_id/reverts/latest', 'GET store/imports/history',
      ]);
    });
  });

  describe('con O5 abierto y un módulo todavía diferido', () => {
    useImportScope(undefined, []);

    it('el ZIP de imágenes termina en «aún no se importa aquí», en la ruta y en la tarjeta', async () => {
      const agent = await post('products/bulk-images/upload-session', { session_id: 's' }, false, VEX(77));
      expect(agent.status).toBe(409);
      expect(agent.body).toMatchObject({ message: 'Imágenes de productos: aún no se importa aquí', details: { reason: 'unsupported' } });
      expect(await card('store/products/bulk-images/upload', {}, { attachment_id: 'att_41' })).toMatchObject({
        token: null, message: expect.stringContaining('Imágenes de productos: aún no se importa aquí'),
      });
      // A module that does load keeps the ordinary reason.
      expect((await post('customers/bulk/upload', { customers: [] }, false, VEX(77))).body.details.reason).toBe('file');
    });
  });

  describe('mientras Vex no importe (antes de O5)', () => {
    it('las vías viejas siguen siendo las del asistente', async () => {
      const body = { location_id: 1, items: [] };
      expect((await post('inventory/adjustments/batch', body, false, VEX(77))).status).toBe(201);
      expect((await post('customers/bulk/upload', { customers: [] }, false, VEX(77))).status).toBe(201);
      bulkSession('a', 'customers', 400);
      for (let i = 0; i < 2; i++) expect((await post('bulk-import/customers/apply', { session_id: 'a' }, false, VEX(77))).status).toBe(200);
      expect(w.redis.values.size).toBe(0);
    });

    it('el Importador no aparece en el mapa, y su IA y su deshacer siguen cerrados', async () => {
      expect(await as(async () => mapOfImports())).toEqual([]);
      expect(catalog.find('store/imports/run-1/confirm', 'POST')).toBeUndefined();
      expect((await post('imports/run-1/revert', { scope: 'all' }, false, VEX(77))).status).toBe(409);
      expect(spy([ImportRevertService, 'start'])).not.toHaveBeenCalled();
    });
  });
});

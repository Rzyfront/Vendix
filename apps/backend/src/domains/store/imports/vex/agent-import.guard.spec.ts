/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ImportDocumentLinesController } from '../adapters/document-lines/import-document-lines.controller';
import { AiConsentService } from '../ai/ai-consent.service';
import { ImportAiController } from '../ai/import-ai.controller';
import { AiPauseService } from '../analysis/ai-pause.service';
import { ImportSourceArchiveController } from '../archive/import-source-archive.controller';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { PageRereadService } from '../extract/document/page-reread.service';
import { ImportReceivedXmlController } from '../extract/xml-ubl-derive/import-received-xml.controller';
import { ImportHistoryController } from '../history/import-history.controller';
import { ImportsController } from '../imports.controller';
import { ImportSourceRemoveService } from '../ingest/import-source-remove.service';
import { ImportRowOutcomesController } from '../outcomes/import-row-outcomes.controller';
import { ImportReportsController } from '../reports/import-reports.controller';
import { ImportRevertsController } from '../revert/import-reverts.controller';
import { ImportRevertService } from '../revert/import-revert.service';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportSplitController } from '../split/import-split.controller';
import { ImportSplitService } from '../split/import-split.service';
import { ImportYearSplitService } from '../runs/import-year-split.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { AGENT_IMPORT_GUARD_KEY, type AgentImportGuardMeta } from './agent-import.guard';
import { ImportVexEligibility } from './import-vex-eligibility';

/**
 * u5-12a (§10.3). Como dueño de tienda, quiero que el asistente no pueda gastar
 * mi saldo de IA, editar ni deshacer una importación por su cuenta: que me dé
 * el enlace; y que mi pantalla siga igual que hoy.
 */
const CONTROLLERS = [
  ImportsController, ImportAiController, ImportRevertsController, ImportSplitController, ImportSourceArchiveController,
  ImportHistoryController, ImportReportsController, ImportRowOutcomesController, ImportDocumentLinesController, ImportReceivedXmlController,
];

/** `MÉTODO ruta` → mark of every route of `store/imports` that is not a read. */
const mutating = (): [string, AgentImportGuardMeta | undefined][] =>
  CONTROLLERS.flatMap((controller) => {
    const proto = (controller as any).prototype;
    return Object.getOwnPropertyNames(proto).flatMap((name) => {
      const handler = Object.getOwnPropertyDescriptor(proto, name)?.value;
      const method = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
      if (method === undefined || method === RequestMethod.GET) return [];
      return [[`${RequestMethod[method]} ${Reflect.getMetadata(PATH_METADATA, handler)}`, Reflect.getMetadata(AGENT_IMPORT_GUARD_KEY, handler)]] as any;
    });
  });

describe('Marcas de store/imports', () => {
  it('toda ruta que no es de lectura lleva marca, y solo cuatro son del chat', () => {
    const routes = mutating();
    expect(routes.length).toBeGreaterThan(35);
    expect(routes.filter(([, meta]) => !meta).map(([route]) => route)).toEqual([]);
    expect(routes.filter(([, meta]) => meta?.mark === 'chat').map(([route]) => route).sort()).toEqual([
      'PATCH :public_id/decisions/:decision_id', 'POST /', 'POST :public_id/cancel', 'POST :public_id/confirm',
    ]);
    expect(routes.filter(([, meta]) => meta && !['chat', 'importer_only'].includes(meta.mark))).toEqual([]);
  });
});

describe('Rutas del Importador pedidas por un asistente', () => {
  useImportScope();
  const RUN = 'run-1';
  const spies = {
    consent: { read: jest.fn(async () => ({ status: 'analyzing' })) },
    pauses: { findRun: jest.fn(async () => ({ id: 1 })), resumeNow: jest.fn(async () => ({ status: 'analyzing' })), scheduleAtReset: jest.fn() },
    pages: { reread: jest.fn(async () => ({ estimate: 1 })) },
    reverts: { start: jest.fn(async () => ({ status: 'queued' })), preview: jest.fn(async () => ({ preview: {}, summary: 'x' })), requestApproval: jest.fn() },
    splitter: { requestSplit: jest.fn(async () => ({ status: 'analyzing' })), assertConfirmOrder: jest.fn(async () => undefined), assertFilesEditable: jest.fn() },
    periods: { choose: jest.fn(async () => ({ status: 'analyzing' })), resume: jest.fn(async () => ({ part: 3 })) },
    lifecycle: { continuePartial: jest.fn(async () => ({ status: 'queued' })), confirm: jest.fn(async () => ({ status: 'queued' })) },
    eligibility: { confirm: jest.fn(async () => ({ status: 'queued' })), assertAnswer: jest.fn() },
  };
  let app: INestApplication;

  beforeAll(async () => {
    const use = (provide: any, useValue: any) => ({ provide, useValue });
    const module = await Test.createTestingModule({
      controllers: [ImportsController, ImportAiController, ImportRevertsController, ImportSplitController],
      providers: [
        ResponseService,
        use(AiConsentService, spies.consent),
        use(AiPauseService, spies.pauses),
        use(PageRereadService, spies.pages),
        use(ImportRevertService, spies.reverts),
        use(ImportSplitService, spies.splitter),
        use(ImportYearSplitService, spies.periods),
        use(ImportRunLifecycleService, spies.lifecycle),
        use(ImportVexEligibility, spies.eligibility),
        use(ImportRunAccessService, { authored: jest.fn(async () => ({ id: 1 })), assertNoEditInFlight: jest.fn() }),
        ...[ImportRunsService, ImportRunViewService, ImportStagingService, ImportRunControlService, ImportSourceRemoveService].map((t) => use(t, {})),
      ],
    })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  const ROUTES: [string, string, object, () => jest.Mock][] = [
    ['ai-read', 'ai-read', { mode: 'all', revision: 1 }, () => spies.consent.read],
    ['ai-resume', 'ai-resume', { revision: 1 }, () => spies.pauses.resumeNow],
    ['reread', 'pages/reread', { revision: 1, confirm_replace: true, selector: 'failed_ai' }, () => spies.pages.reread],
    ['split', 'split', {}, () => spies.splitter.requestSplit],
    ['large', 'large', { mode: 'periods', revision: 1 }, () => spies.periods.choose],
    ['periods/continue', 'periods/continue', {}, () => spies.periods.resume],
    ['deshacer', 'revert', { scope: 'all' }, () => spies.reverts.start],
    ['Continuar', 'continue', {}, () => spies.lifecycle.continuePartial],
  ];

  it.each(ROUTES)('%s: 409 con el enlace y nada pasa; sin el encabezado, como hoy', async (_name, path, body, spy) => {
    const url = `/store/imports/${RUN}/${path}`;
    const agent = await request(app.getHttpServer()).post(url).set('X-Vendix-Agent', 'vexi').set('X-Vendix-Conversation', '77').send(body);
    expect(agent.status).toBe(409);
    expect(agent.body).toMatchObject({
      error_code: 'IMPORT_VEX_HANDOFF_REQUIRED',
      message: 'Esto se hace en el Importador, donde ves el costo y lo confirmas tú',
      details: { reason: 'importer_action', handoff: { public_id: RUN, url: `/admin/settings/imports/${RUN}?from=vexi&conversation=77` } },
    });
    // An empty header is an agent as well.
    expect((await request(app.getHttpServer()).post(url).set('X-Vendix-Agent', '').send(body)).status).toBe(409);
    expect(spy()).not.toHaveBeenCalled();

    const screen = await request(app.getHttpServer()).post(url).send(body);
    expect(screen.status).toBeLessThan(300);
    expect(spy()).toHaveBeenCalledTimes(1);
  });

  it('confirm: el asistente pasa por la regla del chat; la pantalla no', async () => {
    const url = `/store/imports/${RUN}/confirm`;
    await request(app.getHttpServer()).post(url).set('X-Vendix-Agent', 'vex').set('X-Vendix-Conversation', '77').send({ revision: 3 });
    expect(spies.eligibility.confirm).toHaveBeenCalledWith(RUN, { revision: 3 }, { agent_key: 'vex', conversation_id: 77 });
    expect(spies.lifecycle.confirm).not.toHaveBeenCalled();
    await request(app.getHttpServer()).post(url).send({ revision: 3, ai_review_ack: true });
    expect(spies.eligibility.confirm).toHaveBeenCalledTimes(1);
    expect(spies.lifecycle.confirm).toHaveBeenCalledWith(RUN, { revision: 3, ai_review_ack: true });
  });
});

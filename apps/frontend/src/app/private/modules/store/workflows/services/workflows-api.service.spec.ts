import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WorkflowsApiService } from './workflows-api.service';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';

/** The shapes here are the backend's real responses, seen in the live QA of P0. */
describe('WorkflowsApiService — contrato con el backend', () => {
  let api: WorkflowsApiService;
  let http: HttpTestingController;
  let afterCharge: jasmine.Spy;

  beforeEach(() => {
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge } },
      ],
    });
    api = TestBed.inject(WorkflowsApiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('publicar expone el número de versión, no el objeto de la versión', () => {
    let version: unknown;
    api.publishDefinition(3).subscribe((r) => (version = r.version));
    http
      .expectOne((r) => r.url.endsWith('/definitions/3/publish'))
      .flush({ data: { unchanged: false, version: { id: 9, version: 2 }, warnings: [] } });
    expect(version).toBe(2);
  });

  it('iniciar expone el id de la solicitud y manda la clave idempotente', () => {
    let result: unknown;
    api
      .startInstance({ definition_id: 3 }, 'k-1')
      .subscribe((r) => (result = r));
    const req = http.expectOne((r) => r.url.endsWith('/instances'));
    expect(req.request.headers.get('Idempotency-Key')).toBe('k-1');
    req.flush({
      data: { instance: { id: 6, reference: 'FLU-000006' }, replayed: false },
    });
    expect(result).toEqual({ id: 6, reference: 'FLU-000006', replayed: false });
  });

  it('el interruptor hace PATCH /enabled y devuelve la fila', () => {
    let row: unknown;
    api.setDefinitionEnabled(3, false).subscribe((r) => (row = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/enabled'));
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ enabled: false });
    req.flush({ data: { id: 3, is_enabled: false } });
    expect(row).toEqual({ id: 3, is_enabled: false } as never);
  });

  it('la vista previa de migración manda la versión y el mapa de etapas', () => {
    let total: unknown;
    const body = { from_version_id: 4, stage_map: { revision: 'revision_jefe' } };
    api.previewMigration(3, body).subscribe((r) => (total = r.total));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/migrations/preview'));
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual(body);
    req.flush({ data: { total: 2, ready: true, stages: [], target_stages: [] } });
    expect(total).toBe(2);
  });

  it('migrar hace POST /migrations y expone migradas y fallidas', () => {
    let result: unknown;
    const body = { from_version_id: 4, stage_map: { a: 'b' } };
    api.migrateInstances(3, body).subscribe((r) => (result = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/migrations'));
    expect(req.request.body).toEqual(body);
    req.flush({ data: { migrated: 1, failed: [] } });
    expect(result).toEqual({ migrated: 1, failed: [] });
  });

  it('reintentar una acción fallida hace POST al reintento de esa acción', () => {
    let retried: unknown;
    api.retryFailedAction(8, 21).subscribe((r) => (retried = r.retried));
    const req = http.expectOne((r) => r.url.endsWith('/instances/8/failed-actions/21/retry'));
    expect(req.request.method).toBe('POST');
    req.flush({ data: { retried: true } });
    expect(retried).toBeTrue();
  });

  it('lista las llamadas de la IA pendientes de permiso y desenvuelve la respuesta', () => {
    let rows: unknown;
    api.listPendingAiToolCalls(8).subscribe((r) => (rows = r));
    const req = http.expectOne((r) => r.url.endsWith('/instances/8/ai-tool-calls/pending'));
    expect(req.request.method).toBe('GET');
    req.flush({ data: [{ call_key: 'ai_tool:8:3:abc' }] });
    expect(rows).toEqual([{ call_key: 'ai_tool:8:3:abc' }]);
  });

  it('aprobar una llamada de la IA codifica la clave en la URL y manda cuerpo vacío', () => {
    let status: unknown;
    api.confirmAiToolCall(8, 'ai_tool:8:3:abc').subscribe((r) => (status = r.status));
    const req = http.expectOne((r) => r.url.endsWith('/instances/8/ai-tool-calls/ai_tool%3A8%3A3%3Aabc/confirm'));
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({});
    req.flush({ data: { status: 'done', record_id: 77 } });
    expect(status).toBe('done');
  });

  it('aprobar un cobro de la IA saca el ticket, aunque se salga antes de la respuesta', async () => {
    const printed = new Promise<void>((resolve) => afterCharge.and.callFake(async () => resolve()));
    api.confirmAiToolCall(8, 'k').subscribe().unsubscribe();
    http
      .expectOne((r) => r.url.endsWith('/instances/8/ai-tool-calls/k/confirm'))
      .flush({ data: { status: 'done', ticket_cobro: { order_id: 7 } } });
    await printed;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: undefined });
  });

  it('rechazar una llamada de la IA codifica la clave y manda el motivo solo si hay', () => {
    api.rejectAiToolCall(8, 'ai_tool:8:3:abc', '  No corresponde  ').subscribe();
    const withReason = http.expectOne((r) => r.url.endsWith('/instances/8/ai-tool-calls/ai_tool%3A8%3A3%3Aabc/reject'));
    expect(withReason.request.method).toBe('POST');
    expect(withReason.request.body).toEqual({ reason: 'No corresponde' });
    withReason.flush({ data: { status: 'rejected' } });

    api.rejectAiToolCall(8, 'ai_tool:8:3:abc', '   ').subscribe();
    const empty = http.expectOne((r) => r.url.endsWith('/ai-tool-calls/ai_tool%3A8%3A3%3Aabc/reject'));
    expect(empty.request.body).toEqual({});
    empty.flush({ data: { status: 'rejected' } });
  });

  it('probar un paso de IA hace POST a ai-step-test y desenvuelve la respuesta', () => {
    let result: unknown;
    const body = { stage_key: 'clasificar', data: { asunto: 'Hola' } };
    api.testAiStep(3, body).subscribe((r) => (result = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/ai-step-test'));
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual(body);
    req.flush({ data: { status: 'skipped_quota', message: 'Sin cupo' } });
    expect(result).toEqual({ status: 'skipped_quota', message: 'Sin cupo' });
  });

  it('QUI-1215: probar «Responder con IA» usa el mismo ai-step-test con el mensaje de ejemplo', () => {
    let result: unknown;
    const body = { stage_key: 'responder', message: 'Hola', run_model: false };
    api.testAgentStep(3, body).subscribe((r) => (result = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/ai-step-test'));
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual(body);
    const data = { status: 'preview', kind: 'agent', instructions: 'x', tools: [], tools_without_permission: [] };
    req.flush({ data });
    expect(result).toEqual(data);
  });

  it('permisos: GET /access devuelve el documento con sus opciones', () => {
    let view: unknown;
    api.getAccess(3).subscribe((r) => (view = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/access'));
    expect(req.request.method).toBe('GET');
    const data = {
      access: { view: { roles: ['manager'], user_ids: [] } },
      start_roles: [],
      stages: [{ key: 'revision', name: 'Revisión' }],
      options: { roles: ['manager'], users: [{ id: 2, name: 'Ana Pérez' }] },
    };
    req.flush({ data });
    expect(view).toEqual(data);
  });

  it('permisos: PUT /access manda el documento y null reabre el flujo', () => {
    let first: unknown;
    const doc = { design: { roles: [], user_ids: [2] } };
    api.updateAccess(3, doc).subscribe((r) => (first = r));
    const req = http.expectOne((r) => r.url.endsWith('/definitions/3/access'));
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual({ access: doc });
    req.flush({ data: { access: doc, start_roles: [], stages: [], options: { roles: [], users: [] } } });
    expect((first as { access: unknown }).access).toEqual(doc);

    api.updateAccess(3, null).subscribe();
    const reopen = http.expectOne((r) => r.url.endsWith('/definitions/3/access'));
    expect(reopen.request.body).toEqual({ access: null });
    reopen.flush({ data: { access: null, start_roles: [], stages: [], options: { roles: [], users: [] } } });
  });
});


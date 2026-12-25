import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';

import { ImportProgressSse, type ImportProgressSignal } from '../services/import-progress.sse';
import { IMPORT_POLL_MS, ImportRunStore } from './import-run.store';
import { importRunViewFixture, importSourceFixture } from './import-run.testing';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { environment } from '../../../../../../../environments/environment';

const BASE = `${environment.apiUrl}/store/imports`;
const ok = <T>(data: T) => ({ success: true, data });

/** Lets pending promises run; `setTimeout` is mocked by `jasmine.clock`. */
const microtasks = async (rounds = 10): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

describe('ImportRunStore · «SSE caído» (u5-01, §14.6)', () => {
  let stream: Subject<ImportProgressSignal>;
  let http: HttpTestingController;
  let store: ImportRunStore;
  const view = importRunViewFixture({ status: 'analyzing' });
  const getUrl = `${BASE}/${view.public_id}`;

  beforeEach(async () => {
    stream = new Subject<ImportProgressSignal>();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ImportRunStore,
        { provide: ImportProgressSse, useValue: { watch: () => stream.asObservable() } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
    jasmine.clock().install();
    const loading = store.load(view.public_id);
    http.expectOne(getUrl).flush(ok(view));
    await loading;
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify({ ignoreCancelled: true });
  });

  /** Fires the next backup poll and answers it (or fails it). */
  const poll = async (delay: number, answers: boolean): Promise<void> => {
    jasmine.clock().tick(delay);
    await microtasks();
    const request = http.expectOne(getUrl);
    if (answers) request.flush(ok(view));
    else request.flush({ message: 'x' }, { status: 503, statusText: 'Unavailable' });
    await microtasks();
  };

  it('3 caídas del SSE con el polling de respaldo respondiendo: sin aviso', async () => {
    stream.next({ kind: 'error', failures: 1 });
    stream.next({ kind: 'error', failures: 2 });
    stream.next({ kind: 'error', failures: 3 });
    await poll(IMPORT_POLL_MS[0], true);
    expect(store.connectionLost()).toBeFalse();
  });

  it('3 caídas del SSE y el polling sin respuesta: franja; vuelve a responder: se va', async () => {
    stream.next({ kind: 'error', failures: 1 });
    stream.next({ kind: 'error', failures: 2 });
    stream.next({ kind: 'error', failures: 3 });
    expect(store.connectionLost()).toBeFalse();
    await poll(IMPORT_POLL_MS[0], false);
    expect(store.connectionLost()).toBeTrue();
    await poll(IMPORT_POLL_MS[1], true);
    expect(store.connectionLost()).toBeFalse();
  });

  it('con menos de 3 caídas, un polling sin respuesta no avisa', async () => {
    stream.next({ kind: 'error', failures: 1 });
    await poll(IMPORT_POLL_MS[0], false);
    expect(store.connectionLost()).toBeFalse();
  });
});

describe('ImportRunStore · respuestas viejas y quitar archivos (u5-03a, de u5-02a y u6-27)', () => {
  let http: HttpTestingController;
  let store: ImportRunStore;
  let toast: jasmine.SpyObj<ToastService>;
  const two = importRunViewFixture({
    status: 'ready',
    revision: 4,
    sources: [importSourceFixture(), importSourceFixture({ source_id: 2, file_name: 'b.csv' })],
  });
  const getUrl = `${BASE}/${two.public_id}`;

  const load = async (view = two): Promise<void> => {
    const loading = store.load(view.public_id);
    http.expectOne(getUrl).flush(ok(view));
    await loading;
  };
  const refuse = (error_code: string, message: string) =>
    [{ error_code, message }, { status: 409, statusText: 'Conflict' }] as const;

  beforeEach(() => {
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'info', 'success', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ImportRunStore,
        { provide: ImportProgressSse, useValue: { watch: () => new Subject() } },
        { provide: ToastService, useValue: toast },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
  });

  afterEach(() => {
    store.reset();
    http.verify({ ignoreCancelled: true });
  });

  it('se descarta con una lectura pendiente: la respuesta vieja no la revive', async () => {
    await load();
    const reading = store.refresh();
    const pending = http.expectOne(getUrl);
    const discarding = store.discard();
    http.expectOne(`${getUrl}/cancel`).flush(ok({ ...two, status: 'cancelled', revision: 4 }));
    await discarding;
    pending.flush(ok(two));
    await reading;
    expect(store.view()?.status).toBe('cancelled');
  });

  it('se sale a otra importación mientras la primera carga: su respuesta se ignora', async () => {
    const first = store.load('imp_uno');
    const slow = http.expectOne(`${BASE}/imp_uno`);
    await load();
    slow.flush(ok({ ...two, public_id: 'imp_uno' }));
    await first;
    expect(store.view()?.public_id).toBe(two.public_id);
  });

  it('una lectura anterior a la última edición no devuelve la revisión', async () => {
    await load();
    const reading = store.refresh();
    const pending = http.expectOne(getUrl);
    store.adoptRevision(two.public_id, 5);
    pending.flush(ok(two));
    await reading;
    expect(store.view()?.revision).toBe(5);
  });

  it('quitar envía la revisión que se ve; si es vieja, vuelve a leer', async () => {
    await load();
    const removing = store.removeSource(2);
    http.expectOne(`${getUrl}/sources/2?revision=4`).flush(...refuse('IMPORT_RUN_REVISION_CONFLICT', 'x'));
    await microtasks();
    http.expectOne(getUrl).flush(ok({ ...two, revision: 6 }));
    await removing;
    expect(store.view()?.revision).toBe(6);
    expect(store.view()?.sources.length).toBe(2);
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('un 409 dice lo que dijo el servidor, no el texto genérico', async () => {
    await load();
    const removing = store.removeSource(2);
    const message = 'Estamos guardando un cambio de esta importación. Intenta en unos segundos.';
    http.expectOne(`${getUrl}/sources/2?revision=4`).flush(...refuse('IMPORT_RUN_STATE_CONFLICT', message));
    await removing;
    expect(toast.error).toHaveBeenCalledOnceWith(message);
  });

  it('el único archivo ya analizado: no llama a la ruta, ofrece descartar', async () => {
    await load({ ...two, sources: [importSourceFixture()] });
    await store.removeSource(1);
    http.expectNone((req) => req.method !== 'GET');
    expect(store.discardOpen()).toBeTrue();
  });
});

describe('ImportRunStore · la IA y los archivos (u5-02)', () => {
  let http: HttpTestingController;
  let store: ImportRunStore;
  let toast: jasmine.SpyObj<ToastService>;
  const waiting = importRunViewFixture({
    status: 'needs_input',
    needs_input_reason: 'ai_consent',
    revision: 3,
    available_actions: ['read_all', 'skip_ai'],
    sources: [importSourceFixture({ pages_unread: [1, 2] })],
  });
  const url = `${BASE}/${waiting.public_id}`;
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve));
  };

  beforeEach(async () => {
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'info', 'success', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ImportRunStore,
        { provide: ImportProgressSse, useValue: { watch: () => new Subject() } },
        { provide: ToastService, useValue: toast },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
    const loading = store.load(waiting.public_id);
    http.expectOne(url).flush(ok(waiting));
    await loading;
  });

  afterEach(() => {
    store.reset();
    http.verify({ ignoreCancelled: true });
  });

  it('la respuesta viaja con la revisión y la importación sigue analizando', async () => {
    const answering = store.readWithAi({ mode: 'all' });
    const request = http.expectOne(`${url}/ai-read`);
    expect(request.request.body).toEqual({ mode: 'all', revision: 3 });
    request.flush(ok({ revision: 4, status: 'analyzing', needs_input_reason: null }));
    await answering;
    expect(store.view()?.status).toBe('analyzing');
    expect(store.view()?.revision).toBe(4);
    http.expectOne(url).flush(ok({ ...waiting, status: 'analyzing', needs_input_reason: null, revision: 4 }));
  });

  it('al elegir páginas, las que quedan fuera ya no cuentan como pendientes', async () => {
    const answering = store.readWithAi({ mode: 'range', ranges: [{ source_id: 1, from: 2, to: 2 }] });
    http.expectOne(`${url}/ai-read`).flush(ok({ revision: 4, status: 'analyzing', needs_input_reason: null }));
    await answering;
    expect(store.view()?.sources[0].pages_unread).toEqual([2]);
    http.expectOne(url).flush(ok({ ...waiting, status: 'analyzing', needs_input_reason: null, revision: 4 }));
  });

  const refusals: [string, string][] = [
    ['IMPORT_RUN_REVISION_CONFLICT', 'La importación cambió mientras decidías. Ya ves lo último: elige otra vez'],
    ['IMPORT_AI_RANGE_INVALID', 'Las páginas por leer cambiaron. Ya ves lo último: elige otra vez'],
    ['IMPORT_AI_QUOTA_STILL_PAUSED', 'Tu saldo de IA todavía no alcanza para leer'],
    ['IMPORT_RUN_STATE_CONFLICT', 'Tu plan no incluye saldo de IA: sigue sin IA o escríbelo a mano.'],
    ['SYS_X', 'No pudimos guardar tu respuesta; intenta de nuevo'],
  ];
  for (const [error_code, text] of refusals) {
    it(`si el servidor responde ${error_code}, vuelve a leer la importación y lo dice`, async () => {
      const answering = store.readWithAi({ mode: 'all' });
      http
        .expectOne(`${url}/ai-read`)
        .flush(
          { error_code, message: 'Tu plan no incluye saldo de IA: sigue sin IA o escríbelo a mano.' },
          { status: 409, statusText: 'x' },
        );
      await Promise.resolve();
      await settle();
      http.expectOne(url).flush(ok({ ...waiting, revision: 5 }));
      expect(await answering).toBeNull();
      expect(store.view()?.revision).toBe(5);
      expect(store.busy()).toBeNull();
      expect(toast.error).toHaveBeenCalledOnceWith(text);
    });
  }

  it('agregar un archivo mientras espera el permiso lo suma y analiza solo', async () => {
    void store.addFiles([new File(['a,b'], 'nuevo.csv', { type: 'text/csv' })]);
    await settle();
    http.expectOne(`${url}/sources`).flush(ok({ source_id: 2 }));
    await settle();
    const added = importSourceFixture({ source_id: 2, file_name: 'nuevo.csv', status: 'pending_analysis' });
    http.expectOne(url).flush(ok({ ...waiting, revision: 4, sources: [...waiting.sources, added] }));
    await settle();
    const analyze = http.expectOne(`${url}/analyze`);
    expect(analyze.request.body).toEqual({ revision: 4 });
    analyze.flush(ok({ revision: 5, status: 'analyzing' }));
    await settle();
    http.expectOne(url).flush(ok({ ...waiting, status: 'analyzing', needs_input_reason: null, revision: 5 }));
  });

  it('un archivo agregado con aviso espera a la persona', async () => {
    void store.addFiles([new File(['a,b'], 'nuevo.csv', { type: 'text/csv' })]);
    await settle();
    http.expectOne(`${url}/sources`).flush(ok({ source_id: 2 }));
    await settle();
    const added = importSourceFixture({
      source_id: 2,
      status: 'pending_analysis',
      duplicate_of: { via: 'template', loaded_at: '2026-12-04T15:00:00Z' },
    });
    http.expectOne(url).flush(ok({ ...waiting, revision: 4, sources: [...waiting.sources, added] }));
    await settle();
    http.expectNone(`${url}/analyze`);
  });
});

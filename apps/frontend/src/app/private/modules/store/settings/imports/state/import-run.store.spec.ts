import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';

import { ImportProgressSse, type ImportProgressSignal } from '../services/import-progress.sse';
import { IMPORT_POLL_MS, ImportRunStore } from './import-run.store';
import { importRunViewFixture } from './import-run.testing';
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

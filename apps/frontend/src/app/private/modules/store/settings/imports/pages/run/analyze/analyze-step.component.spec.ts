import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Subject } from 'rxjs';

import { IMPORTS_ROUTES } from '../../../imports.routes';
import { ImportProgressSse, type ImportProgressSignal } from '../../../services/import-progress.sse';
import { IMPORT_POLL_MS } from '../../../state/import-run.store';
import { importRunViewFixture, importSourceFixture } from '../../../state/import-run.testing';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import {
  IMPORT_PROGRESS_EVENT,
  type ImportProgressEvent,
  type ImportRunView,
} from '../../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../review/review.testing';
import { environment } from '../../../../../../../../../environments/environment';
import { IMPORT_ANALYZE_RECHECK_MS } from './analyze-step.component';

const BASE = `${environment.apiUrl}/store/imports`;
const TOTAL_ROWS = 5_000;

const settle = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
/** Lets pending promises run while `jasmine.clock` holds the timers. */
const microtasks = async (rounds = 20): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

describe('Analizando (u5-02a, §14.4 · §18.4)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;
  let stream: Subject<ImportProgressSignal>;
  let clock = false;

  const analyzing = importRunViewFixture({
    status: 'analyzing',
    revision: 2,
    message_key: 'imports.progress.reading',
    sources: [importSourceFixture()],
  });
  const url = `${BASE}/${analyzing.public_id}`;

  beforeEach(async () => {
    sessionStorage.clear();
    stream = new Subject<ImportProgressSignal>();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/settings/imports', children: IMPORTS_ROUTES }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => stream.asObservable() } },
        ...importReviewProviders(),
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    if (clock) jasmine.clock().uninstall();
    clock = false;
    sessionStorage.clear();
    http.verify({ ignoreCancelled: true });
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const step = (): HTMLElement | null => root().querySelector('app-import-analyze-step');
  const bar = (): HTMLElement => step()!.querySelector('[role="progressbar"]')!;
  const percent = (): number => Number(bar().getAttribute('aria-valuenow'));
  const time = (): string => step()!.querySelector('[data-testid="time"]')!.textContent!.trim();
  const live = (): string => step()!.querySelector('[aria-live="polite"]')!.textContent!.trim();
  const states = (): (string | null)[] =>
    Array.from(step()!.querySelectorAll('ol > li')).map((item) => item.getAttribute('data-state'));
  const buttonByText = (text: string, scope: ParentNode = root()): HTMLButtonElement =>
    Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.trim().includes(text))!;

  const open = async (view: ImportRunView = analyzing): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}`);
    http.expectOne(`${BASE}/${view.public_id}`).flush({ success: true, data: view });
    await settle();
    harness.detectChanges();
  };
  const installClock = (): void => {
    jasmine.clock().install();
    clock = true;
  };
  const event = (patch: Partial<ImportProgressEvent>): ImportProgressEvent => ({
    type: IMPORT_PROGRESS_EVENT,
    public_id: analyzing.public_id,
    status: 'analyzing',
    needs_input_reason: null,
    stage: 'reading',
    percent: 0,
    counters: analyzing.counters,
    eta_range: null,
    message_key: `imports.progress.${patch.stage ?? 'reading'}`,
    ...patch,
  });
  const emit = (patch: Partial<ImportProgressEvent>): void => {
    stream.next({ kind: 'event', event: event(patch) });
    harness.detectChanges();
  };
  const answer = async (view: ImportRunView): Promise<void> => {
    http.expectOne(url).flush({ success: true, data: view });
    await (clock ? microtasks() : settle());
    harness.detectChanges();
  };

  it('un Excel de 5.000 filas muestra etapa, avance y tiempo, y pasa solo a Revisar', async () => {
    await open();
    expect(step()!.querySelector('h1')!.textContent!.trim()).toBe('Analizando tus archivos');
    expect(step()!.querySelectorAll('[role="progressbar"]').length).toBe(1);
    expect(time()).toBe('Calculando el tiempo…');
    expect(states()).toEqual(['current', 'pending', 'pending', 'pending', 'pending']);

    const seen = [percent()];
    emit({ stage: 'reading', percent: 100 });
    seen.push(percent());
    emit({ stage: 'classifying', percent: 0 });
    seen.push(percent());
    for (const rows of [0, 1_000, 2_500, TOTAL_ROWS]) {
      emit({ stage: 'validating', percent: (rows / TOTAL_ROWS) * 100, eta_range: [60, 120] });
      seen.push(percent());
    }
    expect(seen).toEqual([0, 20, 40, 80, 84, 90, 100]);
    expect(states()).toEqual(['done', 'done', 'done', 'done', 'current']);
    expect(time()).toBe('Faltan 1–2 min');
    expect(bar().getAttribute('aria-valuetext')).toBe('100 %, faltan 1 a 2 minutos');

    emit({ status: 'ready', stage: 'validating', percent: 100, message_key: 'imports.status.ready' });
    await answer({ ...analyzing, status: 'ready', message_key: 'imports.status.ready' });
    expect(step()).toBeNull();
    expect(root().querySelector('app-import-review-step')).not.toBeNull();
  });

  it('sin IA en B1: ni consumo, ni permiso, ni pausa, ni botones propios', async () => {
    await open({ ...analyzing, classifier_estimate: { tokens: 900, percent_of_available: 1 } });
    expect(step()!.textContent).not.toMatch(/\bIA\b/);
    expect(step()!.querySelectorAll('button').length).toBe(0);
  });

  it('anuncia una vez por etapa, nunca por porcentaje, y los iconos existen', async () => {
    await open();
    emit({ stage: 'validating', percent: 10 });
    const first = live();
    expect(first).toBe('Etapa 5 de 5: Revisar los datos de cada fila');
    emit({ stage: 'validating', percent: 70, eta_range: [20, 40] });
    expect(live()).toBe(first);
    expect(step()!.querySelector('[aria-current="step"]')!.textContent).toContain('en curso');
    for (const name of ['timer', 'check-circle', 'loader-2', 'circle']) {
      expect(Object.keys(ICON_REGISTRY)).toContain(name);
    }
  });

  it('pasado el doble del tiempo lo dice y deja salir', async () => {
    await open();
    emit({ stage: 'validating', message_key: 'imports.progress.validating.slow', eta_range: [20, 40] });
    expect(time()).toBe('Está tardando más de lo normal; puedes salir, te avisamos en la campana');
    expect(bar().getAttribute('aria-valuetext')).toBe('80 %, está tardando más de lo normal');
    // Un solo aviso de la campana: el del tiempo reemplaza al de abajo.
    expect(step()!.textContent!.match(/campana/g)!.length).toBe(1);
  });

  it('recargar no pierde el avance', async () => {
    await open();
    emit({ stage: 'validating', percent: 50 });
    expect(percent()).toBe(90);
    // Another visit: the screen and its store start over and only the server view comes back.
    await harness.navigateByUrl('/admin/settings/imports/history');
    await harness.navigateByUrl('/admin/settings/imports/new');
    harness.detectChanges();
    expect(step()).toBeNull();
    await open({ ...analyzing, message_key: 'imports.progress.validating', eta_range: [20, 40] });
    expect(percent()).toBe(90);
    expect(time()).toBe('Faltan 20–40 s');
    expect(states()[4]).toBe('current');
  });

  it('sin avance guardado, recargar muestra al menos la etapa del servidor', async () => {
    await open({ ...analyzing, message_key: 'imports.progress.relating' });
    expect(percent()).toBe(60);
  });

  it('se cae el stream: sigue por consulta, y al reconectar se pone al día', async () => {
    await open();
    emit({ stage: 'classifying', percent: 50 });
    expect(percent()).toBe(50);
    installClock();
    stream.next({ kind: 'open' });
    await answer({ ...analyzing, message_key: 'imports.progress.classifying' });
    expect(percent()).toBe(50);

    for (const failures of [1, 2, 3]) stream.next({ kind: 'error', failures });
    jasmine.clock().tick(IMPORT_POLL_MS[0]);
    await answer({ ...analyzing, message_key: 'imports.progress.relating' });
    expect(percent()).toBe(60);
    expect(root().textContent).not.toContain('Perdimos la conexión');

    // The polling does not answer either: notice, and the progress stays.
    jasmine.clock().tick(IMPORT_POLL_MS[0]);
    http.expectOne(url).flush({}, { status: 503, statusText: 'Unavailable' });
    await microtasks();
    harness.detectChanges();
    expect(root().textContent).toContain('Perdimos la conexión; seguimos intentando');
    expect(percent()).toBe(60);

    stream.next({ kind: 'open' });
    await answer({ ...analyzing, message_key: 'imports.progress.validating' });
    expect(root().textContent).not.toContain('Perdimos la conexión');
    emit({ stage: 'validating', percent: 25 });
    expect(percent()).toBe(85);
  });

  it('terminó pero falló la lectura del resultado: vuelve a intentar y pasa a Revisar', async () => {
    await open();
    installClock();
    stream.next({ kind: 'open' });
    await answer(analyzing);
    emit({ status: 'ready', message_key: 'imports.status.ready' });
    await microtasks();
    http.expectOne(url).flush({}, { status: 502, statusText: 'Bad Gateway' });
    await microtasks();
    harness.detectChanges();
    expect(step()).not.toBeNull();
    jasmine.clock().tick(IMPORT_ANALYZE_RECHECK_MS);
    await answer({ ...analyzing, status: 'ready', message_key: 'imports.status.ready' });
    expect(root().querySelector('app-import-review-step')).not.toBeNull();
    jasmine.clock().tick(IMPORT_ANALYZE_RECHECK_MS * 3);
    http.expectNone(url);
  });

  it('cancelar pide confirmación y vuelve a Subir con la misma pista', async () => {
    const info = spyOn(TestBed.inject(ToastService), 'info');
    await open({ ...analyzing, context_hint: 'products' });
    buttonByText('Descartar importación').click();
    harness.detectChanges();
    http.expectNone(`${url}/cancel`);
    buttonByText('Descartar', root().querySelector('app-confirmation-modal')!).click();
    http.expectOne(`${url}/cancel`).flush({
      success: true,
      data: { ...analyzing, context_hint: 'products', status: 'cancelled' },
    });
    await settle();
    harness.detectChanges();
    expect(router.url).toBe('/admin/settings/imports/new?context=products');
    expect(root().querySelector('app-import-upload-step')).not.toBeNull();
    expect(info).toHaveBeenCalledOnceWith('Descartaste esta importación');
  });

  it('si no se pudo cancelar, lo dice y el análisis sigue a la vista', async () => {
    const error = spyOn(TestBed.inject(ToastService), 'error');
    await open();
    buttonByText('Descartar importación').click();
    harness.detectChanges();
    buttonByText('Descartar', root().querySelector('app-confirmation-modal')!).click();
    http.expectOne(`${url}/cancel`).flush({}, { status: 500, statusText: 'Error' });
    await settle();
    await answer(analyzing);
    expect(error).toHaveBeenCalledOnceWith('No pudimos descartar la importación; intenta de nuevo');
    expect(step()).not.toBeNull();
  });

  it('un error del análisis dice qué pasó y qué hacer, y «Subir de nuevo» abre Subir', async () => {
    await open();
    emit({ status: 'failed', message_key: 'imports.status.failed' });
    await answer({ ...analyzing, status: 'failed', failure_code: 'file_unreadable' });
    expect(step()).toBeNull();
    const closure = root().querySelector('app-empty-state')!;
    expect(closure.textContent).toContain('No podemos leer tus archivos');
    expect(closure.textContent).toContain('Expórtalos a Excel o CSV');
    buttonByText('Subir de nuevo', closure).click();
    await settle();
    expect(router.url).toBe('/admin/settings/imports/new');
  });

  it('importación de otra persona: ve el avance, sin descartar ni aviso de campana', async () => {
    await open({
      ...analyzing,
      actor: { name: 'Ana', is_me: false },
      message_key: 'imports.progress.validating.slow',
    });
    expect(percent()).toBe(80);
    expect(time()).toBe('Está tardando más de lo normal');
    expect(step()!.textContent).not.toContain('campana');
    expect(root().textContent).not.toContain('Descartar importación');
  });
});

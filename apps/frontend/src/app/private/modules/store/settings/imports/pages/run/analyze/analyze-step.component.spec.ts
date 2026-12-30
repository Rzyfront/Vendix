import { Component, model, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Subject } from 'rxjs';

import { IMPORTS_ROUTES } from '../../../imports.routes';
import { ImportProgressSse, type ImportProgressSignal } from '../../../services/import-progress.sse';
import { IMPORT_POLL_MS } from '../../../state/import-run.store';
import {
  importConsentFixture,
  importRunViewFixture,
  importSourceFixture,
  openImportAiScope,
  pagesTo,
} from '../../../state/import-run.testing';
import {
  type AiUsageReport,
  SubscriptionAccessService,
} from '../../../../../../../../core/services/subscription-access.service';
import { AiTopupModalComponent } from '../../../../../subscription/components/ai-topup/ai-topup-modal.component';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import {
  IMPORT_PROGRESS_EVENT,
  type ImportProgressEvent,
  type ImportRunView,
} from '../../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../review/review.testing';
import { environment } from '../../../../../../../../../environments/environment';
import { RunShellComponent } from '../run-shell/run-shell.component';
import { AnalyzeStepComponent, IMPORT_AI_WAKE_MS, IMPORT_ANALYZE_RECHECK_MS } from './analyze-step.component';

const BASE = `${environment.apiUrl}/store/imports`;
const TOTAL_ROWS = 5_000;

/** Monthly cap of 1.000.000: 10.000 tokens are 1 %. */
const USAGE: AiUsageReport = {
  periodStart: '2026-12-01T00:00:00.000Z',
  consumption: null,
  ai_pool: {
    tier: 'esencial',
    tier_label: 'IA Esencial',
    tier_icon: 'sparkles',
    windows: [
      {
        key: 'month',
        tokens_used: 0,
        tokens_cap: 1_000_000,
        approx_messages_used: 0,
        approx_messages_cap: 10,
        percent: 0,
        level: 'ok',
        resets_at: null,
      },
    ],
    level: 'ok',
    paused_by: null,
    paused_until: null,
    warning: null,
  },
};

@Component({
  selector: 'app-ai-topup-modal',
  standalone: true,
  template: `@if (isOpen()) {
    <button type="button" data-testid="close-topup" (click)="isOpen.set(false)"></button>
  }`,
})
class TopupModalStub {
  readonly isOpen = model<boolean>(false);
  readonly purchased = output<void>();
}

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
        { provide: SubscriptionAccessService, useValue: { getAiUsageReport: () => Promise.resolve(USAGE) } },
        ...importReviewProviders(),
      ],
    });
    TestBed.overrideComponent(AnalyzeStepComponent, {
      remove: { imports: [AiTopupModalComponent] },
      add: { imports: [TopupModalStub] },
    });
    // The shell keeps the compiled scope of an earlier spec: compile it again so it sees the stub.
    TestBed.overrideComponent(RunShellComponent, { set: {} });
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

  const open = async (view: ImportRunView = analyzing, query = ''): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}${query}`);
    http.expectOne(`${BASE}/${view.public_id}`).flush({ success: true, data: view });
    await settle();
    harness.detectChanges();
  };
  /** Correcciones que se irían con las páginas sin terminar. */
  const answerEditsLost = async (edits_lost: number): Promise<void> => {
    http.expectOne(`${url}/edits-lost`).flush({ success: true, data: { edits_lost } });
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

  /**
   * Como encargado de una tienda, quiero decidir si la IA lee mis fotos y
   * escaneados, saber cuánto saldo usa y qué hacer si se acaba.
   */
  describe('Con IA (u5-02, fila u5-02 de §14.13)', () => {
    let closeScope: () => void;
    beforeEach(() => (closeScope = openImportAiScope()));
    afterEach(() => closeScope());

    const scan = importSourceFixture({
      file_name: 'factura-0012.pdf',
      format: 'pdf',
      pages_total: 40,
      pages_done: 0,
      pages_unread: pagesTo(40),
    });
    const consent = (patch: Partial<ImportRunView> = {}): ImportRunView => ({
      ...analyzing,
      status: 'needs_input',
      needs_input_reason: 'ai_consent',
      message_key: 'imports.status.needs_input.ai_consent',
      available_actions: ['read_all', 'skip_ai', 'manual_entry'],
      sources: [scan],
      ai_consent: importConsentFixture({ 1: pagesTo(40) }),
      ...patch,
    });
    /** Half read; the balance is back on another day, so the date shows. */
    const paused = (patch: Partial<ImportRunView> = {}): ImportRunView => ({
      ...consent(),
      needs_input_reason: 'ai_quota',
      message_key: 'imports.status.needs_input.ai_quota',
      available_actions: ['buy_topup', 'resume_at_reset', 'continue_partial', 'manual_entry'],
      sources: [{ ...scan, pages_done: 18, pages_unread: pagesTo(40).slice(18) }],
      ai_consent: importConsentFixture(
        { 1: pagesTo(40) },
        { mode: 'all', accepted_at: '2026-12-20T10:00:00Z', available_state: 'exhausted', available: 0, resets_at: '2099-12-04T20:40:00Z' },
      ),
      ...patch,
    });
    const labels = (): string[] =>
      Array.from(step()!.querySelectorAll('app-button button')).map((button) => button.textContent!.trim());
    const solids = (): string[] =>
      Array.from(step()!.querySelectorAll<HTMLButtonElement>('app-button button'))
        .filter((button) => /bg-primary|vx-ai-button|btn-shadow/.test(button.className) && !/btn-outline/.test(button.className))
        .map((button) => button.textContent!.trim());
    const banner = (): HTMLElement => step()!.querySelector('app-import-ai-pause-banner')!;

    it('«Leer con IA» dice por qué página va, y el chip sube con el avance', async () => {
      await open({ ...analyzing, classifier_estimate: { tokens: 900, percent_of_available: 1.2 }, sources: [scan] });
      await settle();
      harness.detectChanges();
      expect(step()!.querySelector('app-import-ai-usage-chip')!.textContent).toContain('IA · 0 %');
      expect(step()!.textContent).toContain('Reconocer tus columnas usa ≈ 1 % más');
      expect(states().length).toBe(5);

      emit({
        stage: 'reading',
        message_key: 'imports.progress.reading_ai',
        percent: 27,
        source_id: 1,
        pages_done: 11,
        pages_total: 40,
        counters: { ...analyzing.counters, ai_tokens: 40_000 },
      });
      expect(states()).toEqual(['done', 'current', 'pending', 'pending', 'pending', 'pending']);
      const current = step()!.querySelector('[aria-current="step"]')!;
      expect(current.textContent).toContain('Leer con IA');
      expect(current.querySelector('[data-testid="page"]')!.textContent).toContain('página 12 de 40');
      expect(percent()).toBe(21);
      expect(live()).toBe('Etapa 2 de 6: Leer con IA');
      expect(step()!.querySelector('app-import-ai-usage-chip')!.textContent).toContain('IA · 4 %');
      expect(step()!.querySelectorAll('[role="progressbar"]').length).toBe(1);
    });

    it('menos de 1 % se dice así, y sin ningún dato no hay línea de IA', async () => {
      await open({ ...analyzing, classifier_estimate: { tokens: 9, percent_of_available: 0.3 } });
      expect(step()!.textContent).toContain('Reconocer tus columnas usa menos del 1 % más');
      emit({ stage: 'reading' });
      await harness.navigateByUrl('/admin/settings/imports/new');
      await open({ ...analyzing, public_id: 'imp_sin_datos' });
      expect(step()!.querySelector('[data-testid="ai-line"]')).toBeNull();
    });

    it('un PDF con texto, o una factura con la 2.ª página mixta y sin saldo en el plan, pasa a Revisar sin permiso ni pausa', async () => {
      await open({ ...analyzing, ai_plan_enabled: false });
      expect(step()!.querySelector('app-import-ai-consent-card, app-import-ai-pause-banner')).toBeNull();
      emit({ status: 'ready', stage: 'validating', message_key: 'imports.status.ready' });
      await answer({ ...analyzing, ai_plan_enabled: false, status: 'ready', message_key: 'imports.status.ready' });
      expect(root().querySelector('app-import-review-step')).not.toBeNull();
      expect(root().querySelector('app-import-ai-consent-card, app-import-ai-pause-banner')).toBeNull();
    });

    it('el permiso reemplaza la barra, deja arriba lo hecho y solo lee con el clic', async () => {
      await open(consent());
      expect(step()!.querySelector('[role="progressbar"]')).toBeNull();
      expect(states()).toEqual(['done']);
      expect(solids()).toEqual(['Leer con IA']);
      http.expectNone(`${url}/ai-read`);

      buttonByText('Leer con IA', step()!).click();
      const read = http.expectOne(`${url}/ai-read`);
      expect(read.request.body).toEqual({ mode: 'all', revision: 2 });
      read.flush({ success: true, data: { revision: 3, status: 'analyzing', needs_input_reason: null } });
      await settle();
      await answer({ ...analyzing, revision: 3, message_key: 'imports.progress.reading_ai', sources: [scan] });
      expect(step()!.querySelector('[aria-current="step"]')!.textContent).toContain('página 1 de 40');
    });

    it('«Continuar con lo leído» con 2 filas corregidas a medio leer: avisa antes, y cancelar no salta nada (u5-41)', async () => {
      await open(paused());
      const lost = (): HTMLElement | null => root().querySelector('app-import-edits-lost-confirm');
      buttonByText('Continuar con lo leído', banner()).click();
      await answerEditsLost(2);
      expect(lost()!.textContent).toContain('Perderás 2 ediciones');
      buttonByText('Cancelar', lost()!).click();
      harness.detectChanges();
      expect(lost()).toBeNull();
      http.expectNone(`${url}/ai-read`);

      buttonByText('Continuar con lo leído', banner()).click();
      await answerEditsLost(2);
      buttonByText('Seguir sin IA', lost()!).click();
      expect(http.expectOne(`${url}/ai-read`).request.body).toEqual({ mode: 'skip', revision: 2 });
    });

    it('«Seguir sin IA» envía skip y pasa a Revisar', async () => {
      await open(consent());
      buttonByText('Seguir sin IA', step()!).click();
      await answerEditsLost(0);
      const skip = http.expectOne(`${url}/ai-read`);
      expect(skip.request.body).toEqual({ mode: 'skip', revision: 2 });
      skip.flush({ success: true, data: { revision: 3, status: 'ready', needs_input_reason: null } });
      await settle();
      harness.detectChanges();
      for (const request of http.match(() => true)) if (!request.cancelled) request.flush({ success: true, data: consent({ status: 'ready', needs_input_reason: null, revision: 3 }) });
      expect(root().querySelector('app-import-review-step')).not.toBeNull();
    });

    it('la pausa va debajo de las etapas, fuera de la lista, con las etiquetas de 14.9', async () => {
      await open(paused());
      expect(banner().closest('ol, ul')).toBeNull();
      expect(step()!.querySelector('[aria-current="step"]')!.textContent).toContain('Leer con IA');
      expect(states()).toEqual(['done', 'current', 'pending', 'pending', 'pending', 'pending']);
      expect(banner().querySelector('[data-testid="pause-text"]')!.textContent).toBe(
        'La IA se pausó porque se acabó tu saldo de IA por ahora. Leímos 18 de 40 páginas. ' +
          'Vuelve a estar disponible el 4 dic. 2099 a las 15:40.',
      );
      expect(labels().slice(0, 4)).toEqual([
        'Comprar recarga',
        'Reanudar el 4 dic. 2099 a las 15:40',
        'Continuar con lo leído',
        'Escribir a mano',
      ]);
      expect(solids()).toEqual(['Comprar recarga']);
    });

    it('si el saldo vuelve después de que vence el borrador, lo dice y no ofrece esperar', async () => {
      await open(paused({ available_actions: ['buy_topup', 'continue_partial', 'manual_entry'] }));
      expect(banner().textContent).toContain('El borrador vence antes de que vuelva tu saldo de IA.');
      expect(banner().textContent).not.toContain('Reanudar');
    });

    it('si el documento ya no está, solo deja seguir con lo leído o escribir a mano', async () => {
      const view = paused({ available_actions: ['continue_partial', 'manual_entry'] });
      await open({ ...view, ai_consent: { ...view.ai_consent!, resume_error: 'source_deleted' } });
      expect(banner().querySelector('[data-testid="pause-text"]')!.textContent).toBe(
        'Ya no podemos leer el resto de este documento.',
      );
      // The same sentence is not said twice.
      expect(banner().querySelector('[data-testid="resume-error"]')).toBeNull();
      expect(solids()).toEqual(['Continuar con lo leído']);
    });

    it('un intento de reanudar que no pudo leer dice por qué', async () => {
      const view = paused();
      await open({ ...view, ai_consent: { ...view.ai_consent!, resume_error: 'no_consent' } });
      expect(banner().querySelector('[data-testid="resume-error"]')!.textContent).toContain(
        'No encontramos tu permiso para leer con IA. Intenta de nuevo.',
      );
    });

    it('cerrar la recarga vuelve a leer la importación; «Reanudar ahora» solo reanuda con el clic', async () => {
      await open(paused());
      buttonByText('Comprar recarga', banner()).click();
      harness.detectChanges();
      http.expectNone(url);
      step()!.querySelector<HTMLButtonElement>('[data-testid="close-topup"]')!.click();
      const back = importConsentFixture({ 1: pagesTo(40) }, { mode: 'all', accepted_at: '2026-12-20T10:00:00Z' });
      await answer(paused({ available_actions: ['resume_now', 'continue_partial', 'manual_entry'], ai_consent: back }));
      http.expectNone(`${url}/ai-resume`);
      expect(solids()).toEqual(['Reanudar ahora']);

      buttonByText('Reanudar ahora', banner()).click();
      const resume = http.expectOne(`${url}/ai-resume`);
      expect(resume.request.body).toEqual({ revision: 2 });
      resume.flush({ success: true, data: { revision: 2, status: 'analyzing', needs_input_reason: null } });
      await settle();
      await answer({ ...paused(), status: 'analyzing', needs_input_reason: null, message_key: 'imports.progress.reading_ai' });
      expect(step()!.querySelector('[aria-current="step"]')!.textContent).toContain('página 19 de 40');
      // The button left with the banner: the focus stays on this screen.
      await settle();
      expect(step()!.contains(document.activeElement)).toBeTrue();
    });

    it('al reanudar ni la barra ni la página retroceden: el trabajo nuevo cuenta desde cero, la pantalla no', async () => {
      const reading = { stage: 'reading', message_key: 'imports.progress.reading_ai', source_id: 1 } as const;
      await open({ ...analyzing, message_key: 'imports.progress.reading_ai', sources: [scan] });
      const page = (): string => step()!.querySelector('[data-testid="page"]')!.textContent!.trim();
      emit({ ...reading, percent: 45, pages_done: 18, pages_total: 40 });
      expect(page()).toContain('página 19 de 40');
      expect(percent()).toBe(24);

      emit({ status: 'needs_input', needs_input_reason: 'ai_quota', message_key: 'x' });
      await answer(paused({ available_actions: ['resume_now', 'continue_partial', 'manual_entry'] }));
      buttonByText('Reanudar ahora', banner()).click();
      http
        .expectOne(`${url}/ai-resume`)
        .flush({ success: true, data: { revision: 2, status: 'analyzing', needs_input_reason: null } });
      await settle();
      await answer({ ...paused(), status: 'analyzing', needs_input_reason: null, message_key: 'imports.progress.reading_ai' });
      expect(percent()).toBe(24);

      emit({ ...reading, percent: 0, pages_done: 0, pages_total: 22 });
      expect(page()).toContain('página 19 de 40');
      expect(percent()).toBe(24);
      emit({ ...reading, percent: 50, pages_done: 11, pages_total: 22 });
      expect(page()).toContain('página 30 de 40');
      expect(percent()).toBe(28);
    });

    it('al llegar la hora vuelve a leer la importación, sin reanudar por su cuenta', async () => {
      const resets_at = new Date(Date.now() + 60_000).toISOString();
      const view = paused();
      const soon = { ...view, ai_consent: { ...view.ai_consent!, resets_at } };
      await open(view);
      buttonByText('Comprar recarga', banner()).click();
      harness.detectChanges();
      installClock();
      jasmine.clock().mockDate(new Date());
      step()!.querySelector<HTMLButtonElement>('[data-testid="close-topup"]')!.click();
      await answer(soon);
      jasmine.clock().tick(50_000);
      http.expectNone(url);
      jasmine.clock().tick(11_000);
      await answer(soon);
      jasmine.clock().tick(IMPORT_AI_WAKE_MS);
      await answer({ ...soon, available_actions: ['resume_now', 'continue_partial', 'manual_entry'] });
      expect(solids()).toEqual(['Reanudar ahora']);
      jasmine.clock().tick(IMPORT_AI_WAKE_MS * 2);
      http.expectNone(url);
      http.expectNone(`${url}/ai-resume`);
    });

    it('«Reanudar a las…» queda programado y lo dice', async () => {
      await open(paused());
      expect(step()!.querySelector('[data-testid="add-cancels"]')).toBeNull();
      buttonByText('Reanudar el 4 dic.', banner()).click();
      const resume = http.expectOne(`${url}/ai-resume`);
      expect(resume.request.body).toEqual({ revision: 2, at_reset: true });
      resume.flush({
        success: true,
        data: { revision: 2, status: 'needs_input', needs_input_reason: 'ai_quota', resume_at: '2099-12-04T20:40:00Z' },
      });
      await settle();
      await answer(paused());
      expect(banner().querySelector('[data-testid="scheduled"]')!.textContent).toContain(
        'Listo: seguiremos leyendo el 4 dic. 2099 a las 15:40.',
      );
      expect(buttonByText('Reanudar el', banner())).toBeUndefined();
      expect(step()!.querySelector('[data-testid="add-cancels"]')!.textContent).toContain(
        'Si agregas un archivo, se cancela la lectura programada',
      );
    });

    it('«Agregar archivo» suma el archivo desde el permiso y se analiza solo; mientras analiza no se ofrece', async () => {
      await open({ ...analyzing, sources: [scan] });
      expect(buttonByText('Agregar archivo')).toBeUndefined();
      emit({ status: 'needs_input', needs_input_reason: 'ai_consent', message_key: 'x' });
      await answer(consent());
      expect(buttonByText('Agregar archivo', step()!)).toBeDefined();

      const picker = step()!.querySelector<HTMLInputElement>('app-import-analyze-added-files input[type="file"]')!;
      const data = new DataTransfer();
      data.items.add(new File(['a,b'], 'nuevo.csv', { type: 'text/csv' }));
      picker.files = data.files;
      picker.dispatchEvent(new Event('change'));
      await settle();
      harness.detectChanges();
      expect(step()!.textContent).toContain('nuevo.csv');
      http.expectOne(`${url}/sources`).flush({ success: true, data: { source_id: 2 } });
      await settle();
      const added = importSourceFixture({ source_id: 2, file_name: 'nuevo.csv', status: 'pending_analysis' });
      await answer(consent({ revision: 3, sources: [scan, added] }));
      const analyze = http.expectOne(`${url}/analyze`);
      expect(analyze.request.body).toEqual({ revision: 3 });
      analyze.flush({ success: true, data: { revision: 4, status: 'analyzing' } });
      await settle();
      await answer({ ...analyzing, revision: 4, sources: [scan, added] });
      expect(step()!.querySelector('[role="progressbar"]')).not.toBeNull();
    });

    /** Agrega desde el permiso un archivo que el servidor rechaza porque ya está en otra importación abierta. */
    const addDuplicate = async (message: string, details: object, query = ''): Promise<void> => {
      await open(consent(), query);
      const picker = step()!.querySelector<HTMLInputElement>('app-import-analyze-added-files input[type="file"]')!;
      const data = new DataTransfer();
      data.items.add(new File(['a,b'], 'repetido.csv', { type: 'text/csv' }));
      picker.files = data.files;
      picker.dispatchEvent(new Event('change'));
      await settle();
      http.expectOne(`${url}/sources`).flush(
        { error_code: 'IMPORT_RUN_STATE_CONFLICT', message, details: { reason: 'duplicate_active', ...details } },
        { status: 409, statusText: 'Conflict' },
      );
      await settle();
      await answer(consent());
      http.expectNone(`${url}/analyze`);
      expect(step()!.querySelector('app-import-analyze-added-files li')!.textContent).toContain(message);
    };
    const addedLink = (): HTMLAnchorElement | null => step()!.querySelector('app-import-analyze-added-files li a');

    it('«Agregar archivo» con uno que ya está en otra importación abierta: el motivo y el enlace a ella', async () => {
      await addDuplicate('Este archivo ya está en la importación #41, que sigue abierta. Continúa en ella.', {
        run_public_id: 'imp_41',
        run_number: 41,
      });
      expect(addedLink()!.textContent!.trim()).toBe('Abrir la importación #41');
      expect(addedLink()!.getAttribute('href')).toBe('/admin/settings/imports/imp_41');
    });

    it('si no puede abrir esa otra importación, el motivo sin enlace', async () => {
      await addDuplicate('Otra persona de la tienda tiene este archivo en una importación que sigue abierta.', {});
      expect(addedLink()).toBeNull();
    });

    it('«Escribir a mano» en la pausa abre la entrada manual sin saltar nada; «Continuar con lo leído» sigue igual (u5-03)', async () => {
      await open(paused());
      buttonByText('Escribir a mano', banner()).click();
      await settle();
      harness.detectChanges();
      http.expectNone(`${url}/ai-read`);
      const dialog = root().querySelector<HTMLElement>('app-import-manual-entry [role="dialog"]')!;
      expect(dialog.textContent).toContain('¿Qué datos hay en esta página?');
      const page = http.expectOne(`${url}/sources/1/pages/19`);
      page.flush({ success: true, data: { image_url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' } });
      buttonByText('Cancelar', dialog).click();
      harness.detectChanges();

      buttonByText('Continuar con lo leído', banner()).click();
      await answerEditsLost(0);
      expect(http.expectOne(`${url}/ai-read`).request.body).toEqual({ mode: 'skip', revision: 2 });
    });

    it('con páginas que no se pudieron leer, la pausa cuenta las mismas 40 (u5-03)', async () => {
      const failed = [19, 20].map((page) => ({ page, code: 'provider_error' as const }));
      await open(paused({ sources: [{ ...scan, pages_done: 18, pages_failed_ai: failed, pages_unread: pagesTo(40).slice(20) }] }));
      expect(banner().querySelector('[data-testid="pause-text"]')!.textContent).toContain('Leímos 18 de 40 páginas');
    });

    it('quitar una línea con el teclado lleva el foco a un control visible, y un rechazo se anuncia (u5-03)', async () => {
      await addDuplicate('Este archivo ya está en la importación #41, que sigue abierta. Continúa en ella.', {
        run_public_id: 'imp_41',
        run_number: 41,
      });
      const status = step()!.querySelector('[data-testid="rejected"]')!;
      expect(status.getAttribute('role')).toBe('status');
      expect(status.textContent).toContain('repetido.csv: Este archivo ya está en la importación #41');
      const remove = step()!.querySelector<HTMLButtonElement>('app-import-analyze-added-files li button')!;
      remove.focus();
      remove.click();
      await settle();
      harness.detectChanges();
      await settle();
      expect((document.activeElement as HTMLElement).textContent!.trim()).toBe('Agregar archivo');
    });

    it('el enlace a la otra importación conserva a dónde volver (u5-03)', async () => {
      await addDuplicate(
        'Este archivo ya está en la importación #41, que sigue abierta. Continúa en ella.',
        { run_public_id: 'imp_41', run_number: 41 },
        '?return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft',
      );
      expect(addedLink()!.getAttribute('href')).toBe('/admin/settings/imports/imp_41?return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft');
    });

    it('en la importación de otra persona se ve el permiso o la pausa, sin ningún botón', async () => {
      const actor = { name: 'Ana', is_me: false };
      await open(consent({ actor, available_actions: [] }));
      expect(step()!.textContent).toContain('40 páginas escaneadas necesitan IA para leerse');
      expect(step()!.querySelectorAll('app-button').length).toBe(0);
      await open(paused({ public_id: 'imp_ana', actor, available_actions: [] }));
      expect(banner().textContent).toContain('Leímos 18 de 40 páginas');
      expect(step()!.querySelectorAll('app-button').length).toBe(0);
    });

    it('los iconos existen', () => {
      for (const name of ['sparkles', 'pause', 'clock', 'play', 'plus', 'pencil', 'skip-forward', 'list-checks', 'file-plus', 'alert-circle', 'x']) {
        expect(Object.keys(ICON_REGISTRY)).toContain(name);
      }
    });
  });
});

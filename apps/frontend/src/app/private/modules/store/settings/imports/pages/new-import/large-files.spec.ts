import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, type TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import type { ImportRunView, ImportSplitView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORTS_ROUTES } from '../../imports.routes';
import { ImportProgressSse } from '../../services/import-progress.sse';
import { ImportRunStore } from '../../state/import-run.store';
import { importRunViewFixture, importSourceFixture } from '../../state/import-run.testing';
import { importReviewProviders } from '../run/review/review.testing';

const BASE = `${environment.apiUrl}/store/imports`;
const ok = <T>(data: T) => ({ success: true, data });
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const flat = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

const totals = (rows: number, amount: string) => ({ rows, debit: amount, credit: amount });
const split = (part: number, statuses: ImportRunView['status'][], periods: Partial<ImportSplitView['periods']> = {}): ImportSplitView => ({
  group_id: 'g',
  part,
  total: 3,
  requested: true,
  siblings: statuses.flatMap((status, i) => (i + 1 === part ? [] : [{ public_id: `imp_${i + 1}`, number: 120 + i, part: i + 1, status }])),
  periods: {
    parts: [
      { part: 1, from: '2023-01', to: '2023-12', ...totals(50_000, '900.50') },
      { part: 2, from: '2024-01', to: '2024-01', ...totals(25_000, '450.25') },
      { part: 3, from: '2024-02', to: '2024-03', ...totals(25_000, '450.25') },
    ],
    years: [
      { year: '2023', ...totals(50_000, '900.50') },
      { year: '2024', ...totals(50_000, '900.50') },
    ],
    total: totals(100_000, '1801.00'),
    started: true,
    ...periods,
  },
});

/** u6-12 · archivos grandes en pantalla (§18.2). */
describe('Archivos grandes (u6-12, §18.2)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let toastError: jasmine.Spy;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/settings/imports', children: IMPORTS_ROUTES }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        ...importReviewProviders(),
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    toastError = spyOn(TestBed.inject(ToastService), 'error');
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const next = async (method: string, url: string): Promise<TestRequest> => {
    for (let i = 0; i < 200; i++) {
      const [found] = http.match((request) => request.method === method && request.url === url);
      if (found) return found;
      await tick();
    }
    throw new Error(`${method} ${url} never came`);
  };
  const render = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await tick();
    harness.detectChanges();
  };
  const open = async (view: ImportRunView): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}`);
    (await next('GET', `${BASE}/${view.public_id}`)).flush(ok(view));
    await render();
  };
  const cells = (row: Element): string => Array.from(row.children).map((cell) => flat(cell)).join(' ');
  const panel = () => root().querySelector('app-import-periods-progress')!;
  const button = (text: string, scope: ParentNode = root()) =>
    Array.from(scope.querySelectorAll('button')).find((b) => flat(b).includes(text)) as HTMLButtonElement;
  const store = (): ImportRunStore => harness.fixture.debugElement.query(By.css('app-imports-shell')).injector.get(ImportRunStore);

  it('un solo avance suma las líneas cargadas de todas las partes y se actualiza solo', async () => {
    const view = importRunViewFixture({ public_id: 'imp_2', status: 'applying', split: split(2, ['completed', 'applying', 'uploaded']) });
    await open(view);
    expect(flat(panel().querySelector('[data-testid="periods-state"]'))).toBe('Cargando la parte 2 de 3');
    expect(panel().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('50');
    expect(flat(panel())).toContain('50.000 de 100.000 líneas');
    button('Ver los periodos', panel()).click();
    await render();
    expect(Array.from(panel().querySelectorAll('[data-part]')).map(cells)).toEqual([
      '1. ene. a dic. 2023 Cargada',
      '2. ene. 2024 En curso',
      '3. feb. a mar. 2024 En espera',
    ]);
    expect(Array.from(panel().querySelectorAll('tbody tr')).map((row) => cells(row).slice(0, 11))).toEqual(['2023 50.000', '2024 50.000']);
  });

  it('antes de confirmar dice cuántas partes son y que las respuestas valen para todas', async () => {
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'applying', split: split(1, ['applying', 'uploaded', 'uploaded'], { started: false }) }));
    expect(flat(panel())).toContain('Son 3 partes. Al confirmar la primera, las demás se cargan solas y en orden');
    expect(flat(panel())).toContain('vale para todas las partes');
    expect(panel().querySelector('[role="progressbar"]')).toBeNull();
  });

  it('una parte que falló: «Continuar» la retoma, desde cualquiera de las otras', async () => {
    const view = importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: split(1, ['completed', 'failed', 'uploaded'], { stopped_at: 2 }) });
    await open(view);
    expect(flat(panel())).toContain('Nos detuvimos en la parte 2 de 3. Lo ya cargado no se repite.');
    button('Continuar', panel()).click();
    const request = await next('POST', `${BASE}/imp_1/periods/continue`);
    request.flush(ok({ public_id: 'imp_2b', part: 2 }));
    (await next('GET', `${BASE}/imp_1`)).flush(ok({ ...view, split: split(1, ['completed', 'analyzing', 'uploaded']) }));
    await render();
    expect(flat(panel())).toContain('Cargando la parte 2 de 3');
    expect(button('Continuar', panel())).toBeUndefined();
  });

  it('una parte que espera una respuesta se abre; no se ofrece «Continuar»', async () => {
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: split(1, ['completed', 'needs_input', 'uploaded'], { stopped_at: 2 }) }));
    expect(button('Continuar', panel())).toBeUndefined();
    expect(panel().querySelector('[data-testid="periods-open"]')!.getAttribute('href')).toBe('/admin/settings/imports/imp_2');
  });

  it('una parte deshecha deja esperando las que faltan: «Continuar» sigue sin ella', async () => {
    const view = importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: split(1, ['completed', 'reverted', 'uploaded'], { stopped_at: 2 }) });
    await open(view);
    expect(flat(panel())).toContain('Nos detuvimos en la parte 2 de 3');
    expect(button('Continuar', panel())).toBeDefined();
    button('Ver los periodos', panel()).click();
    await render();
    expect(cells(panel().querySelectorAll('[data-part]')[1])).toBe('2. ene. 2024 Te espera');
  });

  it('una parte deshecha que se dejó atrás no suma ni figura como cargada', async () => {
    const view = split(1, ['completed', 'reverted', 'completed']);
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: { ...view, siblings: view.siblings.map((s) => (s.part === 2 ? { ...s, left_out: true as const } : s)) } }));
    expect(flat(panel())).toContain('75.000 de 100.000 líneas');
    expect(flat(panel().querySelector('[data-testid="periods-state"]'))).toBe('Terminamos. Una parte quedó sin cargar completa.');
    button('Ver los periodos', panel()).click();
    await render();
    expect(cells(panel().querySelectorAll('[data-part]')[1])).toBe('2. ene. 2024 Deshecha');
  });

  it('las líneas que quedaron por fuera no cuentan como cargadas, y dice en qué parte están', async () => {
    const view = split(1, ['completed', 'completed', 'completed']);
    view.periods!.parts[1].left_out_rows = 1_500;
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: view }));
    expect(flat(panel())).toContain('98.500 de 100.000 líneas');
    expect(flat(panel().querySelector('[data-testid="periods-left-out"]'))).toContain('1.500 líneas quedaron por fuera');
    expect(panel().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('100');
    button('Ver los periodos', panel()).click();
    await render();
    expect(cells(panel().querySelectorAll('[data-part]')[1])).toBe('2. ene. 2024 Cargada, 1.500 por fuera');
  });

  it('detenida, dice hasta cuándo están los archivos de las partes que faltan', async () => {
    const files = async (hours: number): Promise<string> => {
      const files_until = new Date(Date.now() + hours * 3_600_000).toISOString();
      await open(importRunViewFixture({ public_id: `imp_${hours}`, status: 'completed', split: split(1, ['completed', 'failed', 'uploaded'], { stopped_at: 2, files_until }) }));
      return flat(panel().querySelector('[data-testid="periods-files"]'));
    };
    expect(await files(48)).toMatch(/^Los archivos de las partes que faltan se borran el .+ a las? \d\d:\d\d\. Si no continúas antes/);
    expect(await files(-1)).toContain('Ya venció el plazo');
  });

  it('la parte 1 que falló se vuelve a abrir para revisarla y confirmarla', async () => {
    const view = importRunViewFixture({ public_id: 'imp_1', status: 'failed', split: split(1, ['failed', 'uploaded', 'uploaded'], { stopped_at: 1 }) });
    await open(view);
    button('Continuar', panel()).click();
    (await next('POST', `${BASE}/imp_1/periods/continue`)).flush(ok({ public_id: 'imp_1b', part: 1 }));
    (await next('GET', `${BASE}/imp_1`)).flush(ok(view));
    (await next('GET', `${BASE}/imp_1b`)).flush(ok({ ...view, public_id: 'imp_1b', status: 'analyzing' }));
    await render();
    expect(store().view()?.public_id).toBe('imp_1b');
  });

  it('una parte a medias se puede dejar así solo cuando ya no se puede continuar', async () => {
    const half = split(2, ['completed', 'partial', 'uploaded'], { stopped_at: 2 });
    await open(importRunViewFixture({ public_id: 'imp_2', status: 'partial', can_continue_until: new Date(Date.now() + 3_600_000).toISOString(), split: half }));
    expect(button('Continuar', panel())).toBeUndefined();
    await open(importRunViewFixture({ public_id: 'imp_2b', status: 'partial', can_continue_until: new Date(Date.now() - 1).toISOString(), split: half }));
    expect(button('Continuar', panel())).toBeDefined();
  });

  it('una parte a medias que se dejó así no queda «en curso»: el avance sigue con la que carga y termina', async () => {
    const leftOut = (view: ImportSplitView): ImportSplitView => ({ ...view, siblings: view.siblings.map((s) => (s.part === 2 ? { ...s, left_out: true as const } : s)) });
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'completed', split: leftOut(split(1, ['completed', 'partial', 'applying'])) }));
    expect(flat(panel())).toContain('Cargando la parte 3 de 3');
    button('Ver los periodos', panel()).click();
    await render();
    expect(Array.from(panel().querySelectorAll('[data-part]')).map(cells)).toEqual(['1. ene. a dic. 2023 Cargada', '2. ene. 2024 Cargada a medias', '3. feb. a mar. 2024 En curso']);

    // Nothing is left to load: it says so, and asks the server nothing more.
    const timers = spyOn(window, 'setInterval').and.callThrough();
    const ended = split(2, ['completed', 'partial', 'completed']);
    await open(importRunViewFixture({ public_id: 'imp_2', status: 'partial', split: { ...ended, left_out: true } }));
    expect(flat(panel().querySelector('[data-testid="periods-state"]'))).toBe('Terminamos. Una parte quedó sin cargar completa.');
    expect(timers.calls.allArgs().filter(([, every]) => every === 10_000)).toEqual([]);
  });

  it('«Dividir en 2» sigue sin este avance', async () => {
    const { periods: _periods, ...two } = split(1, ['applying', 'uploaded', 'uploaded']);
    await open(importRunViewFixture({ public_id: 'imp_1', status: 'applying', split: { ...two, total: 2 } }));
    expect(panel().children.length).toBe(0);
  });

  it('cada salida se envía con la revisión vista; un rechazo dice por qué', async () => {
    const view = importRunViewFixture({
      public_id: 'imp_1',
      status: 'applying',
      revision: 7,
      sources: [importSourceFixture({ row_limit: { rows: 300_000, max: 50_000, split_max: 100_000, can_split: false, large_options: ['archive', 'periods'] } })],
    });
    await open(view);
    void store().chooseLarge('periods');
    const request = await next('POST', `${BASE}/imp_1/large`);
    expect(request.request.body).toEqual({ mode: 'periods', revision: 7 });
    request.flush({ success: false, error_code: 'IMPORT_RUN_STATE_CONFLICT', message: 'Ya se repartieron' }, { status: 409, statusText: 'Conflict' });
    (await next('GET', `${BASE}/imp_1`)).flush(ok(view));
    await render();
    expect(toastError).toHaveBeenCalled();
    expect(store().busy()).toBeNull();
  });

  it('el tamaño de un archivo grande solo se acepta con el interruptor encendido', async () => {
    const scope = IMPORT_ENABLED_SCOPE as { large_files: boolean };
    const before = scope.large_files;
    const big = (name: string): File => Object.defineProperty(new File(['a;b'], name, { type: 'text/csv' }), 'size', { value: 300 * 1024 * 1024 });
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    try {
      scope.large_files = false;
      void store().addFiles([big('asientos.csv')]);
      await render();
      expect(store().files()[0].status).toBe('rejected');
      scope.large_files = true;
      void store().addFiles([big('libro.xlsx')]);
      await render();
      expect(store().files()[1].error).toContain('200 MB');
    } finally {
      scope.large_files = before;
    }
  });
});

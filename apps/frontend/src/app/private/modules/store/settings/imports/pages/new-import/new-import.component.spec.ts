import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { IMPORTS_ROUTES } from '../../imports.routes';
import { ImportProgressSse } from '../../services/import-progress.sse';
import { ImportRunStore } from '../../state/import-run.store';
import { importRunViewFixture, importSourceFixture } from '../../state/import-run.testing';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_TEXT_WITHOUT_COLUMNS_MESSAGE } from '../../../../../../../shared/constants/import-decisions';
import { IMPORT_DEFERRED_KINDS, type ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../run/review/review.testing';
import { environment } from '../../../../../../../../environments/environment';

const BASE = `${environment.apiUrl}/store/imports`;
const ok = <T>(data: T) => ({ success: true, data });

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) await tick();
};

const xlsx = (name: string) =>
  new File([new Uint8Array([80, 75, 3, 4, 1, 2, 3])], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
/** Row caps as the server sends them (§14.9). */
const READ_LIMIT = {
  rows: 73_000,
  max: 50_000,
  split_max: 100_000,
  can_split: false,
  reason: 'Tu archivo tiene 73.000 filas y podemos leer hasta 50.000. Divide el archivo y súbelo por partes',
};
const LOAD_LIMIT = {
  rows: 23_000,
  max: 10_000,
  split_max: 100_000,
  can_split: false,
  reason: 'Hay 23.000 filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes',
};
/** Part 1 of an import already divided. */
const SPLIT: ImportRunView['split'] = {
  group_id: 'g',
  part: 1,
  total: 2,
  requested: true,
  siblings: [{ public_id: 'imp_2', number: 124, part: 2, status: 'analyzing' }],
};
const photo = (name: string) => new File([new Uint8Array([255, 216, 255, 1])], name, { type: 'image/jpeg' });

describe('Subir (u5-01, §14.4 · fila u5-01 de §14.13)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;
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
    router = TestBed.inject(Router);
    toastError = spyOn(TestBed.inject(ToastService), 'error');
  });

  afterEach(() => http.verify({ ignoreCancelled: true }));

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const step = (): HTMLElement => root().querySelector('app-import-upload-step')!;
  const store = (): ImportRunStore =>
    harness.fixture.debugElement.query(By.css('app-imports-shell')).injector.get(ImportRunStore);
  const render = async (): Promise<void> => {
    await settle();
    harness.detectChanges();
  };
  const buttonByText = (text: string, scope: ParentNode = root()): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.replace(/\s+/g, ' ').trim().includes(text));

  /** Waits until `count` requests matching `match` exist (`match` takes them off the queue). */
  const nextAll = async (match: Parameters<HttpTestingController['match']>[0], count: number): Promise<TestRequest[]> => {
    const found: TestRequest[] = [];
    for (let i = 0; i < 200 && found.length < count; i++) {
      found.push(...http.match(match));
      if (found.length < count) await tick();
    }
    if (found.length !== count) throw new Error(`Llegaron ${found.length} de ${count}: ${JSON.stringify(match)}`);
    return found;
  };
  const next = async (match: Parameters<HttpTestingController['match']>[0]): Promise<TestRequest> =>
    (await nextAll(match, 1))[0];

  const drop = (files: File[]): void => {
    const button = step().querySelector('app-import-dropzone button') as HTMLButtonElement;
    const data = new DataTransfer();
    for (const file of files) data.items.add(file);
    button.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  };

  const openRun = async (view: ImportRunView): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}`);
    (await next(`${BASE}/${view.public_id}`)).flush(ok(view));
    await render();
  };

  it('soltar 2 archivos sin avisos → Analizando sin clic, y la URL conserva return tras el replaceUrl', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft');
    await render();
    drop([xlsx('a.xlsx'), xlsx('b.xlsx')]);

    const create = await next({ method: 'POST', url: BASE });
    expect(create.request.body).toEqual({ context: { module: 'products' } });
    const created = importRunViewFixture({ context_hint: 'products' });
    create.flush(ok(created));

    const all = await nextAll({ method: 'POST', url: `${BASE}/${created.public_id}/sources` }, 2);
    expect(all[0].request.body instanceof FormData).toBeTrue();
    expect(((all[0].request.body as FormData).get('sha256') as string)).toMatch(/^[a-f0-9]{64}$/);
    all[0].flush(ok({ source_id: 1 }));
    all[1].flush(ok({ source_id: 2 }));

    const sources = [importSourceFixture({ source_id: 1, file_name: 'a.xlsx' }), importSourceFixture({ source_id: 2, file_name: 'b.xlsx' })];
    (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(ok({ ...created, sources }));

    const analyze = await next({ method: 'POST', url: `${BASE}/${created.public_id}/analyze` });
    // Starting on its own: no primary «Analizar N archivos» meanwhile (§14.3).
    harness.detectChanges();
    expect(buttonByText('Analizar 2 archivos', step())).toBeUndefined();
    expect(analyze.request.body).toEqual({ revision: 1 });
    analyze.flush(ok({ revision: 2, status: 'analyzing' }));
    (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(
      ok({ ...created, sources, status: 'analyzing', revision: 2 }),
    );
    await render();

    expect(store().view()?.status).toBe('analyzing');
    expect(root().querySelector('app-import-analyze-step')).not.toBeNull();
    expect(router.url).toBe(`/admin/settings/imports/${created.public_id}?return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft`);
  });

  it('desde Ajustes de la organización, la importación nace con ese alcance (u5-19, SP33)', async () => {
    // Its handler is not integrated yet: this only checks what the screen asks for.
    const deferred = IMPORT_DEFERRED_KINDS as Record<string, unknown>;
    const before = deferred['org_inventory_adjustments'];
    delete deferred['org_inventory_adjustments'];
    try {
      await harness.navigateByUrl('/admin/settings/imports/new?context=org_inventory_adjustments');
      await render();
      drop([xlsx('ajustes.xlsx')]);
      const create = await next({ method: 'POST', url: BASE });
      expect(create.request.body).toEqual({ context: { module: 'org_inventory_adjustments', scope: 'organization' } });
      const created = importRunViewFixture({ context_hint: 'org_inventory_adjustments' });
      create.flush(ok(created));
      (await next({ method: 'POST', url: `${BASE}/${created.public_id}/sources` })).flush(ok({ source_id: 1 }));
      const source = importSourceFixture({ source_id: 1, file_name: 'ajustes.xlsx' });
      (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(ok({ ...created, sources: [source] }));
      await next({ method: 'POST', url: `${BASE}/${created.public_id}/analyze` });
    } finally {
      if (before !== undefined) deferred['org_inventory_adjustments'] = before;
    }
  });

  it('una tanda que termina mientras otra sigue subiendo no arranca sola; arranca al terminar la última', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    drop([xlsx('a.xlsx')]);
    const created = importRunViewFixture();
    (await next({ method: 'POST', url: BASE })).flush(ok(created));
    const first = await next({ method: 'POST', url: `${BASE}/${created.public_id}/sources` });
    await render();

    drop([xlsx('b.xlsx')]);
    const second = await next({ method: 'POST', url: `${BASE}/${created.public_id}/sources` });

    first.flush(ok({ source_id: 1 }));
    const a = importSourceFixture({ source_id: 1, file_name: 'a.xlsx' });
    (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(ok({ ...created, sources: [a] }));
    await settle();
    expect(http.match(`${BASE}/${created.public_id}/analyze`).length).toBe(0);

    second.flush(ok({ source_id: 2 }));
    const b = importSourceFixture({ source_id: 2, file_name: 'b.xlsx' });
    (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(ok({ ...created, sources: [a, b] }));
    const analyze = await next({ method: 'POST', url: `${BASE}/${created.public_id}/analyze` });
    analyze.flush(ok({ revision: 2, status: 'analyzing' }));
    (await next({ method: 'GET', url: `${BASE}/${created.public_id}` })).flush(
      ok({ ...created, sources: [a, b], status: 'analyzing', revision: 2 }),
    );
    await render();
    expect(store().view()?.status).toBe('analyzing');
  });

  it('«Analizar igual» con otro archivo en row_limit no analiza: lleva al banner de filas', async () => {
    const view = importRunViewFixture({
      sources: [
        importSourceFixture({ source_id: 1, duplicate_of: { via: 'template', loaded_at: '2026-12-04T15:00:00Z' } }),
        importSourceFixture({
          source_id: 2,
          file_name: 'b.xlsx',
          row_limit: READ_LIMIT,
        }),
      ],
    });
    await openRun(view);
    buttonByText('Analizar igual', step())!.click();
    await render();
    expect(http.match(`${BASE}/${view.public_id}/analyze`).length).toBe(0);
    expect(document.activeElement?.getAttribute('data-row-limit')).toBe('2');
  });

  it('con un archivo duplicate_of no arranca: banner y «Analizar 2 archivos»', async () => {
    const view = importRunViewFixture({
      sources: [
        importSourceFixture({ source_id: 1, duplicate_of: { via: 'template', loaded_at: '2026-12-04T15:00:00Z' } }),
        importSourceFixture({ source_id: 2, file_name: 'b.xlsx' }),
      ],
    });
    await openRun(view);
    expect(http.match(`${BASE}/${view.public_id}/analyze`).length).toBe(0);
    expect(step().textContent).toContain('Este archivo ya se cargó el 4 dic. por Carga con plantilla');
    expect(buttonByText('Analizar igual', step())).toBeDefined();
    const primary = buttonByText('Analizar 2 archivos', step())!;
    primary.click();
    (await next(`${BASE}/${view.public_id}/analyze`)).flush(ok({ revision: 2, status: 'analyzing' }));
    (await next({ method: 'GET', url: `${BASE}/${view.public_id}` })).flush(ok({ ...view, status: 'analyzing' }));
  });

  it('73.000 filas leídas → el texto del servidor y solo «Quitar archivo»', async () => {
    await openRun(importRunViewFixture({ sources: [importSourceFixture({ row_limit: READ_LIMIT })] }));
    expect(step().textContent).toContain(READ_LIMIT.reason);
    expect(step().textContent).not.toContain('Dividir en 2');
    expect(buttonByText('Quitar archivo', step())).toBeDefined();
  });

  it('73.412 filas que se pueden dividir → «Dividir en 2 importaciones» divide y pasa a Analizando (u5-03)', async () => {
    const view = importRunViewFixture({
      sources: [importSourceFixture({ row_limit: { ...READ_LIMIT, rows: 73_412, can_split: null } })],
    });
    await openRun(view);
    buttonByText('Dividir en 2 importaciones', step())!.click();
    const split = await next({ method: 'POST', url: `${BASE}/${view.public_id}/split` });
    expect(split.request.body).toEqual({});
    split.flush(ok({ public_id: view.public_id }));
    (await next({ method: 'GET', url: `${BASE}/${view.public_id}` })).flush(
      ok({
        ...view,
        status: 'analyzing',
        revision: 2,
        split: SPLIT,
      }),
    );
    await render();
    expect(root().querySelector('app-import-analyze-step')).not.toBeNull();
    http.expectNone((req) => req.url.endsWith('/analyze'));
  });

  it('partes ya separadas (`can_split: true`) → no vuelve a ofrecer dividir (u5-03)', async () => {
    await openRun(
      importRunViewFixture({ sources: [importSourceFixture({ row_limit: { ...READ_LIMIT, rows: 73_412, can_split: true } })] }),
    );
    expect(buttonByText('Dividir en 2 importaciones', step())).toBeUndefined();
  });

  it('una importación ya dividida no muestra el aviso de filas ni vuelve a ofrecer dividir (u5-03)', async () => {
    await openRun(
      importRunViewFixture({
        split: SPLIT,
        sources: [importSourceFixture({ row_limit: { ...READ_LIMIT, rows: 73_412, can_split: null } })],
      }),
    );
    expect(step().textContent).not.toContain(READ_LIMIT.reason);
    expect(buttonByText('Dividir en 2 importaciones', step())).toBeUndefined();
  });

  it('23.000 por cargar → dice cuántas hay, el máximo y qué hacer', async () => {
    await openRun(importRunViewFixture({ sources: [importSourceFixture({ row_limit: LOAD_LIMIT })] }));
    expect(step().textContent).toContain(
      'Hay 23.000 filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes',
    );
    expect(step().textContent).not.toContain('Dividir en 2');
    expect(buttonByText('Quitar archivo', step())).toBeDefined();
  });

  it('un límite sin texto del servidor también dice qué hacer', async () => {
    await openRun(
      importRunViewFixture({
        sources: [importSourceFixture({ row_limit: { ...READ_LIMIT, reason: undefined } })],
      }),
    );
    expect(step().textContent).toContain(READ_LIMIT.reason);
  });

  it('«Quitar archivo» del único archivo descarta el borrador y vuelve a Subir con la pista y el return', async () => {
    const view = importRunViewFixture({
      context_hint: 'products',
      sources: [importSourceFixture({ row_limit: LOAD_LIMIT })],
    });
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}?return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft`);
    (await next(`${BASE}/${view.public_id}`)).flush(ok(view));
    await render();
    buttonByText('Quitar archivo', step())!.click();
    const cancel = await next({ method: 'POST', url: `${BASE}/${view.public_id}/cancel` });
    cancel.flush(ok({ ...view, status: 'cancelled' }));
    await render();
    expect(router.url).toBe(
      '/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts%3Fstatus%3Ddraft',
    );
    expect(store().view()).toBeNull();
    expect(step().textContent).not.toContain('filas');
    expect(step().querySelector('button[aria-label="Quitar la pista Desde: Productos"]')).not.toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('«Quitar archivo» con 2 archivos quita solo ese y el banner se va', async () => {
    const big = importSourceFixture({
      source_id: 1,
      file_name: 'productos.xlsx',
      row_limit: LOAD_LIMIT,
    });
    const other = importSourceFixture({ source_id: 2, file_name: 'conteo.jpg', format: 'image' });
    const view = importRunViewFixture({ sources: [big, other] });
    await openRun(view);
    buttonByText('Quitar archivo', step())!.click();
    (await next({ method: 'DELETE', url: `${BASE}/${view.public_id}/sources/1?revision=1` })).flush(ok(null));
    (await next({ method: 'GET', url: `${BASE}/${view.public_id}` })).flush(ok({ ...view, sources: [other] }));
    await render();
    expect(http.match({ method: 'POST', url: `${BASE}/${view.public_id}/cancel` }).length).toBe(0);
    expect(step().textContent).not.toContain('filas por cargar');
    expect(step().textContent).not.toContain('productos.xlsx');
    expect(step().textContent).toContain('conteo.jpg');
    expect(buttonByText('Analizar 1 archivo', step())).toBeDefined();
  });

  it('si quitar un archivo falla, avisa «No pudimos quitar el archivo» y lo deja', async () => {
    const big = importSourceFixture({
      source_id: 1,
      row_limit: LOAD_LIMIT,
    });
    const view = importRunViewFixture({ sources: [big, importSourceFixture({ source_id: 2, file_name: 'b.xlsx' })] });
    await openRun(view);
    buttonByText('Quitar archivo', step())!.click();
    (await next({ method: 'DELETE', url: `${BASE}/${view.public_id}/sources/1?revision=1` })).flush(
      { message: 'x' },
      { status: 404, statusText: 'Not Found' },
    );
    await render();
    expect(toastError).toHaveBeenCalledWith('No pudimos quitar el archivo; intenta de nuevo');
    expect(step().textContent).toContain(LOAD_LIMIT.reason);
  });

  it('la «x» de un archivo guardado con otro al lado lo quita de la importación', async () => {
    const view = importRunViewFixture({
      sources: [importSourceFixture({ source_id: 1 }), importSourceFixture({ source_id: 2, file_name: 'b.xlsx' })],
    });
    await openRun(view);
    (step().querySelector('button[aria-label="Quitar b.xlsx"]') as HTMLButtonElement).click();
    (await next({ method: 'DELETE', url: `${BASE}/${view.public_id}/sources/2?revision=1` })).flush(ok(null));
    (await next({ method: 'GET', url: `${BASE}/${view.public_id}` })).flush(
      ok({ ...view, sources: [importSourceFixture({ source_id: 1 })] }),
    );
    await render();
    expect(step().textContent).not.toContain('b.xlsx');
  });

  it('importación ajena en Borrador: sin zona de carga, «Pegar texto», «x», acciones de avisos ni «Analizar»', async () => {
    await openRun(
      importRunViewFixture({
        actor: { name: 'Ana', is_me: false },
        context_hint: 'products',
        sources: [
          importSourceFixture({ source_id: 1, duplicate_of: { loaded_at: '2026-12-04T15:00:00.000Z', via: 'template' } }),
        ],
      }),
    );
    expect(root().textContent).toContain('Importación de Ana');
    expect(step().querySelector('app-import-dropzone')).toBeNull();
    expect(buttonByText('Pegar texto', step())).toBeUndefined();
    expect(step().querySelector('button[aria-label="Quitar productos_siigo.xlsx"]')).toBeNull();
    expect(buttonByText('Analizar igual', step())).toBeUndefined();
    expect(buttonByText('Analizar 1 archivo', step())).toBeUndefined();
    expect(step().querySelector('button[aria-label^="Quitar la pista"]')).toBeNull();
    expect(step().textContent).toContain('Desde: Productos');
    expect(step().textContent).toContain('Este archivo ya se cargó el 4 dic. por Carga con plantilla');
  });

  it('un error de archivo con código desconocido dice qué pasó y qué hacer', async () => {
    await openRun(
      importRunViewFixture({
        sources: [
          importSourceFixture({
            error: { code: 'nuevo_codigo' as never },
          }),
        ],
      }),
    );
    expect(step().textContent).toContain(
      'No pudimos usar este archivo: quítalo y vuelve a subirlo, o escribe sus datos a mano',
    );
  });

  it('con row_limit pendiente «Analizar» lleva al banner y no analiza', async () => {
    const view = importRunViewFixture({
      sources: [importSourceFixture({ row_limit: READ_LIMIT })],
    });
    await openRun(view);
    const primary = buttonByText('Analizar 1 archivo', step())!;
    expect(primary.disabled).toBeFalse();
    primary.click();
    await render();
    expect(http.match(`${BASE}/${view.public_id}/analyze`).length).toBe(0);
    expect(document.activeElement?.getAttribute('data-row-limit')).toBe('1');
  });

  it('un 409 IMPORT_RUN_ROW_LIMIT vuelve a pintar el banner', async () => {
    const view = importRunViewFixture({ sources: [importSourceFixture()] });
    await openRun(view);
    expect(step().textContent).not.toContain('podemos leer hasta');
    buttonByText('Analizar 1 archivo', step())!.click();
    (await next(`${BASE}/${view.public_id}/analyze`)).flush(
      { error_code: 'IMPORT_RUN_ROW_LIMIT', message: 'x' },
      { status: 409, statusText: 'Conflict' },
    );
    (await next({ method: 'GET', url: `${BASE}/${view.public_id}` })).flush(
      ok({ ...view, sources: [importSourceFixture({ row_limit: READ_LIMIT })] }),
    );
    await render();
    expect(step().textContent).toContain(READ_LIMIT.reason);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('recargar en uploaded sin avisos muestra «Analizar N archivos» y no arranca solo', async () => {
    const view = importRunViewFixture({ sources: [importSourceFixture()] });
    await openRun(view);
    expect(http.match(`${BASE}/${view.public_id}/analyze`).length).toBe(0);
    expect(buttonByText('Analizar 1 archivo', step())).toBeDefined();
  });

  it('con ai_plan_enabled=false y una foto, su línea dice «Tu plan no incluye saldo de IA…»', async () => {
    await openRun(
      importRunViewFixture({
        ai_plan_enabled: false,
        sources: [
          importSourceFixture({ source_id: 1, file_name: 'conteo.jpg', format: 'image' }),
          importSourceFixture({ source_id: 2 }),
        ],
      }),
    );
    const items = Array.from(step().querySelectorAll('li'));
    const photoLine = items.find((li) => li.textContent?.includes('conteo.jpg'))!;
    const sheetLine = items.find((li) => li.textContent?.includes('productos_siigo.xlsx'))!;
    expect(photoLine.textContent).toContain('Tu plan no incluye saldo de IA: podrás escribir sus datos a mano.');
    expect(sheetLine.textContent).not.toContain('Tu plan no incluye saldo de IA');
    expect(step().querySelector('button[aria-label="Quitar conteo.jpg"]')).not.toBeNull();
  });

  it('un PDF, una foto o un formato desconocido quedan en su línea con qué hacer y no se suben', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    drop([new File(['%PDF-1.7'], 'factura.pdf', { type: 'application/pdf' }), photo('conteo.jpg'), new File(['x'], 'notas.pages')]);
    await render();
    const lines = Array.from(step().querySelectorAll('li')).map((li) => li.textContent);
    expect(lines[0]).toContain('Todavía no leemos PDF. Expórtalo a Excel o CSV y súbelo');
    expect(lines[1]).toContain('Todavía no leemos fotos. Expórtalo a Excel o CSV y súbelo');
    expect(lines[2]).toContain('Todavía no leemos este tipo de archivo. Expórtalo a Excel o CSV y súbelo');
    expect(http.match({ method: 'POST', url: BASE }).length).toBe(0);
  });

  it('un párrafo pegado: el rechazo del servidor se lee en su línea y no arranca el análisis', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    void store().addText('Hola, te mando la lista de lo que llegó ayer');
    (await next({ method: 'POST', url: BASE })).flush(ok(importRunViewFixture()));
    (await next({ method: 'POST', url: `${BASE}/imp_test_1/sources` })).flush(
      {
        error_code: 'DOCUMENT_TYPE_NOT_ALLOWED',
        message: IMPORT_TEXT_WITHOUT_COLUMNS_MESSAGE,
        details: { reason: 'text_without_columns' },
      },
      { status: 415, statusText: 'Unsupported Media Type' },
    );
    (await next({ method: 'GET', url: `${BASE}/imp_test_1` })).flush(ok(importRunViewFixture()));
    await render();
    expect(step().textContent).toContain('Pega una tabla con columnas, por ejemplo copiada de Excel');
    expect(http.match(`${BASE}/imp_test_1/analyze`).length).toBe(0);
  });

  /** Sube un archivo que ya está en otra importación abierta y el servidor lo rechaza. */
  const refuseDuplicate = async (message: string, details: object): Promise<void> => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    drop([xlsx('a.xlsx')]);
    (await next({ method: 'POST', url: BASE })).flush(ok(importRunViewFixture()));
    (await next({ method: 'POST', url: `${BASE}/imp_test_1/sources` })).flush(
      { error_code: 'IMPORT_RUN_STATE_CONFLICT', message, details: { reason: 'duplicate_active', ...details } },
      { status: 409, statusText: 'Conflict' },
    );
    (await next({ method: 'GET', url: `${BASE}/imp_test_1` })).flush(ok(importRunViewFixture()));
    await render();
  };

  it('un archivo que ya está en otra importación abierta: el motivo y el enlace a esa importación', async () => {
    const message = 'Este archivo ya está en la importación #41, que sigue abierta. Continúa en ella.';
    await refuseDuplicate(message, { run_public_id: 'imp_41', run_number: 41 });
    expect(step().textContent).toContain(message);
    expect(step().textContent).not.toContain('No pudimos subir este archivo');
    const link = step().querySelector<HTMLAnchorElement>('li a')!;
    expect(link.textContent!.trim()).toBe('Abrir la importación #41');
    expect(link.getAttribute('href')).toBe('/admin/settings/imports/imp_41');
  });

  it('si no puede abrir esa importación, el motivo sin enlace', async () => {
    const message = 'Otra persona de la tienda tiene este archivo en una importación que sigue abierta.';
    await refuseDuplicate(message, {});
    expect(step().textContent).toContain(message);
    expect(step().querySelector('li a')).toBeNull();
  });

  it('otro fallo al subir conserva el texto general, sin el detalle técnico', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    drop([xlsx('a.xlsx')]);
    (await next({ method: 'POST', url: BASE })).flush(ok(importRunViewFixture()));
    (await next({ method: 'POST', url: `${BASE}/imp_test_1/sources` })).flush(
      { error_code: 'SYS_INTERNAL', message: 'S3 timeout' },
      { status: 500, statusText: 'Error' },
    );
    (await next({ method: 'GET', url: `${BASE}/imp_test_1` })).flush(ok(importRunViewFixture()));
    await render();
    expect(step().textContent).toContain('No pudimos subir este archivo. Quítalo y vuelve a intentarlo');
    expect(step().textContent).not.toContain('S3 timeout');
  });

  it('en Subir no hay «Tomar foto» ni se menciona PDF', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    expect(buttonByText('Tomar foto', step())).toBeUndefined();
    expect(step().querySelector('input[capture]')).toBeNull();
    expect(step().textContent).not.toMatch(/PDF|foto/i);
    expect(step().textContent).toContain('Excel, CSV o texto con columnas · hasta 10 archivos');
  });

  it('un módulo o un movimiento apagado en la URL se ignora y la importación se crea igual', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=services&movement=update');
    await render();
    expect(step().querySelector('button[aria-label^="Quitar la pista"]')).toBeNull();
    drop([xlsx('a.xlsx')]);
    const create = await next({ method: 'POST', url: BASE });
    expect(create.request.body).toEqual({});
    create.flush({ message: 'x' }, { status: 500, statusText: 'Error' });
    await render();
  });

  it('pista «Desde: Productos»: aria-label y, sin la importación creada, quita context de la URL', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=products&return=%2Fadmin%2Fproducts');
    await render();
    const pill = step().querySelector('button[aria-label="Quitar la pista Desde: Productos"]') as HTMLButtonElement;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain('Desde: Productos');
    expect(pill.querySelectorAll('app-icon').length).toBe(2);
    pill.click();
    await render();
    expect(router.url).toBe('/admin/settings/imports/new?return=%2Fadmin%2Fproducts');
    expect(step().querySelector('button[aria-label="Quitar la pista Desde: Productos"]')).toBeNull();
  });

  it('con la importación creada, quitar la pista hace PATCH context_hint: null', async () => {
    const view = importRunViewFixture({ context_hint: 'products', sources: [importSourceFixture()] });
    await openRun(view);
    (step().querySelector('button[aria-label="Quitar la pista Desde: Productos"]') as HTMLButtonElement).click();
    const patch = await next({ method: 'PATCH', url: `${BASE}/${view.public_id}` });
    expect(patch.request.body).toEqual({ context_hint: null });
    patch.flush(ok({ ...view, context_hint: null }));
    await render();
    expect(step().querySelector('button[aria-label^="Quitar la pista"]')).toBeNull();
  });

  it('plantillas: context=products descarga la de productos con type=products', async () => {
    spyOn(URL, 'createObjectURL').and.returnValue('blob:x');
    spyOn(URL, 'revokeObjectURL');
    await harness.navigateByUrl('/admin/settings/imports/new?context=products');
    await render();
    buttonByText('Descargar plantilla', step())!.click();
    const req = await next((r) => r.url === `${environment.apiUrl}/store/products/bulk/template/download`);
    expect(req.request.params.get('type')).toBe('products');
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['x']));
    await render();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('plantillas: sin contexto lista solo las de módulos encendidos y la de Clientes pide su ruta', async () => {
    spyOn(URL, 'createObjectURL').and.returnValue('blob:x');
    spyOn(URL, 'revokeObjectURL');
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    const trigger = buttonByText('Descargar plantilla', step())!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    trigger.click();
    await render();
    const menu = step().querySelector('[role="menu"]')!;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.map((b) => b.textContent?.trim())).toEqual(['Productos', 'Clientes', 'Empleados', 'Ajustes de inventario']);
    // Keyboard: the focus opens on the first item and the arrows walk the list.
    expect(document.activeElement).toBe(items[0]);
    items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(items[1]);
    buttonByText('Clientes', menu)!.click();
    (await next(`${environment.apiUrl}/store/customers/bulk/template/download`)).flush(new Blob(['x']));
    await render();
    expect(step().querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('plantillas: el menú se cierra con Escape y al hacer clic fuera', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    const trigger = buttonByText('Descargar plantilla', step())!;
    trigger.click();
    await render();
    (step().querySelector('[role="menuitem"]') as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await render();
    expect(step().querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await render();
    expect(step().querySelector('[role="menu"]')).not.toBeNull();
    document.body.click();
    await render();
    expect(step().querySelector('[role="menu"]')).toBeNull();
  });

  it('plantillas: con un módulo sin plantilla (Proveedores) no aparece', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=suppliers');
    await render();
    expect(buttonByText('Descargar plantilla', step())).toBeUndefined();
  });

  it('error al descargar: «No pudimos descargar la plantilla; intenta de nuevo»', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new?context=customers');
    await render();
    buttonByText('Descargar plantilla', step())!.click();
    (await next(`${environment.apiUrl}/store/customers/bulk/template/download`)).flush(new Blob([]), {
      status: 500,
      statusText: 'Error',
    });
    await render();
    expect(toastError).toHaveBeenCalledWith('No pudimos descargar la plantilla; intenta de nuevo');
  });

  it('«Pegar texto»: título, «Agregar texto» y «Cancelar»; agregar sube un .txt', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    buttonByText('Pegar texto', step())!.click();
    await render();
    const modal = root().querySelector('app-import-paste-text-modal')!;
    expect(modal.textContent).toContain('Pegar texto');
    const add = buttonByText('Agregar texto', modal)!;
    expect(buttonByText('Cancelar', modal)).toBeDefined();
    expect(add.disabled).toBeTrue();
    expect(modal.textContent).toContain('0 de 200.000 caracteres');
    const textarea = modal.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'SKU;Nombre\nA1;Camisa';
    textarea.dispatchEvent(new Event('input'));
    await render();
    expect(modal.textContent).toContain('20 de 200.000 caracteres');
    // P7: the visible counter is not a live region; only passing the limit is announced.
    expect(modal.querySelectorAll('[aria-live]').length).toBe(1);
    expect(modal.querySelector('[aria-live]')!.textContent!.trim()).toBe('');
    expect(add.disabled).toBeFalse();
    add.click();
    const create = await next({ method: 'POST', url: BASE });
    expect(create.request.body).toEqual({});
    create.flush(ok(importRunViewFixture()));
    const upload = await next({ method: 'POST', url: `${BASE}/imp_test_1/sources` });
    const file = (upload.request.body as FormData).get('file') as File;
    expect(file.name).toBe('texto-pegado-1.txt');
    expect(await file.text()).toBe('SKU;Nombre\nA1;Camisa');
    upload.flush(ok({ source_id: 1 }));
    (await next({ method: 'GET', url: `${BASE}/imp_test_1` })).flush(
      ok(importRunViewFixture({ sources: [importSourceFixture({ file_name: 'texto-pegado-1.txt', format: 'text' })] })),
    );
    (await next(`${BASE}/imp_test_1/analyze`)).flush(ok({ revision: 2, status: 'analyzing' }));
    (await next({ method: 'GET', url: `${BASE}/imp_test_1` })).flush(ok(importRunViewFixture({ status: 'analyzing' })));
  });

  it('Ctrl+V de una captura: dice que todavía no leemos fotos y no crea la importación', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    const data = new DataTransfer();
    data.items.add(photo('captura.png'));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    await render();
    expect(step().textContent).toContain('Todavía no leemos fotos. Expórtalo a Excel o CSV y súbelo');
    expect(http.match({ method: 'POST', url: BASE }).length).toBe(0);
  });

  it('estado inicial: los ejemplos que se leen hoy y «¿Vienes de otro sistema?» sin acciones dentro', async () => {
    await harness.navigateByUrl('/admin/settings/imports/new');
    await render();
    expect(step().querySelector('h1')!.textContent?.trim()).toBe('Trae tus datos');
    for (const example of ['Tu lista de productos en Excel', 'La exportación de tu sistema anterior']) {
      expect(step().textContent).toContain(example);
    }
    const bring = step().querySelector('[aria-labelledby="import-bring-title"]')!;
    for (const module of ['Productos', 'Clientes', 'Proveedores']) expect(bring.textContent).toContain(module);
    const card = step().querySelector('app-expandable-card')!;
    expect(card.textContent).toContain('¿Vienes de otro sistema?');
    expect(card.querySelector('[slot=actions]')).toBeNull();
  });
});

import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import { InputsearchComponent } from '../../../../../../../shared/components/inputsearch/inputsearch.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORTS_ROUTES } from '../../imports.routes';
import type { ImportArchiveListEntry, ImportArchiveRow, ImportArchiveSet } from '../../services/archive.api';
import { ImportProgressSse } from '../../services/import-progress.sse';
import { importReviewProviders, onImportScreen } from '../run/review/review.testing';
import { ImportArchiveFilterModalComponent } from './archive-filter-modal.component';
import { ImportArchivePageComponent } from './archive-page.component';

const BASE = `${environment.apiUrl}/store/imports/archive`;
const EXPORT_ID = 'a'.repeat(40);
const CHANGED = 'El estado de estas filas cambió mientras armábamos el archivo. Pídelo de nuevo en unos minutos.';

const kind = (over: Record<string, unknown> = {}) => ({
  kind: 'historical_sales',
  label: 'Ventas históricas',
  total: 24905,
  sets: 1,
  locked_sets: 0,
  missing_permissions: [],
  ...over,
});

const entry = (over: Partial<ImportArchiveListEntry> = {}): ImportArchiveListEntry => ({
  archive_id: 7,
  row_number: 12,
  entry_date: '2023-11-12',
  document_number: 'FV-10482',
  total: '186000',
  state: 'archive_only',
  provisional: false,
  state_text: 'Solo consulta',
  reason: 'historical_sales',
  detail: 'Ventas históricas: se guarda solo para consulta.',
  entity: null,
  entity_id: null,
  third_party: 'Laura Gómez',
  source_state: 'Pagada',
  content_note: null,
  ...over,
});

const set = (over: Partial<ImportArchiveSet> = {}): ImportArchiveSet => ({
  id: 7,
  kind: 'historical_sales',
  label: 'Ventas históricas',
  name: 'Ventas 2023',
  source_system: 'siigo',
  row_count: 24905,
  status: 'complete',
  period: { from: '2022-02-01', to: '2023-12-30' },
  import: { public_id: 'run-9', number: 9, completed_at: null },
  original: { source_id: 3, file_name: 'ventas.xlsx', available: true },
  missing_permissions: [],
  can_import: false,
  ...over,
});

const row = (over: Partial<ImportArchiveRow> = {}): ImportArchiveRow => ({
  ...entry(),
  page: null,
  columns: [
    { name: 'Factura', value: 'FV-10482' },
    { name: 'Vendedor', value: 'Ana' },
    { name: 'Nota', value: '' },
  ],
  original: { public_id: 'run-9', source_id: 3, file_name: 'ventas.xlsx', available: true },
  ...over,
});

const settle = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Como dueño de un negocio que se cambió a Vendix, en Configuración →
 * Importación inteligente → «Datos del sistema anterior», quiero buscar una
 * venta por número, cliente o fecha y ver todas sus columnas, para responderle
 * a un cliente o a mi contador sin volver a pagar el otro programa.
 */
describe('Datos del sistema anterior (u6-05, §18.5)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];

  beforeEach(async () => {
    permissions = ['store:imports:use', 'store:imports:archive:read', 'store:imports:archive:export'];
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/settings/imports', children: IMPORTS_ROUTES }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        ...importReviewProviders(() => permissions),
        { provide: ToastService, useValue: toast },
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    // The documents of a row or of a file have their own spec (`erasure/`).
    http.match((req) => req.url.endsWith('/attachments'));
    http.verify({ ignoreCancelled: true });
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const text = (node: ParentNode | null = root()): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const byId = (id: string): HTMLElement | null => root().querySelector(`[data-testid="${id}"]`);
  const button = (name: string, scope: ParentNode = root()): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === name || text(b) === name);
  const page = (): ImportArchivePageComponent =>
    harness.fixture.debugElement.query(By.directive(ImportArchivePageComponent)).componentInstance;
  const modal = (): HTMLElement => root().querySelector<HTMLElement>('[role="dialog"]')!;
  const painted = async (): Promise<void> => {
    await settle();
    harness.detectChanges();
  };
  const flush = async (request: TestRequest, data: unknown, meta?: unknown): Promise<void> => {
    request.flush({ success: true, data, meta });
    await painted();
  };
  const refuse = async (
    request: TestRequest,
    status: number,
    message: string,
    { code = 'IMPORT_RUN_STATE_CONFLICT', details }: { code?: string; details?: unknown } = {},
  ): Promise<void> => {
    const body = { success: false, error_code: code, message, details };
    request.flush(request.request.responseType === 'blob' ? new Blob([JSON.stringify(body)]) : body, { status, statusText: 'x' });
    // The body of a download is read apart.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await painted();
  };
  const giveFile = async (request: TestRequest): Promise<void> => {
    request.flush(new Blob(['x']));
    await painted();
  };
  const searchRequest = (of = 'historical_sales'): TestRequest => http.expectOne(`${BASE}/kinds/${of}/entries`);
  const setsRequest = (): TestRequest => http.expectOne((req) => req.url === BASE);
  const answer = (rows: ImportArchiveListEntry[], meta: Record<string, unknown> = {}, of?: string): Promise<void> =>
    flush(searchRequest(of), rows, { next_cursor: null, total: rows.length, locked_sets: 0, ...meta });
  /** The search on its way carries exactly `body`. */
  const answerTo = async (body: unknown, rows: ImportArchiveListEntry[], meta: Record<string, unknown> = {}, of?: string): Promise<void> => {
    const request = searchRequest(of);
    expect(request.request.body).toEqual(body);
    await flush(request, rows, { next_cursor: null, total: rows.length, locked_sets: 0, ...meta });
  };
  const open = async (rows = [entry()], meta: Record<string, unknown> = {}, sets = [set()], kinds = [kind()]): Promise<void> => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await flush(http.expectOne(`${BASE}/kinds`), kinds);
    await flush(setsRequest(), sets, { total: sets.length });
    await answer(rows, meta);
  };
  const type = async (typed: string): Promise<void> => {
    const box = harness.fixture.debugElement.query(By.directive(InputsearchComponent)).componentInstance as InputsearchComponent;
    box.searchChange.emit(typed);
    await painted();
  };
  const files = async (above: string[][] = []): Promise<void> => {
    button('Descargar')!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/7`), { ...set(), above });
  };
  const exported = (over: Record<string, unknown> = {}) => ({
    export_id: EXPORT_ID,
    archive_id: 7,
    status: 'ready',
    rows_done: 1,
    rows: 1,
    file_name: 'Ventas.xlsx',
    made_at: '2026-12-29T12:40:00.000Z',
    expires_at: null,
    message: null,
    ...over,
  });

  it('abre el primer tipo: sus totales, cuántas hay, «Solo consulta» y las filas con lo que decía el sistema anterior', async () => {
    await open([entry(), entry({ row_number: 13, document_number: null, source_state: 'Devuelta' })], { total: 24905 }, undefined, [
      kind(),
      kind({ kind: 'quotes', label: 'Cotizaciones', total: 640 }),
    ]);
    expect(root().querySelector('[data-testid="header-title"]')!.textContent!.trim()).toBe('Datos del sistema anterior');
    expect(text(byId('header-note'))).toBe('Solo consulta');
    expect(root().querySelectorAll('h1').length).toBe(1);
    const kinds = Array.from(root().querySelectorAll('[data-kind]'));
    expect(kinds.map((node) => text(node))).toEqual(['Ventas 24.905', 'Cotizaciones 640']);
    expect(kinds[0].getAttribute('aria-current')).toBe('true');
    expect(text(byId('archive-count'))).toBe('24.905 ventas');
    for (const shown of ['12 nov. 2023', 'FV-10482', 'Laura Gómez', '$186.000', 'Pagada', 'Fila 13', 'Devuelta']) expect(text()).toContain(shown);
    expect(text()).toContain('No suma en tus reportes ni en la DIAN');
    expect(text()).toContain('2022 a 2023');
  });

  it('una venta por su número y por su cliente en tres toques, y lo buscado va en el cuerpo y nunca en la dirección', async () => {
    await open();
    await type('FV-10482');
    let request = searchRequest();
    expect([request.request.method, request.request.body]).toEqual(['POST', { number: 'FV-10482' }]);
    await flush(request, [entry()], { next_cursor: null, total: 1, locked_sets: 0 });
    expect(text(byId('archive-count'))).toBe('1 venta encontrada');

    await type('Laura Gómez');
    request = searchRequest();
    expect(request.request.body).toEqual({ name: 'Laura Gómez' });
    expect(request.request.urlWithParams).not.toMatch(/laura/i);
    await flush(request, [entry()], { next_cursor: null, total: 1, locked_sets: 0 });
    expect(router.url).toBe('/admin/settings/imports/archive');
    expect(location.href).not.toMatch(/laura/i);

    button('Ver FV-10482')!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/7/entries/12`), row());
    expect(text(modal())).toContain('Ana');
  });

  it('un documento: si no es el número de nada, se busca solo como documento', async () => {
    await open();
    await type('52.123.456');
    let request = searchRequest();
    expect(request.request.body).toEqual({ number: '52.123.456' });
    await flush(request, [], { next_cursor: null, total: 0, locked_sets: 0 });
    request = searchRequest();
    expect(request.request.body).toEqual({ document: '52.123.456' });
    await flush(request, [entry()], { next_cursor: null, total: 1, locked_sets: 0 });
    expect(text(byId('archive-count'))).toBe('1 venta encontrada');
  });

  it('un número sin resultado lo dice y sugiere cliente, documento, fecha o total', async () => {
    await open();
    await type('FV-1');
    await answer([]);
    expect(text()).toContain('No encontramos nada con esa búsqueda');
    expect(text()).toContain('Ningún registro tiene ese número. Busca por el nombre del cliente, su documento, la fecha o el total: algunos archivos no traen número.');
    button('Limpiar filtros')!.click();
    await painted();
    await answerTo({}, [entry()]);
  });

  it('sin un número que buscar en los archivos no dice que ningún registro lo tiene (QUI-1471, r20)', async () => {
    await open();
    await type('FV-1');
    await answer([], { without_number: 'all' });
    expect(text()).toContain('no reconocimos una columna con el número, así que aquí no se puede buscar por él');
    expect(text()).not.toContain('Ningún registro tiene ese número');
    await type('FV-2');
    await answer([], { without_number: 'some' });
    expect(text()).toContain('en algunos de tus archivos no reconocimos una columna con el número');
    await type('FV-3');
    await answer([]);
    expect(text()).toContain('Ningún registro tiene ese número');
  });

  it('un nombre sin resultado: se lee el aviso del servidor y se sugiere el número o el documento', async () => {
    await open();
    await type('Laur');
    await answer([], { notice: 'No encontramos ese nombre. Se busca por palabras completas.' });
    expect(text(byId('archive-notice'))).toContain('Se busca por palabras completas');
    expect(text()).toContain('Prueba con el número o el documento');
  });

  it('lo que el servidor no puede buscar se dice con sus palabras; una caída deja reintentar', async () => {
    await open();
    await type('L');
    await refuse(searchRequest(), 400, 'Escribe al menos una palabra completa del nombre.');
    expect(text(byId('archive-notice'))).toContain('Escribe al menos una palabra completa del nombre.');

    await type('Laura');
    await refuse(searchRequest(), 500, 'boom');
    expect(text()).toContain('No pudimos buscar; intenta de nuevo');
    expect(text()).not.toContain('boom');
    button('Reintentar')!.click();
    await painted();
    await answer([entry()]);
    expect(text()).toContain('FV-10482');
  });

  it('una fila provisional se lee con su texto y nunca con su código; el aviso va encima de la lista', async () => {
    const notice = 'Estamos actualizando el estado de estas filas: a esta búsqueda le pueden faltar o sobrar resultados.';
    await open([entry({ state: 'loaded', provisional: true, state_text: 'Actualizando', source_state: null, detail: 'Estamos actualizando lo que pasó con esta fila.' })], {
      notice,
    });
    expect(text()).toContain('Actualizando');
    expect(text()).not.toMatch(/loaded|archive_only|historical_sales/);
    const list = root().querySelector('app-responsive-data-view')!;
    expect(text(byId('archive-notice'))).toContain(notice);
    expect(byId('archive-notice')!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('una fila que no se cargó muestra su motivo en la lista y en su detalle', async () => {
    const detail = 'Tenía un error y no se cargó.';
    await open([entry({ reason: 'price_invalid', detail, source_state: null })]);
    expect(text(root().querySelector('app-responsive-data-view'))).toContain(detail);
    button('Ver FV-10482')!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/7/entries/12`), row({ reason: 'price_invalid', detail }));
    expect(text(byId('row-detail'))).toBe(detail);
  });

  it('el detalle trae todas las columnas como venían; si se cargó, enlaza a su registro y si se deshizo, no', async () => {
    await open();
    const show = async (over: Partial<ImportArchiveRow>) => {
      button('Ver FV-10482')!.click();
      await painted();
      await flush(http.expectOne(`${BASE}/7/entries/12`), row(over));
    };
    await show({ state: 'loaded', state_text: 'Cargada', detail: 'Se creó.', entity: 'customers', entity_id: 41 });
    expect(Array.from(modal().querySelectorAll('dl > div')).map((node) => [text(node.querySelector('dt')), text(node.querySelector('dd'))])).toEqual([
      ['Factura', 'FV-10482'],
      ['Vendedor', 'Ana'],
      ['Nota', '—'],
    ]);
    expect(byId('row-record')!.getAttribute('href')).toBe('/admin/customers/41');
    expect(modal().querySelectorAll('input, textarea, select, [contenteditable]').length).toBe(0);
    button('Cerrar', modal())!.click();
    await painted();
    await show({ state: 'reverted', state_text: 'Carga deshecha', entity: 'customers', entity_id: 41 });
    expect(text(byId('row-state'))).toBe('Carga deshecha');
    expect(byId('row-record')).toBeNull();
  });

  it('si la fila no abre, se lee por qué y se puede reintentar', async () => {
    await open();
    button('Ver FV-10482')!.click();
    await painted();
    await refuse(http.expectOne(`${BASE}/7/entries/12`), 404, 'No encontramos el contenido de estas filas. Ya avisamos a soporte.');
    expect(text(modal())).toContain('Ya avisamos a soporte');
    button('Reintentar', modal())!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/7/entries/12`), row());
    expect(text(modal())).toContain('Vendedor');
  });

  it('filtrar por fechas, total y lo que pasó; un rango al revés no se envía, y el botón dice el periodo', async () => {
    await open();
    button('Filtrar. Fechas: 2022 a 2023')!.click();
    await painted();
    const panel = harness.fixture.debugElement.query(By.directive(ImportArchiveFilterModalComponent)).componentInstance as ImportArchiveFilterModalComponent;
    panel.from.set('2023-12-31');
    panel.to.set('2023-01-01');
    button('Aplicar', modal())!.click();
    await painted();
    expect(text(modal())).toContain('La fecha «Desde» es posterior a «Hasta»');
    panel.from.set('2023-01-01');
    panel.to.set('2023-12-31');
    panel.min.set(200);
    panel.max.set(100);
    button('Aplicar', modal())!.click();
    await painted();
    expect(text(modal())).toContain('El total mínimo es mayor que el máximo');
    panel.max.set(300);
    panel.state.set('archive_only');
    button('Aplicar', modal())!.click();
    await painted();
    const filter = { date_from: '2023-01-01', date_to: '2023-12-31', total_min: 200, total_max: 300, state: 'archive_only' };
    await answerTo(filter, [entry()]);
    expect(button('Filtrar. Fechas: 2023')).toBeDefined();

    await type('Laura');
    await answerTo({ ...filter, name: 'Laura' }, [entry()]);
    button('Quitar filtros')!.click();
    await painted();
    await answerTo({ name: 'Laura' }, [entry()]);
  });

  it('otro tipo conserva la búsqueda; «Ver más» sigue donde iba', async () => {
    await open(undefined, undefined, undefined, [kind(), kind({ kind: 'payments_history', label: 'Recibos y pagos anteriores', total: 2 })]);
    await type('Laura');
    await answer([entry()]);
    root().querySelector<HTMLButtonElement>('[data-kind="payments_history"]')!.click();
    await painted();
    await flush(setsRequest(), [], { total: 0 });
    await answerTo({ name: 'Laura' }, [entry({ document_number: 'RC-1' })], { next_cursor: 'c1', total: 2 }, 'payments_history');
    expect(text(byId('archive-count'))).toBe('2 pagos encontrados');
    button('Ver más')!.click();
    await painted();
    const more = searchRequest('payments_history');
    expect(more.request.body).toEqual({ name: 'Laura', cursor: 'c1' });
    await flush(more, [entry({ row_number: 13, document_number: 'RC-2' })], { next_cursor: null, locked_sets: 0 });
    expect(page().items().map((item) => item.title)).toEqual(['RC-1', 'RC-2']);
    expect(button('Ver más')).toBeUndefined();
    expect(text(byId('archive-count'))).toBe('2 pagos encontrados');
  });

  it('un tipo que pide el permiso de Nómina se ve con candado y no pide sus filas', async () => {
    const locked = kind({ kind: 'payroll_history', label: 'Nómina liquidada', total: 0, sets: 0, locked_sets: 2, missing_permissions: ['store:payroll:runs:read'] });
    await open(undefined, undefined, undefined, [locked, kind()]);
    root().querySelector<HTMLButtonElement>('[data-kind="payroll_history"]')!.click();
    await painted();
    expect(text()).toContain('No tienes permiso para ver estos datos');
    expect(text()).not.toMatch(/store:payroll/);
  });

  it('sin nada guardado explica qué llega aquí', async () => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await flush(http.expectOne(`${BASE}/kinds`), []);
    expect(text()).toContain('Aquí verás los datos de tu sistema anterior');
    expect(text()).toContain('Cuando importes un archivo, guardamos aquí sus filas');
    expect(button('Nueva importación')).toBeDefined();
  });

  it('si las filas de una importación todavía no están guardadas, lo dice en vez de parecer vacía (QUI-1471)', async () => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await flush(http.expectOne(`${BASE}/kinds`), [], { unsaved: { state: 'saving', import_number: 12 } });
    expect(text()).toContain('Estamos guardando tus datos anteriores');
    expect(text()).toContain('importación #12');
    expect(text()).not.toContain('Aquí verás los datos de tu sistema anterior');

    button('Volver a revisar')!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/kinds`), [], { unsaved: { state: 'failed', import_number: 12 } });
    expect(text()).toContain('Todavía no pudimos guardar tus datos anteriores');
    expect(text()).toContain('nuestro equipo ya recibió el aviso');

    button('Volver a revisar')!.click();
    await painted();
    await flush(http.expectOne(`${BASE}/kinds`), [kind()], { unsaved: { state: 'failed', import_number: 12 } });
    await flush(setsRequest(), [set()], { total: 1 });
    await answer([entry()]);
    expect(text(byId('archive-unsaved'))).toContain('importación #12');
    expect(byId('archive-count')).not.toBeNull();
  });

  it('si nadie pudo leer el archivo, no promete que llegará: pide subirlo de nuevo (QUI-1471)', async () => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await flush(http.expectOne(`${BASE}/kinds`), [], { unsaved: { state: 'lost', import_number: 12 } });
    expect(text()).toContain('No pudimos leer uno de tus archivos');
    expect(text()).toContain('Sube el archivo de nuevo');
    expect(text()).not.toContain('todavía');
  });

  it('sin permiso se lee el motivo del servidor', async () => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await refuse(http.expectOne(`${BASE}/kinds`), 403, 'No tienes permiso para consultar estos datos.');
    expect(text()).toContain('No tienes permiso para consultar estos datos.');
  });

  it('«Descargar» lista los archivos con su sistema, fechas, filas e importación, y lo que la hoja traía encima de la tabla', async () => {
    await open();
    await files([['Ferretería Sol SAS'], ['Ventas de 2023', '', 'Sede Norte']]);
    expect(text(modal())).toContain('Ventas 2023');
    expect(text(modal())).toContain('Sistema: Siigo · Fechas: 1 feb. 2022 a 30 dic. 2023 · Filas: 24.905 · Importación #9');
    expect(Array.from(byId('set-above')!.querySelectorAll('p')).map((p) => text(p))).toEqual([
      'Encima de la tabla decía',
      'Ferretería Sol SAS',
      'Ventas de 2023 · Sede Norte',
    ]);
  });

  it('el Excel se pide con lo buscado, se sigue hasta que está y dice cuándo se armó', async () => {
    await open();
    await type('FV-10482');
    await answer([entry()]);
    await files();
    expect(text(modal())).toContain('El Excel trae solo lo que buscaste');
    button('Descargar Ventas 2023 en Excel', modal())!.click();
    const request = http.expectOne(`${BASE}/7/export`);
    expect(request.request.body).toEqual({ number: 'FV-10482' });
    await flush(request, exported({ status: 'queued', rows_done: 0, made_at: null }));
    expect(text(byId('export-making'))).toBe('Estamos armando el archivo');
    await new Promise((resolve) => setTimeout(resolve, 2_050));
    await flush(http.expectOne(`${BASE}/exports/${EXPORT_ID}`), exported());
    // 7:40 a. m. in Bogotá.
    expect(text(byId('export-made'))).toMatch(/^Tu Excel está listo\. Se armó el 29\/12\/2026 0?7:40/);

    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    button('Bajar el Excel', modal())!.click();
    await giveFile(http.expectOne(`${BASE}/exports/${EXPORT_ID}/file`));
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('si después se deshizo la importación, no se descarga: se lee el motivo y al pedirlo otra vez se arma uno nuevo', async () => {
    await open();
    await files();
    button('Descargar Ventas 2023 en Excel', modal())!.click();
    await flush(http.expectOne(`${BASE}/7/export`), exported());
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    button('Bajar el Excel', modal())!.click();
    await refuse(http.expectOne(`${BASE}/exports/${EXPORT_ID}/file`), 409, CHANGED);
    expect(click).not.toHaveBeenCalled();
    expect(text(byId('export-problem'))).toBe(CHANGED);
    expect(byId('export-made')).toBeNull();
    button('Pedirlo otra vez', modal())!.click();
    await flush(http.expectOne(`${BASE}/7/export`), exported({ made_at: '2026-12-29T13:05:00.000Z' }));
    expect(text(byId('export-made'))).toContain('8:05');
    expect(byId('export-problem')).toBeNull();
  });

  it('si no se puede armar (409) o el trabajo falla, se lee el motivo del servidor', async () => {
    await open();
    await files();
    button('Descargar Ventas 2023 en Excel', modal())!.click();
    await refuse(http.expectOne(`${BASE}/7/export`), 409, 'Ya hay 3 descargas en curso en esta tienda.');
    expect(text(byId('export-problem'))).toBe('Ya hay 3 descargas en curso en esta tienda.');
    button('Pedirlo otra vez', modal())!.click();
    await flush(http.expectOne(`${BASE}/7/export`), exported({ status: 'failed', made_at: null, message: CHANGED }));
    expect(text(byId('export-problem'))).toBe(CHANGED);
  });

  it('sin permiso de Excel lo dice y deja el archivo original; si ya no está o falla, dice por qué', async () => {
    permissions = ['store:imports:archive:read'];
    await open();
    await files();
    expect(text(modal())).toContain('Para descargar en Excel necesitas un permiso');
    expect(button('Descargar Ventas 2023 en Excel', modal())).toBeUndefined();
    const original = `${environment.apiUrl}/store/imports/run-9/sources/3/original`;
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    button('Descargar archivo original: ventas.xlsx', modal())!.click();
    await giveFile(http.expectOne(original));
    expect(click).toHaveBeenCalledTimes(1);
    button('Descargar archivo original: ventas.xlsx', modal())!.click();
    await refuse(http.expectOne(original), 409, 'Este archivo se está borrando.');
    expect(text(modal())).toContain('Este archivo se está borrando.');
  });

  it('los archivos que no cargan se pueden reintentar, y el que ya no tiene original lo dice', async () => {
    await harness.navigateByUrl('/admin/settings/imports/archive');
    await flush(http.expectOne(`${BASE}/kinds`), [kind()]);
    setsRequest().flush({}, { status: 500, statusText: 'x' });
    await answer([entry()]);
    button('Descargar')!.click();
    await painted();
    expect(text(modal())).toContain('No pudimos cargar los archivos');
    button('Reintentar', modal())!.click();
    await painted();
    const gone = set({ original: { source_id: 3, file_name: 'ventas.xlsx', available: false } });
    await flush(setsRequest(), [gone, set({ id: 8, name: 'Ventas 2022' })], { total: 2 });
    // With several, the person chooses which one.
    http.expectNone(`${BASE}/7`);
    const toggle = modal().querySelector<HTMLButtonElement>('[aria-controls="archive-set-7"]')!;
    toggle.click();
    await painted();
    await flush(http.expectOne(`${BASE}/7`), { ...gone, above: [] });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(byId('set-above')).toBeNull();
    expect(text(modal())).toContain('Su archivo original ya no está guardado');
  });

  /** What the person does: writes in the box and waits for it to look. */
  const write = async (typed: string): Promise<void> => {
    const box = root().querySelector<HTMLInputElement>('app-inputsearch input')!;
    box.focus();
    box.value = typed;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 550));
    await painted();
    box.blur();
  };
  const written = (): string => root().querySelector<HTMLInputElement>('app-inputsearch input')!.value;
  const canDownload = (): boolean => !button('Descargar')!.disabled;
  const filterBy = async (from: string, to: string): Promise<void> => {
    page().applyFilters({ date_from: from, date_to: to });
    await painted();
    await answer([entry()]);
  };

  describe('lo que faltaba de la búsqueda (u6-16)', () => {
    it('buscar «Laura», limpiar filtros y buscar «Laura» otra vez vuelve a buscar', async () => {
      await open();
      await write('Laura');
      await answerTo({ name: 'Laura' }, []);
      button('Limpiar filtros')!.click();
      await painted();
      expect(written()).toBe('');
      await answerTo({}, [entry()]);
      // The box says it is empty: that is not another search.
      await new Promise((resolve) => setTimeout(resolve, 550));
      http.expectNone(`${BASE}/kinds/historical_sales/entries`);
      await write('Laura');
      await answerTo({ name: 'Laura' }, [entry()]);
      expect(text(byId('archive-count'))).toBe('1 venta encontrada');
    });

    it('«2023» trae la factura 2023, dice que se buscó por número y deja ver las del año', async () => {
      await open();
      expect(text(byId('archive-read-as'))).toBe('');
      await type('2023');
      await answerTo({ number: '2023' }, [entry()]);
      expect(text(byId('archive-read-as'))).toBe('Buscamos «2023» por número');
      button('Buscar por año')!.click();
      await painted();
      await answerTo({ date_from: '2023-01-01', date_to: '2023-12-31' }, [entry(), entry({ row_number: 13 })]);
      expect(text(byId('archive-read-as'))).toBe('Buscamos «2023» por año');
      expect(button('Buscar por número')).toBeDefined();
      // Another search starts again by the first meaning.
      await type('52123456');
      await answerTo({ number: '52123456' }, []);
      await answerTo({ document: '52123456' }, []);
      expect(text(byId('archive-read-as'))).toBe('Buscamos «52123456» por número y documento');
      expect(button('Buscar por año')).toBeUndefined();
    });

    it('con «Filtrar» en 2024, escribir «2023» no trae filas de 2023 y dice por qué', async () => {
      await open();
      await filterBy('2024-01-01', '2024-12-31');
      await type('2023');
      await answerTo({ number: '2023', date_from: '2024-01-01', date_to: '2024-12-31' }, []);
      http.expectNone(`${BASE}/kinds/historical_sales/entries`);
      expect(button('Filtrar. Fechas: 2024')).toBeDefined();
      expect(text(byId('archive-notice'))).toBe('Buscaste 2023 y en «Filtrar» elegiste «2024»: ninguna fecha cumple las dos. Cambia una de las dos.');

      // Only a date, outside: nothing is asked, and everything is not offered.
      await type('15/04/2023');
      http.expectNone(`${BASE}/kinds/historical_sales/entries`);
      expect(text(byId('archive-notice'))).toContain('Buscaste 15/04/2023');
      expect(canDownload()).toBeFalse();

      await type('15/04/2024');
      await answerTo({ date_from: '2024-04-15', date_to: '2024-04-15' }, [entry()]);
      expect(canDownload()).toBeTrue();
    });

    it('«Descargar» no ofrece todo mientras busca, si falló ni si el servidor no pudo buscar', async () => {
      await open();
      expect(canDownload()).toBeTrue();
      await type('L');
      expect(canDownload()).withContext('buscando').toBeFalse();
      await refuse(searchRequest(), 400, 'Escribe al menos una palabra completa del nombre.');
      expect(canDownload()).withContext('rechazada').toBeFalse();
      button('Descargar')!.click();
      await painted();
      expect(modal()).toBeNull();
      await type('Laura');
      await refuse(searchRequest(), 500, 'boom');
      expect(canDownload()).withContext('caída').toBeFalse();
      button('Reintentar')!.click();
      await painted();
      await answer([entry()]);
      expect(canDownload()).toBeTrue();
    });

    it('«Tienda 24» sin resultado: se lee que el nombre se busca por palabras completas', async () => {
      await open();
      await type('Tienda 24');
      await answerTo({ number: 'Tienda 24' }, []);
      await answerTo({ name: 'Tienda 24' }, [], { notice: 'No encontramos ese nombre. Se busca por palabras completas.' });
      expect(text(byId('archive-notice'))).toBe('No encontramos ese nombre. Se busca por palabras completas.');
      expect(text()).not.toContain('Ningún registro tiene ese número');
    });

    it('quien escribió un documento lee la sugerencia de documento; «FV-10482», la de número', async () => {
      await open();
      await type('52.123.456');
      await answer([]);
      await answerTo({ document: '52.123.456' }, []);
      expect(text()).toContain('Escribe el documento completo');
      expect(text()).not.toContain('Ningún registro tiene ese número');
      await type('FV-10482');
      await answer([]);
      await answer([]);
      expect(text()).toContain('Ningún registro tiene ese número');
    });

    it('un 503 nuestro se lee con sus palabras; otro 503, con las de la pantalla', async () => {
      const why = 'Algo falló de nuestro lado; intenta de nuevo en unos minutos.';
      await open();
      await type('Laura');
      await refuse(searchRequest(), 503, why, { code: 'IMPORT_INFRA_UNAVAILABLE' });
      expect(text()).toContain(why);
      await type('Ana');
      await refuse(searchRequest(), 503, 'upstream', { code: 'OTHER' });
      expect(text()).toContain('No pudimos buscar; intenta de nuevo');
      expect(text()).not.toContain('upstream');
    });

    it('una fila que ajustó existencias abre su ajuste, no un producto con ese número', async () => {
      await open();
      button('Ver FV-10482')!.click();
      await painted();
      await flush(http.expectOne(`${BASE}/7/entries/12`), row({ state: 'loaded', state_text: 'Cargada', entity: 'inventory_adjustments', entity_id: 91 }));
      expect(text(byId('row-record'))).toBe('Ver el ajuste en Vendix');
      expect(byId('row-record')!.getAttribute('href')).toBe('/admin/inventory/adjustments?adjustmentId=91');
    });

    it('el filtro ofrece «Dato eliminado», y en Compras todo dice proveedor', async () => {
      await open(undefined, undefined, undefined, [kind(), kind({ kind: 'purchases_history', label: 'Compras anteriores' })]);
      button('Filtrar. Fechas: 2022 a 2023')!.click();
      await painted();
      const panel = harness.fixture.debugElement.query(By.directive(ImportArchiveFilterModalComponent)).componentInstance as ImportArchiveFilterModalComponent;
      expect(panel.states.map((option) => option.label)).toContain('Dato eliminado');
      panel.state.set('erased');
      button('Aplicar', modal())!.click();
      await painted();
      await answerTo({ state: 'erased' }, []);
      button('Quitar filtros')!.click();
      await painted();
      await answer([entry()]);

      const box = (): HTMLInputElement => root().querySelector('app-inputsearch input')!;
      expect(box().placeholder).toContain('cliente');
      root().querySelector<HTMLButtonElement>('[data-kind="purchases_history"]')!.click();
      await painted();
      await flush(setsRequest(), [], { total: 0 });
      await answer([entry()], {}, 'purchases_history');
      expect(box().placeholder).toBe('Número, proveedor, documento o fecha');
      expect(box().getAttribute('aria-label')).toBe('Buscar en Compras: número, proveedor, documento o fecha');
      await type('FV-1');
      await answer([], {}, 'purchases_history');
      expect(text()).toContain('Busca por el nombre del proveedor');
      expect(text()).not.toContain('cliente');
    });
  });

  /**
   * Como dueño que en enero importó un libro cuando Vendix aún no cargaba
   * empleados, quiero pulsar «Importar ahora» en su hoja de Empleados y llegar
   * a revisarla, sin buscar ni subir otra vez el archivo.
   */
  describe('«Importar ahora» (u6-16, §18.2)', () => {
    const employees = kind({ kind: 'employees', label: 'Empleados', total: 3 });
    const sheet = (over: Partial<ImportArchiveSet> = {}) => set({ kind: 'employees', label: 'Empleados', name: 'Empleados', can_import: true, ...over });
    const show = async (sets = [sheet()]): Promise<void> => {
      await harness.navigateByUrl('/admin/settings/imports/archive');
      await flush(http.expectOne(`${BASE}/kinds`), [employees]);
      await flush(setsRequest(), sets, { total: sets.length });
      await answer([entry()], {}, 'employees');
    };
    const importRequest = (): TestRequest => http.expectOne(`${BASE}/7/import`);

    it('sobre la lista: un toque crea la importación y abre su pantalla, sin subir nada', async () => {
      const go = spyOn(router, 'navigate').and.resolveTo(true);
      await show();
      expect(text(byId('archive-importable'))).toContain('Empleados · Importación #9');
      const now = button('Importar ahora: Empleados')!;
      now.click();
      await painted();
      expect(now.disabled).toBeTrue();
      now.click();
      const request = importRequest();
      expect([request.request.method, request.request.body]).toEqual(['POST', {}]);
      await flush(request, { public_id: 'run-20', status: 'analyzing' });
      expect(go).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-20']);
    });

    it('si ya se importó, lo dice con su enlace y deja hacerlo otra vez', async () => {
      const go = spyOn(router, 'navigate').and.resolveTo(true);
      await show();
      button('Importar ahora: Empleados')!.click();
      await refuse(importRequest(), 409, '«Empleados» de este archivo ya se importó en la importación #12.', {
        details: { reason: 'already_imported', run_public_id: 'run-12', run_number: 12 },
      });
      expect(go).not.toHaveBeenCalled();
      expect(text(byId('import-now-problem'))).toContain('ya se importó en la importación #12');
      expect(byId('import-now-problem')!.querySelector('a')!.getAttribute('href')).toBe('/admin/settings/imports/run-12');
      button('Importar otra vez: Empleados')!.click();
      const again = importRequest();
      expect(again.request.body).toEqual({ again: true });
      await flush(again, { public_id: 'run-21', status: 'analyzing' });
      expect(go).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-21']);
    });

    it('si el mismo archivo está abierto en otra, enlaza a esa y no ofrece hacerlo otra vez; una caída deja reintentar', async () => {
      await show();
      button('Importar ahora: Empleados')!.click();
      await refuse(importRequest(), 409, 'Ese archivo ya está en otra importación abierta.', {
        details: { reason: 'duplicate_active', run_public_id: 'run-12' },
      });
      expect(text(byId('import-now-problem'))).toBe('Ese archivo ya está en otra importación abierta. Ver esa importación');
      expect(button('Importar otra vez: Empleados')).toBeUndefined();
      button('Importar ahora: Empleados')!.click();
      await refuse(importRequest(), 500, 'boom');
      expect(text(byId('import-now-problem'))).toBe('No pudimos preparar la importación; intenta de nuevo');
      expect(button('Importar ahora: Empleados')!.disabled).toBeFalse();
    });

    it('con muchos archivos ofrece tres y dice dónde están los demás; también en «Descargar»', async () => {
      await show([7, 8, 9, 10, 11].map((id) => sheet({ id, name: `Empleados ${id}` })));
      expect(byId('archive-importable')!.querySelectorAll('li').length).toBe(3);
      expect(text(byId('archive-importable'))).toContain('Hay 2 archivos más en «Descargar».');
      button('Descargar')!.click();
      await painted();
      modal().querySelector<HTMLButtonElement>('[aria-controls="archive-set-11"]')!.click();
      await painted();
      await flush(http.expectOne(`${BASE}/11`), { ...sheet({ id: 11 }), above: [] });
      expect(button('Importar ahora: Empleados 11', modal())).toBeDefined();
    });

    it('lo que sigue siendo solo de consulta no lo ofrece', async () => {
      await open();
      expect(byId('archive-importable')).toBeNull();
    });

    it('sin permiso de importar no aparece', async () => {
      permissions = ['store:imports:archive:read'];
      await show();
      expect(byId('archive-importable')).toBeNull();
      await files();
      expect(button('Importar ahora: Empleados', modal())).toBeUndefined();
    });
  });

  it('nada en la pantalla deja editar, como mucho un botón sólido, y los iconos existen', async () => {
    await open();
    expect(text()).not.toMatch(/\b(editar|eliminar|borrar|guardar)\b/i);
    expect(root().querySelectorAll('app-imports-shell textarea, app-imports-shell [contenteditable]').length).toBe(0);
    const icons = harness.fixture.debugElement.queryAll(By.css('app-icon')).map((node) => node.componentInstance.name());
    for (const name of icons) expect(Object.keys(ICON_REGISTRY)).withContext(name).toContain(name);
    button('Filtrar. Fechas: 2022 a 2023')!.click();
    await painted();
    expect(root().querySelectorAll('.btn-primary, [data-variant="primary"]').length).toBeLessThanOrEqual(1);
  });

  it('al cerrar un diálogo el foco vuelve a lo que lo abrió', async () => {
    await open();
    for (const name of ['Ver FV-10482', 'Filtrar. Fechas: 2022 a 2023', 'Descargar']) {
      const opener = Array.from(root().querySelectorAll('button')).find(
        (b) => b.offsetParent && (b.getAttribute('aria-label') === name || text(b) === name),
      )!;
      opener.focus();
      opener.click();
      await painted();
      http.match((req) => /entries\/12$|archive\/7$/.test(req.url)).forEach((request) => request.flush({ data: { ...row(), above: [] } }));
      await painted();
      expect(modal().contains(document.activeElement)).withContext(name).toBeTrue();
      modal().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await painted();
      expect(modal()).withContext(name).toBeNull();
      expect(document.activeElement).withContext(name).toBe(opener);
    }
  });

  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    it(`a ${width}×${height}: ${width < 768 ? 'tarjetas' : 'tabla'}, sin desbordes, y «Solo consulta» a la vista`, async () => {
      await open([entry(), entry({ row_number: 13, third_party: 'Comercializadora y Distribuidora del Norte de Santander SAS' })], {}, [set()], [
        kind(),
        kind({ kind: 'payments_history', label: 'Recibos y pagos anteriores' }),
        kind({ kind: 'purchases_history', label: 'Compras anteriores' }),
        kind({ kind: 'payroll_history', label: 'Nómina liquidada', total: 0, sets: 0, locked_sets: 1 }),
      ]);
      await onImportScreen(width, height, async () => {
        await painted();
        const seen = (selector: string): boolean => (root().querySelector(selector)?.getBoundingClientRect().height ?? 0) > 0;
        expect(seen('app-item-list')).toBe(width < 768);
        expect(seen('app-table')).toBe(width >= 768);
        const area = root().querySelector<HTMLElement>('app-import-archive-page')!;
        expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);
        // Un texto solo para lectores que se ancla fuera de la página la ensancha.
        for (const hidden of area.querySelectorAll<HTMLElement>('nav .sr-only')) {
          expect(area.contains(hidden.offsetParent)).toBeTrue();
        }
        expect(area.getBoundingClientRect().right).toBeLessThanOrEqual(width);
        const note = byId('header-note')!.getBoundingClientRect();
        const tabs = root().querySelector('app-imports-header nav')!.getBoundingClientRect();
        expect(note.width).toBeGreaterThan(0);
        expect(note.right).toBeLessThanOrEqual(tabs.left);
        const shown = () => Array.from(root().querySelectorAll<HTMLButtonElement>('button[aria-label="Ver FV-10482"]')).find((b) => b.offsetParent);
        // The table draws its rows once they are seen (`@defer (on viewport)`), and the window of the tests may be shorter than this screen.
        root().querySelector(width < 768 ? 'app-item-list' : 'app-table tbody')!.scrollIntoView({ block: 'center' });
        for (let tries = 0; !shown() && tries < 40; tries++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          await painted();
        }
        const opener = shown()!;
        opener.focus();
        expect(document.activeElement).toBe(opener);
      });
    });
  }

  it('«Borrar datos de una persona» y «Eliminar estos datos» solo salen a quien puede borrar (u6-14)', async () => {
    await open();
    expect(button('Borrar datos de una persona')).toBeUndefined();
    button('Descargar')!.click();
    await painted();
    http.expectOne(`${BASE}/7`).flush({ success: true, data: { ...set(), above: [] } });
    await painted();
    expect(button('Eliminar los datos de Ventas 2023', modal())).toBeUndefined();
  });

  it('después de eliminar un archivo la lista se vuelve a pedir (u6-14)', async () => {
    permissions = [...permissions, 'store:imports:archive:delete'];
    await open();
    expect(button('Borrar datos de una persona')).toBeDefined();
    button('Descargar')!.click();
    await painted();
    http.expectOne(`${BASE}/7`).flush({ success: true, data: { ...set(), above: [] } });
    await painted();
    button('Eliminar los datos de Ventas 2023', modal())!.click();
    await painted();
    const typed = byId('delete-set')!.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
    typed.value = 'ELIMINAR';
    typed.dispatchEvent(new Event('input'));
    await painted();
    button('Eliminar datos', modal())!.click();
    const request = http.expectOne((req) => req.method === 'DELETE' && req.url === `${BASE}/7`);
    expect(request.request.body).toEqual({ typed_confirmation: 'ELIMINAR', with_original: false });
    await flush(request, {});
    expect(modal()).toBeNull();
    await flush(http.expectOne(`${BASE}/kinds`), []);
    expect(text()).toContain('Aquí verás los datos de tu sistema anterior');
  });
});

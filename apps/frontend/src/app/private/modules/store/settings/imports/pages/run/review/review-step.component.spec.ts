import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, type TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { type WritableSignal, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NEVER } from 'rxjs';

import { environment } from '../../../../../../../../../environments/environment';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type { ImportDecisionView, ImportStockEntryView } from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_WIDE_SCREEN } from '../../../components/import-table-editor/table-editor-model';
import type { ImportReviewColumns, ImportReviewRow, ImportReviewView } from '../../../services/review.api';
import { ImportProgressSse } from '../../../services/import-progress.sse';
import { ImportRunStore } from '../../../state/import-run.store';
import { importSourceFixture } from '../../../state/import-run.testing';
import { ReviewStepComponent } from './review-step.component';
import {
  importColumnsFixture,
  importCountsFixture,
  importDecisionFixture,
  importRepeatedFixture,
  importReviewFixture,
  importReviewProviders,
  importRowFixture,
  importRowsFixture,
  importTableFixture,
  onImportScreen,
  useImportChoices,
} from './review.testing';

const RUN = `${environment.apiUrl}/store/imports/imp_test_1`;
const ok = <T>(data: T) => ({ success: true, data });

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const stockEntry = (patch: Partial<ImportStockEntryView> = {}): ImportStockEntryView => ({
  applies: true,
  entries_count: 367,
  total: '4200000.00',
  debit_account: { code: 'D-1', name: 'Mercancías' },
  credit_account: { code: 'C-1', name: 'Apertura' },
  without_cost: 0,
  without_location: 0,
  block: null,
  ...patch,
});

/** 0 (negro) a 255 (blanco) de un color ya calculado, pintado para aceptar cualquier formato. */
const brightness = (color: string): number => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return 0.299 * r + 0.587 * g + 0.114 * b;
};

describe('Revisar (u5-03a, §14.4 · §14.5 · §18.4)', () => {
  let fixture: ComponentFixture<ReviewStepComponent>;
  let http: HttpTestingController;
  let store: ImportRunStore;
  let toast: jasmine.SpyObj<ToastService>;
  let wide: WritableSignal<boolean>;
  /** Lo que el servidor de mentira responde a cada lectura. */
  let server: { view: ImportReviewView; rows: Record<string, ImportReviewRow[]>; columns: Record<string, ImportReviewColumns>; failed?: Record<string, { status: number; error: object }> };

  beforeEach(() => {
    wide = signal(true);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'info', 'success', 'warning']);
    TestBed.configureTestingModule({
      imports: [ReviewStepComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ImportRunStore,
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        { provide: ToastService, useValue: toast },
        { provide: IMPORT_WIDE_SCREEN, useFactory: () => wide },
        ...importReviewProviders(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
    server = { view: importReviewFixture(), rows: {}, columns: {} };
  });

  afterEach(() => http.verify({ ignoreCancelled: true }));

  const el = (): HTMLElement => fixture.nativeElement;
  const text = (selector: string): string => el().querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const byText = (label: string, scope: ParentNode = el()): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.replace(/\s+/g, ' ').trim().includes(label));
  const primary = (): HTMLButtonElement => el().querySelector('[data-testid="primary"] button')!;
  const pill = (filter: string): HTMLButtonElement | null => el().querySelector(`[data-filter="${filter}"]`);
  const lastRowsQuery: { value: string } = { value: '' };

  /** Responde las lecturas pendientes con el estado de `server`; las ediciones quedan para el caso. */
  const answerReads = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
      await settle(2);
      fixture.detectChanges();
      for (const request of http.match((req) => req.method === 'GET')) {
        if (request.cancelled) continue;
        const { url, params } = request.request;
        const table = /tables\/(\w+)\//.exec(url)?.[1] ?? '';
        if (url === RUN) request.flush(ok(server.view));
        else if (url.endsWith('/columns') && server.failed?.[table]) {
          const { status, error } = server.failed[table];
          request.flush(error, { status, statusText: 'error' });
        } else if (url.endsWith('/columns')) {
          request.flush(ok(server.columns[table] ?? importColumnsFixture({ table_id: table })));
        } else {
          lastRowsQuery.value = params.toString();
          let rows = server.rows[table] ?? [importRowFixture(2), importRowFixture(3)];
          if (params.get('action') === 'error') rows = rows.filter((row) => row.action === 'error');
          if (params.get('match') === 'existing') rows = rows.filter((row) => row.match && row.match.by !== 'name');
          request.flush(ok(importRowsFixture(rows, { table_id: table, revision: server.view.revision })));
        }
      }
    }
    await settle();
    fixture.detectChanges();
  };

  const open = async (patch: Partial<ImportReviewView> = {}): Promise<void> => {
    server.view = importReviewFixture(patch);
    const loading = store.load(server.view.public_id);
    http.expectOne(RUN).flush(ok(server.view));
    await loading;
    fixture = TestBed.createComponent(ReviewStepComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await answerReads();
  };

  /** Contesta la edición esperada, sube la revisión y deja que la pantalla vuelva a leer. */
  const accept = async (method: string, path: string, next: Partial<ImportReviewView> = {}, answer: object = {}): Promise<TestRequest> => {
    await settle();
    const request = http.expectOne((req) => req.method === method && req.url === `${RUN}${path}`);
    server.view = { ...server.view, ...next, revision: server.view.revision + 1 };
    request.flush(ok({ revision: server.view.revision, updated: 1, ...answer }));
    await answerReads();
    return request;
  };

  it('Siigo: se ve el origen, se corrige un precio, se excluye una fila y los totales cambian', async () => {
    const broken = importRowFixture(3, {
      action: 'error',
      status: 'error',
      cells: [
        { column: '0', value: 'Camisa Roja' },
        { column: '1', value: 'CR-1' },
        { column: '2', value: 'abc', error: { code: 'invalid_number', message: 'El precio no es un número' } },
      ],
      issues: [{ field: 'base_price', code: 'invalid_number', message: 'El precio no es un número', severity: 'error' }],
    });
    server.rows['10'] = [importRowFixture(2), broken];
    const table = importTableFixture({
      counts: importCountsFixture({ total: 2, create: 1, error: 1 }),
      notices: [{ key: 'imports.notice.source_system_detected', params: { system: 'Siigo', target: 'Productos' } }],
    });
    await open({ tables: [table] });
    expect(el().textContent).toContain('Detectado: exportación de Siigo · Productos');
    expect(primary().textContent).toContain('Cargar 1 producto');
    expect(text('[data-testid="counters"]')).toBe('1 fila con error quedará por fuera');

    const cell = el().querySelector<HTMLElement>('[data-r="2"][data-c="3"]')!;
    expect(cell.getAttribute('aria-invalid')).toBe('true');
    cell.focus();
    cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    fixture.detectChanges();
    const editor = el().querySelector<HTMLInputElement>('[data-editor]')!;
    editor.value = '48000';
    editor.dispatchEvent(new Event('input'));
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    server.rows['10'] = [importRowFixture(2), importRowFixture(3)];
    const edit = await accept('PATCH', '/tables/10/rows/Productos!3', {
      tables: [{ ...table, counts: importCountsFixture({ total: 2, create: 2 }) }],
    });
    expect(edit.request.body).toEqual({ revision: 5, row_version: 1, cells: { '2': '48000' } });
    expect(primary().textContent).toContain('Cargar 2 productos');
    expect(text('[data-testid="counters"]')).toBe('Sin pendientes');

    el().querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 2"]')!.click();
    server.rows['10'] = [importRowFixture(2, { excluded: true, status: 'excluded' }), importRowFixture(3)];
    const exclude = await accept('POST', '/tables/10/rows/Productos!2/exclude', {
      tables: [{ ...table, counts: importCountsFixture({ total: 2, create: 1, excluded: 1 }) }],
    });
    // La segunda edición sale con la revisión que dejó la primera.
    expect(exclude.request.body).toEqual({ revision: 6 });
    expect(primary().textContent).toContain('Cargar 1 producto');
    expect(text('[data-summary="left_out"]')).toContain('1 excluida');
  });

  it('decide qué es «Cantidad»: nada marcado, se guarda con botón y al resolverse deja de contar', async () => {
    const decision = importDecisionFixture({
      kind: 'column_movement',
      column: '3',
      impact: 'high',
      options: [
        { value: 'initial_stock', label: 'initial_stock' },
        { value: 'ignore', label: 'No importar esta columna' },
      ],
    });
    server.columns['10'] = importColumnsFixture({
      columns: [
        ...importColumnsFixture().columns,
        { column: '3', header: 'Cantidad', samples: ['12'], field: 'stock_quantity', decided_by: 'rule' },
      ],
    });
    await open({ status: 'needs_input', needs_input_reason: 'decisions', can_confirm: false, decisions: [decision] });
    const card = el().querySelector<HTMLElement>('app-import-decision-card')!;
    expect(card.textContent).toContain('¿Qué hacemos con la columna «Cantidad»?');
    expect(card.textContent).toContain('Stock inicial: crea tu inventario desde cero');
    expect(card.querySelectorAll('input[type="radio"]:checked').length).toBe(0);
    expect(text('h2#import-decisions-title')).toBe('Te hago una pregunta');

    // La primaria no está deshabilitada: lleva a lo pendiente.
    expect(primary().disabled).toBeFalse();
    primary().click();
    await settle();
    expect(document.activeElement).toBe(card.querySelector('h3'));

    card.querySelector<HTMLInputElement>('input[value="initial_stock"]')!.click();
    fixture.detectChanges();
    http.expectNone((req) => req.method === 'PATCH');
    byText('Guardar decisión', card)!.click();
    const saved = await accept('PATCH', '/decisions/90', {
      status: 'ready',
      needs_input_reason: null,
      can_confirm: true,
      decisions: [{ ...decision, status: 'resolved', chosen: 'initial_stock', chosen_by: 'user' }],
    });
    expect(saved.request.body).toEqual({ revision: 5, value: 'initial_stock' });
    expect(el().querySelector('#import-decisions-title')).toBeNull();
    expect(text('[data-testid="saved"]')).toContain('Guardado: Columna «Cantidad»: Stock inicial');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Cambiar Columna «Cantidad»');
  });

  it('fallan las columnas de una hoja que no está abierta: al abrirla lo dice y deja reintentar; sin permiso de Nómina dice por qué', async () => {
    server.failed = { '11': { status: 500, error: {} } };
    await open({ tables: [importTableFixture(), importTableFixture({ table_id: '11' })] });
    const review = fixture.componentInstance.review;
    expect(review.rowsFailed()).toBeFalse();
    fixture.componentInstance['openRows']('11');
    await answerReads();
    expect(review.rowsFailed()).toBeTrue();
    expect(byText('Reintentar')).toBeTruthy();
    server.failed = undefined;
    byText('Reintentar')!.click();
    await answerReads();
    expect(review.rowsFailed()).toBeFalse();

    const message = 'Esta hoja tiene datos de empleados o de nómina. Para verla necesitas permiso para ver Nómina.';
    server.failed = { '11': { status: 403, error: { success: false, message, error_code: 'SYS_FORBIDDEN_001' } } };
    review['columnsStamp'].update((stamp) => stamp + 1);
    await answerReads();
    expect(el().textContent).toContain(message);
    expect(byText('Reintentar')).toBeUndefined();
  });

  it('una hoja desconocida se mapea a mano, sin IA: módulo, columnas y listo', async () => {
    const target = importDecisionFixture({
      kind: 'target',
      options: [
        { value: 'customers', label: 'Clientes' },
        { value: 'suppliers', label: 'Proveedores' },
        { value: 'skip', label: 'No importar esta hoja' },
      ],
    });
    const unknown = importTableFixture({ locator: 'Hoja1', target: null, movement: null });
    await open({ status: 'needs_input', needs_input_reason: 'decisions', can_confirm: false, tables: [unknown], decisions: [target] });
    expect(el().textContent).toContain('¿Qué datos tiene «Hoja1»?');
    server.columns['10'] = importColumnsFixture({
      columns: [
        { column: '0', header: 'Dato', samples: ['Ana Ruiz'], field: null, decided_by: 'none' },
        { column: '1', header: '', samples: ['900123'], field: null, decided_by: 'none' },
      ],
      required_missing: ['name'],
      fields: [
        { key: 'name', label: 'Nombre', required: true },
        { key: 'document_number', label: 'Documento', required: false },
      ],
    });
    const columnCards = ['0', '1'].map((column) =>
      importDecisionFixture({ id: `c${column}`, kind: 'column', column, options: [{ value: 'name', label: 'Nombre' }] }),
    );
    byText('Clientes', el().querySelector('app-import-decision-card')!)!.click();
    const chosen = await accept('PATCH', '/decisions/90', {
      tables: [{ ...unknown, target: 'customers', movement: 'create' }],
      decisions: columnCards,
    });
    expect(chosen.request.body).toEqual({ revision: 5, value: 'customers' });
    expect(el().textContent).toContain('Elige qué hacer con 2 columnas: «Dato», «Columna 2»');
    expect(el().textContent).toContain('Falta elegir la columna de «Nombre»');

    byText('Elegir', el().querySelector('[data-pending="columns:10"]')!)!.click();
    await settle();
    fixture.detectChanges();
    const line = document.querySelector<HTMLElement>('app-import-column-mapper [data-column="0"]')!;
    expect(line.textContent).toContain('Ana Ruiz');
    line.querySelector<HTMLButtonElement>('app-selector button')!.click();
    fixture.detectChanges();
    byText('Nombre', line)!.click();
    server.columns['10'] = importColumnsFixture({
      columns: [
        { column: '0', header: 'Dato', samples: ['Ana Ruiz'], field: 'name', decided_by: 'user' },
        { column: '1', header: '', samples: ['900123'], field: null, decided_by: 'none' },
      ],
      required_missing: [],
    });
    const mapped = await accept('PATCH', '/tables/10/columns/0', { decisions: [columnCards[1]] });
    expect(mapped.request.body).toEqual({ revision: 6, field: 'name' });
    byText('No importar esta columna', el().querySelector('[data-pending="columns:10"]')!)!.click();
    const ignored = await accept('PATCH', '/tables/10/columns/1', { decisions: [], status: 'ready', can_confirm: true });
    expect(ignored.request.body).toEqual({ revision: 7, field: null });
    expect(el().querySelector('#import-decisions-title')).toBeNull();
    expect(text('[data-testid="ignored-columns"]')).toMatch(/1 columna no se importa: «[^»]+»\. La ves en Columnas/);
  });

  it('«Ya existen»: filtra en el servidor y cada fila dice por qué, enlaza y muestra qué cambiaría', async () => {
    const repeated = importRowFixture(4, {
      action: 'skip',
      status: 'warning',
      issues: [
        {
          code: 'existing_record',
          message: 'Ya existe: mismo código de barras 7701234567890. No se carga y el registro queda igual.',
          severity: 'warning',
        },
      ],
      match: { by: 'barcode', value: '7701234567890', existing_id: 55, label: 'Camisa Azul M' },
      changes: [{ field: 'base_price', before: '45000', after: '48000' }],
    });
    server.rows['10'] = [importRowFixture(2), repeated];
    await open({
      tables: [
        importTableFixture({
          counts: importCountsFixture({ total: 4, create: 2, skip: 2, warning: 2 }),
          existing: { existing: 1, possible: 1, other_store: 0 },
        }),
      ],
    });
    expect(text('[data-summary="create"]')).toContain('2');
    expect(text('[data-summary="existing"]')).toContain('Ya existen');
    expect(text('[data-summary="possible"]')).toContain('Posibles repetidos');
    expect(pill('existing')!.textContent).toContain('Ya existen');
    expect(pill('possible')).not.toBeNull();
    expect(pill('other_store')).toBeNull();
    pill('existing')!.click();
    await answerReads();
    expect(lastRowsQuery.value).toContain('match=existing');
    expect(pill('existing')!.getAttribute('aria-pressed')).toBe('true');
    const match = el().querySelector('app-import-existing-match')!;
    expect(match.textContent).toContain('mismo código de barras 7701234567890');
    expect(match.querySelector('a')!.getAttribute('href')).toBe('/admin/products/edit/55');
    expect(match.querySelector('[data-testid="match-changes"]')!.textContent).toContain('$48.000');
    expect(match.textContent).toContain('Se deja como está');
  });

  it('todo repetido o fuera de alcance: «Guardar archivo», dice por qué y pide confirmar solo guardar', async () => {
    await open({
      confirm_mode: 'save_only',
      tables: [
        importTableFixture({
          counts: importCountsFixture({ total: 40, skip: 40, warning: 40 }),
          existing: { existing: 40, possible: 0, other_store: 0 },
        }),
        importTableFixture({
          table_id: '11',
          locator: 'Ventas',
          target: null,
          unsupported_kind: 'historical_sales',
          counts: importCountsFixture({}),
          received_rows: 100,
        }),
      ],
    });
    expect(text('[data-testid="nothing-to-load"]')).toBe(
      'No hay registros nuevos por cargar: 40 ya existen · 100 fuera de alcance. Guarda el archivo para conservarlo completo',
    );
    expect(primary().textContent?.trim()).toBe('Guardar archivo');
    expect(text('.ask')).toContain('Nada nuevo por cargar');
    expect(text('.ask')).not.toContain('carga cuando quieras');
    const asked: string[] = [];
    fixture.componentInstance.confirmRequested.subscribe((mode) => asked.push(mode));
    primary().click();
    await settle();
    expect(asked).toEqual(['save_only']);
  });

  it('todo repetido y sin una columna obligatoria: «Guardar archivo» guarda y no pide esa columna', async () => {
    server.columns['10'] = importColumnsFixture({ required_missing: ['base_price'] });
    await open({
      confirm_mode: 'save_only',
      tables: [
        importTableFixture({
          counts: importCountsFixture({ total: 40, skip: 40, warning: 40 }),
          existing: { existing: 40, possible: 0, other_store: 0 },
        }),
      ],
    });
    const asked: string[] = [];
    fixture.componentInstance.confirmRequested.subscribe((mode) => asked.push(mode));
    expect(el().querySelector('[data-pending^="required:"]')).toBeNull();
    expect(byText('Siguiente pendiente')).toBeUndefined();
    const line = el().querySelector<HTMLElement>('[data-testid="missing-column"]')!;
    expect(line.textContent).toContain('Tu archivo no trae «Precio». Para guardarlo no hace falta');
    expect(line.classList).not.toContain('text-error');
    // Los repetidos no se cuentan otra vez como dudas.
    expect(pill('warning')).toBeNull();
    primary().click();
    await settle();
    expect(asked).toEqual(['save_only']);
  });

  it('con filas por cargar, la columna obligatoria que falta sí frena', async () => {
    server.columns['10'] = importColumnsFixture({ required_missing: ['base_price'] });
    await open({ can_confirm: false });
    const asked = jasmine.createSpy('confirmRequested');
    fixture.componentInstance.confirmRequested.subscribe(asked);
    primary().click();
    await settle();
    expect(document.activeElement).toBe(el().querySelector('[data-pending="required:10"]'));
    expect(asked).not.toHaveBeenCalled();
  });

  it('el servidor no deja cargar y nada en pantalla lo explica: no dice que se está guardando', async () => {
    await open({ can_confirm: false });
    primary().click();
    await answerReads();
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(toast.info.calls.mostRecent().args[0]).toContain('Todavía no podemos cargar esta importación');
  });

  it('la hoja que la persona dejó por fuera no se cuenta como fuera de alcance', async () => {
    await open({ tables: [importTableFixture(), importTableFixture({ table_id: '11', left_out: true, received_rows: 8 })] });
    expect(text('[data-summary="left_out"]')).toContain('8 en hojas que dejaste por fuera');
    expect(text('[data-summary="left_out"]')).not.toContain('fuera de alcance');
  });

  it('«Con dudas» cuenta y pide solo las filas que no repiten nada', async () => {
    await open({
      tables: [
        importTableFixture({
          counts: importCountsFixture({ total: 5, create: 3, skip: 2, warning: 3 }),
          existing: { existing: 1, possible: 1, other_store: 0 },
        }),
      ],
    });
    expect(pill('warning')!.textContent).toMatch(/Con dudas\s*1/);
    pill('warning')!.click();
    await answerReads();
    expect(lastRowsQuery.value).toContain('status=warning&match=none');
  });

  it('solo Ventas: un único botón sólido «Guardar archivo», el motivo y «Subir otro archivo»', async () => {
    await open({
      confirm_mode: 'save_only',
      tables: [
        importTableFixture({ locator: 'Ventas', target: null, unsupported_kind: 'historical_sales', counts: importCountsFixture({}), received_rows: 100 }),
      ],
    });
    const empty = el().querySelector<HTMLElement>('app-empty-state')!;
    expect(byText('Guardar archivo', empty)).toBeDefined();
    expect(byText('Subir otro archivo', empty)).toBeDefined();
    expect(empty.textContent).toContain('100 fuera de alcance');
    expect(el().querySelector('[data-testid="primary"]')).toBeNull();
    expect(el().textContent).toContain('Ventas históricas: Se guarda para consulta');
  });

  it('aviso contable: cuántos asientos, su total y sus cuentas; el bloqueo lleva a Mapeo de cuentas y frena', async () => {
    await open({ stock_entry: stockEntry({ without_cost: 2 }) });
    expect(text('[data-testid="stock-entry"]')).toContain(
      'Se registrarán 367 asientos, uno por producto o variante, por $4.200.000 en total: D-1 Mercancías contra C-1 Apertura',
    );
    expect(text('[data-testid="stock-entry"]')).toContain('Sin costo no se registra asiento');
    server.view = {
      ...server.view,
      revision: 6,
      can_confirm: false,
      stock_entry: stockEntry({
        entries_count: 0,
        block: { message: 'La cuenta de inventario no sirve.', mapping_keys: ['x'], path: '/admin/accounting/account-mappings' },
      }),
    };
    const reading = store.refresh();
    await answerReads();
    await reading;
    const strip = el().querySelector<HTMLElement>('[data-pending="stock"]')!;
    expect(strip.textContent).toContain('La cuenta de inventario no sirve.');
    expect(strip.querySelector('a')!.getAttribute('href')).toBe('/admin/accounting/account-mappings');
    // Nada por responder ni en rojo, y aun así no carga.
    expect(text('[data-testid="counters"]')).toBe('1 pendiente por resolver');
    expect(el().textContent).toContain('Antes de cargar hay que resolver el aviso');
    expect(el().textContent).not.toContain('Corrige lo que está en rojo');
    primary().click();
    await settle();
    expect(document.activeElement).toBe(strip);
  });

  it('tiendas que solo comparten una cuenta: el aviso no nombra media pareja (u5-25)', async () => {
    await open({ stock_entry: stockEntry({ entries_count: 2, total: '13001.00', debit_account: null }) });
    const shown = text('[data-testid="stock-entry"]');
    expect(shown).toContain('por $13.001 en total');
    expect(shown).not.toContain('contra');
  });

  it('categorías y marcas nuevas: el resumen nombra tres y deja ver todas', async () => {
    const row = (n: number, noun: string, name: string): ImportReviewRow =>
      importRowFixture(n, {
        status: 'warning',
        issues: [{ field: 'x', code: 'will_create_reference', message: `Se creará la ${noun} «${name}».`, severity: 'warning' }],
      });
    server.rows['10'] = [
      ...['Lácteos', 'Aseo', 'Granos', 'Hogar', 'Lacteos'].map((name, i) => row(i + 2, 'categoría', name)),
      row(7, 'marca', 'Prueba'),
    ];
    await open();
    expect(text('[data-testid="creates"]')).toBe(
      'También se crean las categorías «Lácteos», «Aseo», «Granos» y 2 más y la marca «Prueba»',
    );
    const all = el().querySelector<HTMLButtonElement>('[data-testid="creates-all"]')!;
    expect(all.getAttribute('aria-expanded')).toBe('false');
    all.click();
    fixture.detectChanges();
    expect(text('[data-testid="creates"]')).toBe(
      'También se crean las categorías «Lácteos», «Aseo», «Granos», «Hogar» y «Lacteos» y la marca «Prueba»',
    );
    expect(text('[data-testid="creates-all"]')).toBe('Ver menos');

    server.rows['10'] = [row(2, 'categoría', 'Aseo')];
    const reading = store.refresh();
    server.view = { ...server.view, revision: 6 };
    await answerReads();
    await reading;
    expect(text('[data-testid="creates"]')).toBe('También se crea la categoría «Aseo»');
    expect(el().querySelector('[data-testid="creates-all"]')).toBeNull();
  });

  it('without_location: dice cuántas filas esperan bodega y en 0 no se ve', async () => {
    await open({ stock_entry: stockEntry({ without_location: 12 }) });
    expect(text('[data-testid="without-location"]')).toBe('12 filas con inventario esperan que elijas su bodega');
    server.view = { ...server.view, revision: 6, stock_entry: stockEntry() };
    const reading = store.refresh();
    await answerReads();
    await reading;
    expect(el().querySelector('[data-testid="without-location"]')).toBeNull();
  });

  it('bodega: pregunta por nombre entre dos, envía el id elegido y mientras tanto no confirma', async () => {
    await open({
      status: 'needs_input',
      needs_input_reason: 'decisions',
      can_confirm: false,
      decisions: [
        importDecisionFixture({
          kind: 'location',
          impact: 'high',
          options: [
            { value: '7', label: 'Bodega Principal', description: 'BP' },
            { value: '8', label: 'Bodega Norte', description: 'BN' },
          ],
        }),
      ],
    });
    const asked = jasmine.createSpy('confirmRequested');
    fixture.componentInstance.confirmRequested.subscribe(asked);
    const card = el().querySelector<HTMLElement>('app-import-decision-card')!;
    expect(card.textContent).toContain('¿A qué bodega entra este inventario?');
    expect(card.textContent).toContain('Bodega Norte');
    primary().click();
    await settle();
    expect(asked).not.toHaveBeenCalled();
    card.querySelector<HTMLInputElement>('input[value="8"]')!.click();
    byText('Guardar decisión', card)!.click();
    const saved = await accept('PATCH', '/decisions/90', { decisions: [], status: 'ready', can_confirm: true });
    expect(saved.request.body).toEqual({ revision: 5, value: '8' });
    primary().click();
    await settle();
    expect(asked).toHaveBeenCalledOnceWith('load');
  });

  it('el total impreso no cuadra: la tarjeta dice la diferencia y no deja cargar hasta aceptarla (u4-03)', async () => {
    const reason = 'El total impreso (1.250.000) no coincide con la suma de las líneas (1.205.000). Diferencia: 45.000.';
    await open({
      status: 'needs_input',
      needs_input_reason: 'decisions',
      can_confirm: false,
      decisions: [
        importDecisionFixture({
          kind: 'document_total',
          impact: 'high',
          options: [{ value: 'accept:0a1b2c3d4e5f', label: 'Cargar con la diferencia' }],
          details: { reason },
        }),
      ],
    });
    const asked = jasmine.createSpy('confirmRequested');
    fixture.componentInstance.confirmRequested.subscribe(asked);
    const card = el().querySelector<HTMLElement>('app-import-decision-card')!;
    expect(card.textContent).toContain(reason);
    primary().click();
    await settle();
    expect(asked).not.toHaveBeenCalled();
    card.querySelector<HTMLInputElement>('input[value="accept:0a1b2c3d4e5f"]')!.click();
    byText('Guardar decisión', card)!.click();
    const saved = await accept('PATCH', '/decisions/90', { decisions: [], status: 'ready', can_confirm: true });
    expect(saved.request.body).toEqual({ revision: 5, value: 'accept:0a1b2c3d4e5f' });
  });

  it('dos archivos y uno pasa el máximo: al quitarlo se va el aviso y la primaria es «Analizar»', async () => {
    const big = importSourceFixture({
      source_id: 2,
      file_name: 'grande.xlsx',
      status: 'pending_analysis',
      row_limit: { rows: 73_000, max: 50_000, split_max: 100_000, can_split: false, reason: 'Tu archivo tiene 73.000 filas y podemos leer hasta 50.000.' },
    });
    const small = importSourceFixture({ status: 'pending_analysis' });
    await open({ status: 'needs_input', needs_input_reason: 'decisions', can_confirm: false, tables: [], sources: [small, big] });
    const notice = el().querySelector<HTMLElement>('[data-pending="row_limit:2"]')!;
    expect(notice.textContent).toContain('Tu archivo tiene 73.000 filas');
    expect(primary().textContent).not.toContain('Analizar');
    byText('Quitar archivo', notice)!.click();
    await settle();
    http.expectOne((req) => req.method === 'DELETE' && req.urlWithParams === `${RUN}/sources/2?revision=5`).flush(ok(null));
    server.view = { ...server.view, revision: 6, sources: [small] };
    await answerReads();
    expect(el().querySelector('[data-pending="row_limit:2"]')).toBeNull();
    expect(text('[data-pending="analysis"]')).toContain('Falta analizar 1 archivo');
    expect(primary().textContent).toContain('Analizar 1 archivo');
    primary().click();
    await settle();
    const analyze = http.expectOne((req) => req.method === 'POST' && req.url === `${RUN}/analyze`);
    expect(analyze.request.body).toEqual({ revision: 6 });
    server.view = { ...server.view, status: 'analyzing', revision: 7 };
    analyze.flush(ok({ status: 'analyzing', revision: 7 }));
    await answerReads();
  });

  it('dos archivos de clientes: la línea de homónimos; dos hojas de un solo archivo: no', async () => {
    const customers = importTableFixture({ target: 'customers', locator: 'Clientes' });
    await open({
      sources: [importSourceFixture(), importSourceFixture({ source_id: 2, file_name: 'b.csv' })],
      tables: [customers, { ...customers, table_id: '11', source_id: 2 }],
    });
    expect(text('[data-testid="same-name"]')).toContain('dentro de un mismo archivo, no entre archivos');
    server.view = { ...server.view, revision: 6, tables: [customers, { ...customers, table_id: '11' }] };
    const reading = store.refresh();
    await answerReads();
    await reading;
    expect(el().querySelector('[data-testid="same-name"]')).toBeNull();
  });

  it('avisos de la tabla: columna «Proveedor» y columnas recortadas', async () => {
    await open({
      tables: [
        importTableFixture({
          notices: [
            { key: 'imports.notice.supplier_column_not_loaded' },
            { key: 'imports.notice.columns_truncated', params: { max: '200' } },
          ],
        }),
      ],
    });
    const notices = Array.from(el().querySelectorAll('[data-testid="notice"]')).map((line) => line.textContent?.trim());
    expect(notices[0]).toContain('Para crear proveedores, sube una hoja con su NIT o código. El dato queda en tu archivo guardado');
    expect(notices[1]).toContain('Se leyeron las primeras 200 columnas. Las demás quedan en tu archivo guardado');
  });

  it('avisos de la tabla: un precio que puede ser el total de la fila o traer el impuesto', async () => {
    await open({
      tables: [
        importTableFixture({
          notices: [
            { key: 'imports.notice.price_total', params: { columns: '«Valor total»' } },
            { key: 'imports.notice.price_tax', params: { columns: '«Precio con IVA»' } },
            { key: 'imports.notice.count_used', params: { used: '«Conteo físico»', columns: '«Existencia»' } },
          ],
        }),
      ],
    });
    const notices = Array.from(el().querySelectorAll('[data-testid="notice"]')).map((line) => line.textContent?.trim());
    expect(notices[0]).toContain('«Valor total» puede ser el total de la fila');
    expect(notices[1]).toContain('«Precio con IVA»: el precio se guarda tal como está escrito');
    expect(notices[2]).toContain('La cantidad se toma de «Conteo físico», que es lo contado, y no de «Existencia»');
  });

  it('balance de apertura: los totales, la diferencia y la línea que agrega Vendix, antes de cargar', async () => {
    server.columns['10'] = importColumnsFixture({
      columns: [
        { column: '0', header: 'Cuenta', samples: [], field: 'account_code', decided_by: 'rule' },
        { column: '1', header: 'Nombre', samples: [], field: 'account_name', decided_by: 'rule' },
        { column: '2', header: 'Haber', samples: [], field: 'credit', decided_by: 'rule' },
      ],
    });
    await open({
      decisions: [
        importDecisionFixture({
          kind: 'opening_plug',
          impact: 'high',
          status: 'resolved',
          chosen: 'plug:370505:1000.00:credit',
          chosen_by: 'user',
          options: [
            { value: 'plug:370505:1000.00:credit', label: 'Cuadrar contra 370505 Utilidades acumuladas' },
            { value: 'fix', label: 'Corregir el archivo' },
          ],
          details: { account_code: '370505', line: 'Cuadre de apertura', missing_side: 'credit' },
        }),
      ],
      tables: [
        importTableFixture({
          notices: [
            { key: 'imports.notice.opening_totals', params: { debits: '5.000', credits: '5.000', difference: '0' } },
            { key: 'imports.notice.opening_plug', params: { line: 'Cuadre de apertura', account: '370505 Utilidades acumuladas', side: 'crédito', amount: '1.000' } },
          ],
        }),
      ],
    });
    const notices = Array.from(el().querySelectorAll('[data-testid="notice"]')).map((line) => line.textContent?.trim());
    expect(notices[0]).toContain('Débitos $5.000 · Créditos $5.000 · Diferencia $0');
    expect(notices.length).toBe(1);
    const line = el().querySelector<HTMLElement>('[data-testid="added-line"]')!;
    expect(line.textContent).toContain('Cuadre de apertura');
    const values = Array.from(line.querySelectorAll('[data-field]')).map((value) => value.textContent!.trim());
    expect(values).toEqual(['370505', 'Utilidades acumuladas', '$1.000']);
    byText('Cambiar cuenta', line)!.click();
    await settle();
    fixture.detectChanges();
    await settle();
    const card = el().querySelector<HTMLElement>('app-import-decision-card')!;
    expect(card.querySelectorAll('input[type="radio"]').length).toBe(2);
    expect(card.contains(document.activeElement)).toBeTrue();
  });

  it('sin permiso para un módulo: lo dice, no cuenta sus filas y «Dejar por fuera» lo saca', async () => {
    await open({
      can_confirm: false,
      missing_permissions: [{ table_id: '10', target: 'products', movement: 'create', message: 'x' }],
    });
    const strip = el().querySelector<HTMLElement>('[data-pending="permission:10:"]')!;
    expect(strip.textContent).toContain('No tienes permiso para cargar Productos: no se cargarán');
    expect(primary().textContent).toContain('Cargar registros');
    byText('Dejar por fuera', strip)!.click();
    const out = await accept('PATCH', '/tables/10/target', {
      confirm_mode: 'save_only',
      missing_permissions: [],
      tables: [importTableFixture({ left_out: true })],
    });
    expect(out.request.body).toEqual({ revision: 5, target_key: null });
    expect(el().querySelector('app-empty-state')).not.toBeNull();
  });

  it('una carga interrumpida antes de escribir vuelve a Revisar, lo dice y se puede cargar de nuevo (u5-04)', async () => {
    await open({ load_interrupted: true });
    expect(text('[data-testid="load-interrupted"]')).toBe(
      'La carga se interrumpió antes de empezar: no se escribió nada. Puedes cargar de nuevo',
    );
    expect(primary().disabled).toBeFalse();
    fixture.destroy();
    await open();
    expect(text('[data-testid="load-interrupted"]')).toBe('');
  });

  it('revisión vieja: no envía nada más hasta «Ver cambios»', async () => {
    await open();
    el().querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 2"]')!.click();
    await settle();
    http
      .expectOne(`${RUN}/tables/10/rows/Productos!2/exclude`)
      .flush({ error_code: 'IMPORT_RUN_REVISION_CONFLICT', message: 'x' }, { status: 409, statusText: 'Conflict' });
    await answerReads();
    const strip = el().querySelector<HTMLElement>('[data-pending="conflict"]')!;
    expect(strip.textContent).toContain('Los datos cambiaron mientras revisabas');
    el().querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 3"]')!.click();
    await settle();
    http.expectNone((req) => req.method === 'POST');
    server.view = { ...server.view, revision: 9 };
    byText('Ver cambios', strip)!.click();
    await answerReads();
    expect(el().querySelector('[data-pending="conflict"]')).toBeNull();
    el().querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 3"]')!.click();
    const sent = await accept('POST', '/tables/10/rows/Productos!3/exclude');
    expect(sent.request.body).toEqual({ revision: 9 });
  });

  it('un rechazo explicado muestra el texto del servidor', async () => {
    await open();
    el().querySelector<HTMLButtonElement>('button[aria-label="Excluir Producto 2"]')!.click();
    await settle();
    http
      .expectOne(`${RUN}/tables/10/rows/Productos!2/exclude`)
      .flush(
        { error_code: 'IMPORT_ROW_INVALID', message: 'Ese campo no existe en el módulo de esta tabla.' },
        { status: 400, statusText: 'Bad Request' },
      );
    await answerReads();
    expect(toast.error).toHaveBeenCalledOnceWith('Ese campo no existe en el módulo de esta tabla.');
  });

  it('«Con errores»: un mismo valor para todas y «Siguiente pendiente» lleva a la primera celda', async () => {
    const wrong = (n: number): ImportReviewRow =>
      importRowFixture(n, {
        action: 'error',
        status: 'error',
        cells: [
          { column: '0', value: `Producto ${n}` },
          { column: '1', value: `SKU-${n}` },
          { column: '2', value: '', error: { code: 'required', message: 'Falta el precio' } },
        ],
        issues: [{ field: 'base_price', code: 'required', message: 'Falta el precio', severity: 'error' }],
      });
    server.rows['10'] = [importRowFixture(2), wrong(3), wrong(4)];
    await open({ tables: [importTableFixture({ counts: importCountsFixture({ total: 3, create: 1, error: 2 }) })] });
    byText('Siguiente pendiente')!.click();
    await answerReads();
    expect(pill('error')!.getAttribute('aria-pressed')).toBe('true');
    expect((document.activeElement as HTMLElement).dataset).toEqual(jasmine.objectContaining({ r: '1', c: '3' }));
    expect(el().textContent).toContain('2 filas: Falta el precio');
    byText('Poner el mismo valor a las 2')!.click();
    await settle();
    fixture.detectChanges();
    const modal = el().querySelector<HTMLElement>('app-import-bulk-value-modal')!;
    expect(modal.textContent).toContain('Precio para 2 filas');
    const field = modal.querySelector('input')!;
    field.value = '15000';
    field.dispatchEvent(new Event('input'));
    await settle();
    byText('Aplicar a 2 filas', modal)!.click();
    const bulk = await accept('PATCH', '/tables/10/rows/bulk', {
      tables: [importTableFixture({ counts: importCountsFixture({ total: 3, create: 3 }) })],
    });
    expect(bulk.request.body).toEqual({
      revision: 5,
      filter: { error_code: 'required', column: '2' },
      set: { column: '2', value: '15000' },
    });
    expect(pill('error')).toBeNull();
  });

  it('borrador de otra persona: se ve todo y no se cambia nada', async () => {
    await open({ actor: { name: 'Ana', is_me: false } });
    expect(el().querySelector('table[role="grid"]')).not.toBeNull();
    expect(el().querySelector('[data-testid="primary"]')).toBeNull();
    expect(byText('Excluir')).toBeUndefined();
    expect(byText('Quitar archivo')).toBeUndefined();
    expect(byText('Agregar archivo')).toBeUndefined();
  });

  it('accesibilidad: cada control tiene nombre, ids únicos y referencias que existen', async () => {
    for (const isWide of [true, false]) {
      wide.set(isWide);
      await open({
        can_extend: true,
        decisions: [importDecisionFixture(), importDecisionFixture({ id: '91', kind: 'location', impact: 'high' })],
        tables: [importTableFixture(), importTableFixture({ table_id: '11', locator: 'Otra', target: 'customers' })],
      });
      for (const where of ['panorama', 'tabla']) {
        if (where === 'tabla') {
          el().querySelector<HTMLButtonElement>('[data-module="11"]')!.click();
          await answerReads();
        }
        expect(!!el().querySelector('app-import-table-editor')).withContext(where).toBe(where === 'tabla');
        const all = Array.from(el().querySelectorAll<HTMLElement>('*'));
        const ids = all.map((node) => node.id).filter(Boolean);
        expect(ids.length).toBe(new Set(ids).size);
        for (const node of all) {
          for (const attribute of ['aria-labelledby', 'aria-describedby', 'aria-controls']) {
            for (const id of (node.getAttribute(attribute) ?? '').split(' ').filter(Boolean)) {
              expect(ids).withContext(`${attribute} en ${node.tagName}`).toContain(id);
            }
          }
        }
        for (const control of el().querySelectorAll<HTMLElement>('button, a[href], select, input:not([aria-hidden="true"])')) {
          const labels = (control as HTMLInputElement).labels;
          const name = control.getAttribute('aria-label') || control.textContent?.trim() || labels?.[0]?.textContent?.trim();
          expect(name).withContext(control.outerHTML.slice(0, 160)).toBeTruthy();
        }
        expect(el().querySelectorAll('h1').length).toBe(1);
      }
      fixture.destroy();
      store.reset();
    }
  });

  /**
   * Como dueño que trae su negocio en un archivo, en Revisar, quiero ver primero
   * qué módulos vienen, corregir en una tabla grande y responder de a una.
   */
  describe('diseño nuevo (u5-53)', () => {
    const customers = importTableFixture({
      table_id: '11', target: 'customers', locator: 'Clientes', counts: importCountsFixture({ total: 4, create: 3, error: 1 }),
    });
    const sales = importTableFixture({
      table_id: '12', target: null, locator: 'Ventas', unsupported_kind: 'historical_sales', counts: importCountsFixture({}), received_rows: 100,
    });
    const decided = (id: string, kind: ImportDecisionView['kind']): ImportDecisionView =>
      importDecisionFixture({ id, kind, status: 'resolved', chosen: 'keep_last', chosen_by: 'user' });
    const module = (id: string): HTMLButtonElement | null => el().querySelector(`[data-module="${id}"]`);

    it('una sola tabla: se entra directo a ella, sin panorama ni «Todos los módulos»', async () => {
      await open();
      expect(text('h1')).toBe('Encontré 3 productos');
      expect(el().querySelector('app-import-panorama')).toBeNull();
      expect(el().querySelector('[data-testid="to-panorama"]')).toBeNull();
      expect(el().querySelector('table[role="grid"]')).not.toBeNull();
      expect(text('[data-testid="mood"]')).toContain('Todo en orden');
    });

    it('varias tablas: primero el panorama; al tocar un módulo se abre su tabla y se puede volver', async () => {
      const waiting = { state: 'waiting' as const, written: 0, errors: 0 };
      await open({
        tables: [customers, importTableFixture(), sales],
        load_modules: [{ target: 'products', ...waiting }, { target: 'customers', ...waiting }],
      });
      expect(text('h1')).toBe('Encontré 2 módulos');
      expect(el().querySelector('table[role="grid"]')).toBeNull();
      // Con el orden de carga del servidor, ese manda sobre el del archivo.
      expect(Array.from(el().querySelectorAll('[data-module]')).map((card) => card.getAttribute('data-module'))).toEqual(['10', '11']);
      expect(module('10')!.textContent).toContain('Listo');
      expect(module('11')!.textContent).toContain('1 por corregir');
      expect(text('[data-kept="12"]')).toContain('Ventas');
      expect(primary().textContent).toContain('Cargar 6 registros');

      module('11')!.click();
      await answerReads();
      expect(fixture.componentInstance.review.table()?.table_id).toBe('11');
      expect(text('h1')).toBe('Clientes');
      expect(el().querySelector('table[role="grid"]')).not.toBeNull();
      expect(document.activeElement).toBe(el().querySelector('h1'));

      el().querySelector<HTMLButtonElement>('[data-testid="to-panorama"]')!.click();
      await answerReads();
      expect(module('10')).not.toBeNull();
      expect(document.activeElement).toBe(module('11'));
    });

    it('desde el panorama, «Siguiente pendiente» abre la tabla que tiene el error', async () => {
      server.rows['11'] = [
        importRowFixture(2, {
          action: 'error', status: 'error',
          cells: [{ column: '0', value: '', error: { code: 'required', message: 'Falta el nombre' } }, { column: '1', value: 'C-1' }, { column: '2', value: '1' }],
          issues: [{ field: 'name', code: 'required', message: 'Falta el nombre', severity: 'error' }],
        }),
      ];
      await open({ tables: [importTableFixture(), customers] });
      byText('Siguiente pendiente')!.click();
      await answerReads();
      expect(fixture.componentInstance.review.table()?.table_id).toBe('11');
      expect(lastRowsQuery.value).toContain('action=error');
      expect((document.activeElement as HTMLElement).dataset).toEqual(jasmine.objectContaining({ r: '1', c: '1' }));
    });

    it('errores: van en su celda con palabras simples y las cifras quedan alineadas con su formato', async () => {
      const message = 'El valor de «Precio» no es un número entero.';
      server.rows['10'] = [
        importRowFixture(2),
        importRowFixture(3, {
          action: 'error', status: 'error',
          cells: [{ column: '0', value: 'Queso' }, { column: '1', value: 'Q-1' }, { column: '2', value: '12,375', error: { code: 'invalid_number', message } }],
          issues: [{ field: 'base_price', code: 'invalid_number', message, severity: 'error' }],
        }),
      ];
      await open({ tables: [importTableFixture({ counts: importCountsFixture({ total: 2, create: 1, error: 1 }) })] });
      const wrong = el().querySelector<HTMLElement>('[data-r="2"][data-c="3"]')!;
      expect(wrong.textContent).toContain('Usa un número entero');
      expect(wrong.textContent).toContain('12,375');
      const right = el().querySelector<HTMLElement>('[data-r="1"][data-c="3"]')!;
      expect(getComputedStyle(right).textAlign).toBe('right');
      expect(right.textContent).toMatch(/\$\s?[\d.]+/);
      expect(text('[data-testid="counters"]')).toBe('1 fila con error quedará por fuera');
    });

    it('lo de crear categoría y marca se dice una sola vez, con el dato del aviso y no con su redacción (u5-55)', async () => {
      const creates = (n: number) =>
        importRowFixture(n, {
          issues: [
            { field: 'category_names', code: 'will_create_reference', message: 'Categoría nueva: Lácteos', reference: 'Lácteos', severity: 'warning' },
            { field: 'brand_name', code: 'will_create_reference', message: 'Marca nueva: Prueba', reference: 'Prueba', severity: 'warning' },
          ] as ImportReviewRow['issues'],
        });
      server.rows['10'] = [creates(2), creates(3)];
      await open();
      expect(text('[data-testid="creates"]')).toContain('la categoría «Lácteos» y la marca «Prueba»');
      // Esta tabla no trae esas columnas: lo dice también la fila (QUI-1468).
      expect(text('table[role="grid"]')).toContain('Marca nueva: Prueba');
    });

    it('una sola pregunta entre varios módulos dice de cuál es; con un solo módulo no hace falta (u5-55)', async () => {
      const question = importDecisionFixture({ table_id: '11' });
      await open({ status: 'needs_input', can_confirm: false, tables: [importTableFixture(), customers], decisions: [question] });
      expect(text('[data-testid="question-of"]')).toBe('Clientes');
      expect(el().querySelector('button[aria-label="Pregunta siguiente"]')).toBeNull();
      fixture.destroy();
      store.reset();
      await open({ status: 'needs_input', can_confirm: false, decisions: [importDecisionFixture()] });
      expect(el().querySelector('[data-testid="question-of"]')).toBeNull();
    });

    it('el panorama cuenta módulos y no hojas; con una sin destino habla de tablas (u5-55)', async () => {
      const sheet = (table_id: string, patch: object = {}) => importTableFixture({ table_id, locator: `Hoja ${table_id}`, ...patch });
      for (const [tables, title] of [
        [[sheet('10'), sheet('11'), sheet('12')], 'Encontré 1 módulo'],
        [[sheet('10'), sheet('11'), customers], 'Encontré 2 módulos'],
        [[sheet('10'), sheet('11'), sheet('12', { target: null })], 'Encontré 3 tablas'],
      ] as const) {
        await open({ tables: [...tables] });
        expect(text('h1')).toBe(title);
        fixture.destroy();
        store.reset();
      }
    });

    it('en la única tabla, al agregar otro archivo o importar otra hoja se sigue en ella, con el camino al panorama (u5-55)', async () => {
      await open();
      // Otra hoja, sin salir de la pantalla: queda primera y no le quita el lugar.
      server.view = { ...server.view, revision: 6, tables: [customers, importTableFixture()] };
      const refreshed = store.refresh();
      http.expectOne(RUN).flush(ok(server.view));
      await refreshed;
      await answerReads();
      expect(fixture.componentInstance.review.table()?.table_id).toBe('10');
      expect(el().querySelector('app-import-panorama')).toBeNull();
      expect(el().querySelector('[data-testid="to-panorama"]')).not.toBeNull();

      // Otro archivo: la pantalla se cierra mientras se analiza y vuelve a abrirse.
      fixture.destroy();
      fixture = TestBed.createComponent(ReviewStepComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      await answerReads();
      expect(fixture.componentInstance.review.table()?.table_id).toBe('10');
      expect(text('h1')).toBe('Productos');

      el().querySelector<HTMLButtonElement>('[data-testid="to-panorama"]')!.click();
      await answerReads();
      expect(text('h1')).toBe('Encontré 2 módulos');
      // Desde el panorama no hay tabla que conservar.
      fixture.destroy();
      fixture = TestBed.createComponent(ReviewStepComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      await answerReads();
      expect(text('h1')).toBe('Encontré 2 módulos');
    });

    it('las hojas para consulta se nombran aparte; una oculta sigue por fuera, y el recuento no cambia (u5-55)', async () => {
      const kept = (table_id: string, received_rows: number, patch: object = {}) =>
        importTableFixture({
          table_id, locator: `Hoja ${table_id}`, target: null, unsupported_kind: 'quotes', destination: 'archive',
          counts: importCountsFixture({}), received_rows, ...patch,
        });
      await open({ tables: [importTableFixture(), kept('20', 1250), kept('21', 40)] });
      expect(text('[data-summary="left_out"]')).toContain('1.290 se guardan para consulta');
      expect(text('[data-summary="left_out"]')).not.toContain('fuera de alcance');
      fixture.destroy();
      store.reset();
      await open({ tables: [importTableFixture(), kept('20', 1250), kept('21', 40), kept('22', 7, { unsupported_kind: 'hidden_sheet' })] });
      expect(text('[data-summary="left_out"]')).toContain('1.297');
      expect(text('[data-summary="left_out"]')).toContain('1.290 se guardan para consulta · 7 fuera de alcance');
    });

    it('en el teléfono «Módulo» y «Qué hacer» llevan su rótulo a la vista; en computador no se repite (u5-55)', async () => {
      await open({ tables: [importTableFixture({ target: 'inventory_adjustments', movement: 'initial_stock' })] });
      const labels = Array.from(el().querySelectorAll<HTMLElement>('[data-testid="bar-label"]'));
      expect(labels.map((label) => label.textContent!.trim())).toEqual(['Módulo', 'Qué hacer']);
      for (const [width, seen] of [[360, true], [390, true], [1280, false]] as const) {
        await onImportScreen(width, 844, () => {
          for (const label of labels) expect(label.getBoundingClientRect().height > 0).withContext(`${width} ${label.textContent}`).toBe(seen);
        });
      }
    });

    it('cómo se vende la tabla se pregunta aquí y no en «Columnas» (u5-55)', async () => {
      await open({
        status: 'needs_input', can_confirm: false,
        decisions: [importDecisionFixture({
          kind: 'format', column: 'measure', impact: 'high',
          options: [{ value: 'measure:kg/', label: 'Sí, se venden por peso' }, { value: 'unit', label: 'No, se venden por unidad' }],
          details: { message: '1 producto trae una cantidad con decimales. ¿Se vende por peso?', rows: 1, examples: [] },
        })],
      });
      expect(text('app-import-decision-card h3')).toContain('¿Se vende por peso?');
      expect(el().querySelector('[data-pending^="columns:"]')).toBeNull();
      el().querySelector<HTMLInputElement>('input[value="measure:kg/"]')!.click();
      fixture.detectChanges();
      byText('Guardar decisión')!.click();
      const saved = await accept('PATCH', '/decisions/90', { status: 'ready', can_confirm: true, decisions: [] });
      expect(saved.request.body).toEqual({ revision: 5, value: 'measure:kg/' });
    });

    it('preguntas respondidas: resumidas con «Cambiar»; de seis se ven cinco hasta pedir todas', async () => {
      await open({ decisions: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => decided(id, 'duplicate')) });
      const lines = (): number => el().querySelectorAll('[data-testid="answered"] li').length;
      expect(text('#import-answered-title')).toBe('Ya respondiste');
      expect(lines()).toBe(5);
      el().querySelector<HTMLButtonElement>('[data-testid="answered-all"] button')!.click();
      fixture.detectChanges();
      expect(lines()).toBe(6);
      expect(el().querySelectorAll('[data-testid="answered"] [data-change]').length).toBe(6);
      expect(el().querySelector('app-import-decision-card')).toBeNull();
    });

    it('tema oscuro: tarjetas, tabla y barra toman el fondo del tema y su texto se lee', async () => {
      const root = document.documentElement;
      const before = root.getAttribute('data-theme');
      try {
        await open({ tables: [importTableFixture(), customers] });
        const parts = ['[data-module="10"]', 'app-import-action-bar > div'];
        const look = (): string[] => parts.map((selector) => getComputedStyle(el().querySelector(selector)!).backgroundColor);
        root.setAttribute('data-theme', 'light');
        const light = look();
        root.setAttribute('data-theme', 'dark');
        await new Promise((resolve) => setTimeout(resolve, 250));
        look().forEach((color, i) => {
          expect(color).withContext(parts[i]).not.toBe(light[i]);
          expect(brightness(color)).withContext(parts[i]).toBeLessThan(60);
        });
        expect(brightness(getComputedStyle(el().querySelector('[data-module="10"] .font-semibold')!).color)).toBeGreaterThan(180);
        expect(brightness(getComputedStyle(el().querySelector('h1')!).color)).toBeGreaterThan(180);
      } finally {
        if (before === null) root.removeAttribute('data-theme');
        else root.setAttribute('data-theme', before);
      }
    });

    it('celular (390 px): primero la pregunta, luego las filas en tarjetas, y nada se sale de la pantalla', async () => {
      wide.set(false);
      await open({ status: 'needs_input', can_confirm: false, decisions: [importDecisionFixture()] });
      el().style.width = '390px';
      fixture.detectChanges();
      const top = (selector: string): number => el().querySelector(selector)!.getBoundingClientRect().top;
      expect(top('app-import-decision-card')).toBeLessThan(top('.rows-area'));
      expect(el().querySelector('table')).toBeNull();
      expect(el().querySelectorAll('[role="list"] [role="listitem"]').length).toBe(2);
      for (const node of el().querySelectorAll<HTMLElement>('.layout > *, app-import-action-bar')) {
        expect(node.scrollWidth).withContext(node.className || node.tagName).toBeLessThanOrEqual(398);
      }
      el().style.width = '';
    });
  });

  /**
   * Como dueño que vuelve a subir su lista, en Revisar, quiero elegir qué hacer
   * con cada repetido, o con todos a la vez, para poner al día mi tienda.
   */
  describe('elegir qué hacer con los repetidos (u6-18, §18.4.3)', () => {
    useImportChoices();

    const none = { update: 0, replace: 0, create_separate: 0, keep: 0 };
    type Choices = Partial<typeof none>;
    const table = (create: number, existing: Choices, possible: Choices, total = 80) => {
      const sum = (key: keyof typeof none): number => (existing[key] ?? 0) + (possible[key] ?? 0);
      const all = (group: Choices): number => Object.values(group).reduce((a, b) => a + b, 0);
      return importTableFixture({
        counts: importCountsFixture({
          total,
          create,
          update: sum('update') + sum('replace'),
          skip: sum('keep'),
          error: sum('create_separate'),
          warning: sum('update') + sum('replace') + sum('keep'),
        }),
        existing: {
          existing: all(existing),
          possible: all(possible),
          other_store: 0,
          choices: { existing: { ...none, ...existing }, possible: { ...none, ...possible }, other_store: none },
        },
      });
    };
    const group = (key: string): HTMLElement => el().querySelector(`[data-group="${key}"]`)!;
    const option = (choice: string, scope: ParentNode): HTMLButtonElement =>
      scope.querySelector<HTMLButtonElement>(`[data-choice-value="${choice}"]`)!;
    const rowOf = (n: number): HTMLElement => el().querySelector(`[data-row="Productos!${n}"]`)!;

    it('«Actualizar» para todos con 28 repetidos y 3 posibles: cambian 28 y los 3 siguen; elegidos aparte, cambian los 3', async () => {
      server.rows['10'] = [importRepeatedFixture(2)];
      await open({ tables: [table(49, { keep: 28 }, { keep: 3 })] });
      expect(group('existing').textContent).toContain('28 ya existen: mismo código o documento');
      expect(group('possible').textContent).toContain('3 posibles repetidos: solo se llaman igual');
      expect(el().querySelector('[data-group="other_store"]')).toBeNull();
      expect(option('keep', group('existing')).getAttribute('aria-pressed')).toBe('true');

      option('update', group('existing')).click();
      const known = await accept(
        'PATCH',
        '/tables/10/rows/existing-choice',
        { tables: [table(49, { update: 28 }, { keep: 3 })] },
        { updated: 28, left: 0 },
      );
      expect(known.request.body).toEqual({ revision: 5, choice: 'update', match: 'existing' });
      expect(option('update', group('existing')).getAttribute('aria-pressed')).toBe('true');
      expect(option('keep', group('possible')).getAttribute('aria-pressed')).toBe('true');
      expect(text('[data-summary="update"]')).toContain('28');
      expect(text('[data-summary="possible"]')).toContain('3 se dejan como están');
      expect(el().querySelector('[data-summary="existing"]')).toBeNull();
      expect(text('[data-testid="saved"]')).toBe('Guardado: 28 filas: Actualizar');

      option('update', group('possible')).click();
      const alike = await accept(
        'PATCH',
        '/tables/10/rows/existing-choice',
        { tables: [table(49, { update: 28 }, { update: 2, keep: 1 })] },
        { updated: 2, left: 1 },
      );
      expect(alike.request.body).toEqual({ revision: 6, choice: 'update', match: 'possible' });
      expect(text('[data-group="possible"] [data-testid="choice-now"]')).toBe('2 se actualizan · 1 se deja como está');
      expect(toast.info).toHaveBeenCalledOnceWith(jasmine.stringContaining('1 fila no admite esa opción'));
      // Los repetidos no se cuentan como dudas, cualquiera sea su opción.
      expect(pill('warning')).toBeNull();
    });

    it('una fila pasa a «Crear aparte»: pide su código, lleva a la celda y al escribirlo se crea', async () => {
      const updated = importRepeatedFixture(3, { action: 'update', existing_choice: 'update' });
      server.rows['10'] = [importRowFixture(2), updated];
      await open({ tables: [table(50, { update: 29 }, { keep: 1 })] });
      expect(option('update', rowOf(3)).getAttribute('aria-pressed')).toBe('true');
      expect(rowOf(2).querySelector('app-import-row-choice')).toBeNull();

      const message = 'El SKU SKU-3 ya está en uso. Escribe otro para crearlo aparte.';
      const waiting = importRepeatedFixture(3, {
        action: 'error',
        status: 'error',
        existing_choice: 'create_separate',
        issues: [{ field: 'sku', code: 'separate_key_in_use', message, severity: 'error' }],
        cells: [
          { column: '0', value: 'Producto 3' },
          { column: '1', value: 'SKU-3', error: { code: 'separate_key_in_use', message } },
          { column: '2', value: '1000' },
        ],
      });
      const separate = option('create_separate', rowOf(3));
      separate.focus();
      separate.click();
      server.rows['10'] = [importRowFixture(2), waiting];
      const apart = await accept(
        'PATCH',
        '/tables/10/rows/Productos!3/existing-choice',
        { tables: [table(50, { update: 28, create_separate: 1 }, { keep: 1 })] },
        { updated: 1, left: 0, row: waiting },
      );
      expect(apart.request.body).toEqual({ revision: 5, choice: 'create_separate' });
      // El foco no se pierde al volver la respuesta.
      expect(document.activeElement).toBe(option('create_separate', rowOf(3)));
      expect(rowOf(3).textContent).toContain('Falta un código propio');
      expect(rowOf(3).textContent).toContain(message);

      rowOf(3).querySelector<HTMLButtonElement>('[data-testid="write-key"]')!.click();
      await settle();
      fixture.detectChanges();
      await settle();
      const editor = el().querySelector<HTMLInputElement>('[data-editor]')!;
      expect(document.activeElement).toBe(editor);
      expect(editor.value).toBe('SKU-3');
      editor.value = 'NUEVO-3';
      editor.dispatchEvent(new Event('input'));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      server.rows['10'] = [importRowFixture(2), importRowFixture(3)];
      const edit = await accept('PATCH', '/tables/10/rows/Productos!3', { tables: [table(51, { update: 28 }, { keep: 1 })] });
      expect(edit.request.body.cells).toEqual({ '1': 'NUEVO-3' });
      expect(text('[data-summary="create"]')).toContain('51');
      expect(text('[data-summary="update"]')).toContain('28');
      expect(primary().textContent).toContain('Cargar 79 productos');
    });

    it('un producto con tallas cambia completo y se dice; «Reemplazar» se cuenta aparte', async () => {
      server.rows['10'] = [importRepeatedFixture(3)];
      await open({ tables: [table(50, { keep: 30 }, {})] });
      option('replace', rowOf(3)).click();
      await accept(
        'PATCH',
        '/tables/10/rows/Productos!3/existing-choice',
        { tables: [table(50, { replace: 3, keep: 27 }, {})] },
        { updated: 3, left: 0, row: importRepeatedFixture(3, { action: 'update', existing_choice: 'replace' }) },
      );
      expect(text('[data-testid="saved"]')).toContain('fila 3: Reemplazar. También en 2 filas más del mismo producto');
      expect(text('[data-summary="replace"]')).toContain('3');
      expect(el().querySelector('[data-summary="update"]')).toBeNull();
      expect(pill('update')!.textContent).toContain('Se actualizan o reemplazan');
    });

    it('sin permiso de actualizar: dice cuál falta y la opción vuelve a la guardada', async () => {
      server.rows['10'] = [importRepeatedFixture(3)];
      await open({ tables: [table(50, { keep: 30 }, {})] });
      option('update', rowOf(3)).click();
      await settle();
      http
        .expectOne((req) => req.method === 'PATCH')
        .flush(
          { error_code: 'SYS_FORBIDDEN_001', message: 'No tienes permiso para actualizar Productos.', details: { target: 'products' } },
          { status: 403, statusText: 'x' },
        );
      await answerReads();
      expect(toast.error).toHaveBeenCalledOnceWith('No tienes permiso para actualizar Productos.');
      expect(option('keep', rowOf(3)).getAttribute('aria-pressed')).toBe('true');
    });

    it('en el teléfono, la opción va dentro de la tarjeta y «Escribir SKU» abre sus datos', async () => {
      wide.set(false);
      server.rows['10'] = [
        importRepeatedFixture(3, {
          action: 'error',
          status: 'error',
          existing_choice: 'create_separate',
          issues: [{ field: 'sku', code: 'separate_key_in_use', message: 'El SKU SKU-3 ya está en uso.', severity: 'error' }],
        }),
      ];
      await open({ tables: [table(50, { create_separate: 1, keep: 29 }, {})] });
      const card = el().querySelector<HTMLElement>('[role="listitem"]')!;
      expect(option('create_separate', card).getAttribute('tabindex')).toBeNull();
      card.querySelector<HTMLButtonElement>('[data-testid="write-key"]')!.click();
      await settle();
      fixture.detectChanges();
      expect(el().querySelectorAll('app-import-row-form input').length).toBe(3);
    });

    it('cada grupo y cada fila tienen nombre propio, y ningún id se repite', async () => {
      server.rows['10'] = [importRepeatedFixture(3), importRepeatedFixture(4)];
      await open({ tables: [table(50, { keep: 27 }, { keep: 3 })] });
      const holders = Array.from(el().querySelectorAll('app-import-choice-pills [role="group"]'));
      expect(holders.length).toBe(4);
      for (const holder of holders) {
        const ids = holder.getAttribute('aria-labelledby')?.split(' ') ?? [];
        const name = holder.getAttribute('aria-label') ?? ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
        expect(name.trim()).not.toBe('');
      }
      const ids = Array.from(el().querySelectorAll('[id]')).map((node) => node.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(el().querySelectorAll('table [tabindex="0"]').length).toBe(1);
      expect(el().querySelector('table [data-choice-value]:not([tabindex="-1"])')).toBeNull();
    });
  });

  it('cuando hay hojas contables diferidas, muestra en Revisión que quedan en solo consulta (B1)', async () => {
    await open({
      tables: [
        importTableFixture(),
        importTableFixture({
          table_id: '20',
          locator: 'Saldos iniciales',
          target: null,
          deferred_kind: 'opening_balances',
        }),
        importTableFixture({
          table_id: '21',
          locator: 'Gastos',
          target: null,
          deferred_kind: 'expenses',
        }),
      ],
    });
    const notice = el().querySelector<HTMLElement>('[data-testid="accounting-deferred-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('todavía no cambian tu contabilidad');
    expect(notice!.textContent).toContain('Saldos iniciales');
    expect(notice!.textContent).toContain('Gastos');
  });
});

import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, type TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { type WritableSignal, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { NEVER, of } from 'rxjs';

import { environment } from '../../../../../../../../../environments/environment';
import { SubscriptionAccessService } from '../../../../../../../../core/services/subscription-access.service';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../../shared/constants/import-decisions';
import { IMPORT_DEFERRED_KINDS, type ImportDecisionView, type ImportSplitView } from '../../../../../../../../shared/constants/imports-contract';
import { ChartAccountLookupService } from '../../../../../../../../shared/services/chart-account-lookup.service';
import { IMPORT_PANEL_SCREEN, IMPORT_WIDE_SCREEN } from '../../../components/import-table-editor/table-editor-model';
import { ImportsHeaderComponent } from '../../../components/imports-header/imports-header.component';
import { ImportProgressSse } from '../../../services/import-progress.sse';
import { ImportReviewApi, type ImportReviewColumns, type ImportReviewRow, type ImportReviewTable, type ImportReviewView, type ImportRowErrorGroup } from '../../../services/review.api';
import { ImportRunStore } from '../../../state/import-run.store';
import { importConsentFixture, importSourceFixture, openImportAiScope, pagesTo } from '../../../state/import-run.testing';
import { ReviewStepComponent } from './review-step.component';
import {
  importColumnsFixture,
  importCountsFixture,
  importDecisionFixture,
  importErrorGroupsFixture,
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
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const ok = <T>(data: T) => ({ success: true, data });
const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const photo = importSourceFixture({ file_name: 'lista.jpg', format: 'image', pages_total: 1, pages_unread: [1] });
const invoicePdf = importSourceFixture({ file_name: 'factura.pdf', format: 'pdf', pages_total: 2, pages_done: 2 });
const split = (patch: Partial<ImportSplitView> = {}): ImportSplitView => ({
  group_id: 'g',
  part: 2,
  total: 2,
  requested: true,
  siblings: [{ public_id: 'imp_parte_1', number: 122, part: 1, status: 'ready' }],
  ...patch,
});

/**
 * Como dueño de una tienda, en Revisar, quiero resolver lo que falta —
 * decisiones, páginas, fotos y documentos — y cargar sin sorpresas.
 */
describe('Revisar completo (u5-03, §14.4 · §14.5 · fila u5-03 de §14.13)', () => {
  let fixture: ComponentFixture<ReviewStepComponent>;
  let http: HttpTestingController;
  let store: ImportRunStore;
  let toast: jasmine.SpyObj<ToastService>;
  let wide: WritableSignal<boolean>;
  let panel: WritableSignal<boolean>;
  let closeScope: (() => void) | null;
  let server: { view: ImportReviewView; rows: Record<string, ImportReviewRow[]>; columns: Record<string, ImportReviewColumns>; counts: Record<string, number>; groups?: ImportRowErrorGroup[]; left?: number; rowsFail?: boolean; editsLost?: number };
  let queries: string[];

  beforeEach(() => {
    wide = signal(true);
    panel = signal(true);
    closeScope = null;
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
        { provide: IMPORT_PANEL_SCREEN, useFactory: () => panel },
        { provide: SubscriptionAccessService, useValue: { getAiUsageReport: () => Promise.resolve({ periodStart: null, consumption: null }) } },
        ...importReviewProviders(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
    server = { view: importReviewFixture(), rows: {}, columns: {}, counts: {} };
    queries = [];
  });
  afterEach(() => {
    closeScope?.();
    http.verify({ ignoreCancelled: true });
  });

  const el = (): HTMLElement => fixture.nativeElement;
  const flat = (node: Element | null | undefined): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const text = (selector: string): string => flat(el().querySelector(selector));
  const strip = (key: string): HTMLElement | null => el().querySelector(`[data-pending="${key}"]`);
  const buttons = (scope: ParentNode = el()): HTMLButtonElement[] => Array.from(scope.querySelectorAll('button'));
  const byText = (label: string, scope: ParentNode = el()): HTMLButtonElement | undefined =>
    buttons(scope).find((button) => flat(button).includes(label));
  const answered = (): HTMLElement => el().querySelector('[data-testid="answered"]')!;
  const primary = (): HTMLButtonElement => el().querySelector('[data-testid="primary"] button')!;
  const dialog = (selector: string): HTMLElement => el().querySelector(`${selector} [role="dialog"]`)!;

  /** Responde las lecturas con el estado de `server`; las ediciones quedan para el caso. */
  const answerReads = async (): Promise<void> => {
    for (let i = 0; i < 7; i++) {
      await settle(2);
      fixture.detectChanges();
      for (const request of http.match((req) => req.method === 'GET')) {
        if (request.cancelled) continue;
        const { url, params } = request.request;
        const table = /tables\/(\w+)\//.exec(url)?.[1] ?? '';
        if (url === RUN) request.flush(ok(server.view));
        else if (/\/pages\/\d+$/.test(url)) request.flush(ok({ image_url: PIXEL }));
        else if (!url.startsWith(RUN)) request.flush(ok([]));
        else if (url.endsWith('/columns')) request.flush(ok(server.columns[table] ?? importColumnsFixture({ table_id: table })));
        else if (url.endsWith('/relation-preview')) {
          queries.push(params.toString());
          request.flush(ok({ matched_count: 18, new_count: 6 }));
        } else if (server.rowsFail) request.flush({ message: 'x' }, { status: 500, statusText: 'x' });
        else {
          queries.push(params.toString());
          let rows = server.rows[table] ?? [importRowFixture(2), importRowFixture(3)];
          if (params.get('action') === 'error') rows = rows.filter((row) => row.action === 'error');
          if (params.get('doubtful') === 'true') rows = rows.filter((row) => row.cells.some((cell) => cell.doubt));
          const total = server.counts['*'];
          const size = Number(params.get('page_size'));
          const page = Number(params.get('page') ?? 1);
          request.flush(
            ok(
              importRowsFixture(size === 1 ? rows.slice(page - 1, page) : rows, {
                table_id: table,
                revision: server.view.revision,
                page,
                page_size: size,
                total: total ?? rows.length,
                error_groups: params.get('action') === 'error' ? (server.groups ?? importErrorGroupsFixture(rows, server.counts)) : undefined,
                error_groups_left: params.get('action') === 'error' ? server.left : undefined,
              }),
            ),
          );
        }
      }
    }
    await settle();
    fixture.detectChanges();
  };
  const open = async (patch: Partial<ImportReviewView> = {}, place: HTMLElement = document.body): Promise<void> => {
    server.view = importReviewFixture(patch);
    const loading = store.load(server.view.public_id);
    http.expectOne(RUN).flush(ok(server.view));
    await loading;
    fixture = TestBed.createComponent(ReviewStepComponent);
    place.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await answerReads();
  };
  /** Cuántas correcciones se irían; responde lo pendiente y dice por qué páginas preguntó. */
  const answerEditsLost = async (): Promise<string[]> => {
    const found = http.match((req) => req.method === 'GET' && req.url === `${RUN}/edits-lost`);
    for (const request of found) request.flush(ok({ edits_lost: server.editsLost ?? 0 }));
    if (found.length) await settle();
    fixture.detectChanges();
    return found.map(({ request }) => request.params.toString());
  };
  const accept = async (method: string, path: string, next: Partial<ImportReviewView> = {}, answer: object = {}): Promise<TestRequest> => {
    await settle();
    await answerEditsLost();
    const request = http.expectOne((req) => req.method === method && req.url === `${RUN}${path}`);
    server.view = { ...server.view, ...next, revision: server.view.revision + 1 };
    request.flush(ok({ revision: server.view.revision, updated: 1, ...answer }));
    await answerReads();
    return request;
  };
  const press = async (button: HTMLButtonElement | undefined): Promise<void> => {
    button!.click();
    await settle();
    fixture.detectChanges();
  };
  const choose = (scope: ParentNode, index: number, label: string): void => {
    const select = scope.querySelectorAll('select')[index];
    select.selectedIndex = Array.from(select.options).findIndex((option) => option.text.trim() === label);
    expect(select.selectedIndex).withContext(label).toBeGreaterThanOrEqual(0);
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  const solids = (): string[] =>
    Array.from(el().querySelectorAll<HTMLButtonElement>('app-button button, app-empty-state button'))
      .filter((button) => !button.closest('[role="dialog"]'))
      .filter((button) => /vx-btn--solid|vx-ai-button/.test(button.className))
      .map(flat);

  it('caso mínimo: solo título, archivos plegado, barra de la tabla y filas', async () => {
    await open();
    expect(text('h1')).toBe('Encontré 3 productos');
    expect(el().querySelector('app-import-files-panel [data-source]')).toBeNull();
    expect(el().querySelector('table[role="grid"]')).not.toBeNull();
    for (const absent of [
      '[data-pending]', 'app-import-decision-card', 'app-scrollable-tabs', 'app-import-document-header', '[data-node]',
      'app-import-filter-pills button', 'app-import-ai-usage-chip', 'app-import-page-viewer aside',
    ]) {
      expect(el().querySelector(absent)).withContext(absent).toBeNull();
    }
    expect(solids().length).toBeLessThanOrEqual(1);
    expect(primary().disabled).toBeFalse();
    expect(byText('Ver documento')).toBeUndefined();
  });

  describe('decisiones', () => {
    const resolved = (patch: Partial<ImportDecisionView> = {}): ImportDecisionView =>
      importDecisionFixture({ status: 'resolved', chosen: 'keep_last', chosen_by: 'suggested', suggested: 'keep_last', ...patch });

    it('duplicados con sugerencia no cuentan; «Cambiar» y flechas no guardan, elegir guarda, pliega y deja el foco en «Cambiar»', async () => {
      await open({ decisions: [resolved()] });
      expect(el().querySelector('#import-decisions-title')).toBeNull();
      expect(text('[data-testid="counters"]')).toBe('Sin pendientes');
      expect(text('#import-answered-title')).toBe('Lo que ya reconocí');
      await press(byText('Cambiar', answered()));
      await settle();
      const card = el().querySelector<HTMLElement>('app-import-decision-card')!;
      expect(document.activeElement).toBe(card.querySelector('h3'));
      const first = byText('Quedarme con la primera', card)!;
      first.focus();
      for (const key of ['ArrowRight', 'ArrowDown', 'Tab']) first.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await settle();
      http.expectNone((req) => req.method === 'PATCH');

      first.click();
      const saved = await accept('PATCH', '/decisions/90', { decisions: [resolved({ chosen: 'keep_first', chosen_by: 'user' })] });
      expect(saved.request.body).toEqual({ revision: 5, value: 'keep_first' });
      expect(el().querySelector('app-import-decision-card')).toBeNull();
      expect(text('[data-testid="saved"]')).toBe('Guardado: Duplicados: Quedarme con la primera');
      expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Cambiar Duplicados');
    });

    it('con otra tarjeta abierta, el foco pasa a ella', async () => {
      const other = importDecisionFixture({ id: '91', kind: 'segment', options: [{ value: '7', label: 'Frecuentes' }, { value: '8', label: 'Mayoristas' }] });
      await open({ status: 'needs_input', can_confirm: false, decisions: [importDecisionFixture(), other] });
      byText('Quedarme con la última')!.click();
      await accept('PATCH', '/decisions/90', { decisions: [resolved({ chosen_by: 'user' }), other] });
      expect(document.activeElement).toBe(strip('decision:91')!.querySelector('h3'));
      byText('Mayoristas')!.click();
      expect((await accept('PATCH', '/decisions/91', { decisions: [] })).request.body).toEqual({ revision: 6, value: '8' });
    });

    it('una hoja sin reconocer se pregunta desde el panorama, y «Clientes» le pone su módulo', async () => {
      const unknown = importTableFixture({ table_id: '11', locator: 'Hoja2', target: null });
      await open({
        status: 'needs_input',
        can_confirm: false,
        tables: [importTableFixture(), unknown],
        decisions: [
          importDecisionFixture({
            kind: 'target',
            table_id: '11',
            options: [{ value: 'customers', label: 'Clientes' }, { value: 'none', label: 'No importar esta hoja' }],
          }),
        ],
      });
      expect(text('#import-decisions-title')).toBe('Te hago una pregunta');
      expect(flat(el().querySelector('app-import-decision-card'))).toContain('¿Qué datos tiene «Hoja2»?');
      byText('Clientes', el().querySelector('app-import-decision-card')!)!.click();
      await accept('PATCH', '/decisions/90', { decisions: [], tables: [importTableFixture(), { ...unknown, target: 'customers' }] });
      expect(flat(el().querySelector('[data-module="11"]'))).toContain('Clientes');
    });

    it('un formato sugerido se ve en «Columnas» y entre las decisiones tomadas, sin contar', async () => {
      const format = resolved({
        kind: 'format', column: '0', chosen: 'dmy', suggested: 'dmy',
        options: [{ value: 'dmy', label: 'Día/mes/año' }, { value: 'mdy', label: 'Mes/día/año' }],
      });
      await open({ decisions: [format] });
      expect(text('[data-testid="counters"]')).toBe('Sin pendientes');
      expect(byText('Cambiar', answered())).toBeDefined();
      await press(byText('Columnas'));
      await answerReads();
      expect(dialog('app-import-column-mapper').textContent).toContain('Día/mes/año');
    });

    it('en Stock, «Qué hacer» y la tarjeta son la misma decisión: nada elegido hasta responder, y al responder cambia', async () => {
      // «Conteo» se enciende con la fase que cambia lo que ya existe (D21).
      const scope = IMPORT_ENABLED_SCOPE as { existing_choices: readonly string[] };
      const before = scope.existing_choices;
      scope.existing_choices = ['keep', 'update'];
      closeScope = () => (scope.existing_choices = before);
      const movement = importDecisionFixture({
        kind: 'movement', impact: 'high', status: 'open',
        options: [{ value: 'initial_stock', label: 'initial_stock' }, { value: 'stock_count', label: 'stock_count' }],
      });
      const stock = importTableFixture({ target: 'inventory_adjustments', movement: 'initial_stock' });
      const whatToDo = (): HTMLSelectElement =>
        el().querySelector<HTMLSelectElement>('[data-testid="table-bar"] select[aria-label="Qué hacer"]')!;
      await open({ status: 'needs_input', can_confirm: false, tables: [stock], decisions: [movement] });
      expect(whatToDo().selectedOptions[0]?.text.trim() ?? '').not.toContain('Stock inicial');

      el().querySelector<HTMLInputElement>('app-import-decision-card input[value="stock_count"]')!.click();
      fixture.detectChanges();
      await press(byText('Guardar decisión'));
      const saved = await accept('PATCH', '/decisions/90', {
        status: 'ready', can_confirm: true,
        tables: [{ ...stock, movement: 'stock_count' }],
        decisions: [{ ...movement, status: 'resolved', chosen: 'stock_count', chosen_by: 'user' }],
      });
      expect(saved.request.body).toEqual({ revision: 5, value: 'stock_count' });
      expect(whatToDo().selectedOptions[0].text).toContain('Conteo');
    });

    it('PUC y desactivados llegan de a una y sin marcar, y se pasa de una a otra sin responder', async () => {
      const options = [{ value: 'seed', label: 'Sembrar' }, { value: 'exclude', label: 'exclude' }];
      await open({
        status: 'needs_input',
        can_confirm: false,
        decisions: [
          importDecisionFixture({ kind: 'puc_seed', impact: 'high', options }),
          importDecisionFixture({ id: '91', kind: 'reactivate_inactive', impact: 'high', options: [{ value: 'reactivate', label: 'Reactivarlos' }, { value: 'keep', label: 'Dejarlos' }] }),
        ],
      });
      for (const [id, place] of [['90', 'Pregunta 1 de 2'], ['91', 'Pregunta 2 de 2'], ['90', 'Pregunta 1 de 2']]) {
        expect(el().querySelectorAll('app-import-decision-card').length).toBe(1);
        expect(strip(`decision:${id}`)).withContext(place).not.toBeNull();
        expect(text('[data-testid="question-of"]')).toContain(place);
        expect(el().querySelectorAll('app-import-decision-card input:checked').length).toBe(0);
        await press(el().querySelector<HTMLButtonElement>('button[aria-label="Pregunta siguiente"]')!);
      }
      expect(primary().disabled).toBeFalse();
    });

    it('contabilidad sin configurar: dice qué falta y lleva a Contabilidad', async () => {
      await open({
        status: 'needs_input',
        can_confirm: false,
        decisions: [importDecisionFixture({ kind: 'fiscal_not_ready', table_id: null, options: [], details: { missing: ['Periodo abierto'] } })],
      });
      const card = strip('decision:90')!;
      expect(flat(card)).toContain('Periodo abierto');
      expect(card.querySelector('a')!.getAttribute('href')).toBe('/admin/accounting');
      await press(primary());
      expect(document.activeElement).toBe(card);
    });

    it('muchas importaciones abiertas: se descarta otra desde la tarjeta, con confirmación', async () => {
      await open({
        status: 'needs_input',
        can_confirm: false,
        decisions: [
          importDecisionFixture({
            kind: 'staging_capacity',
            table_id: null,
            options: [],
            details: { live_rows: 90_000, runs: [{ public_id: 'imp_9', number: 9, rows: 80_000 }] },
          }),
        ],
      });
      const card = strip('decision:90')!;
      expect(flat(card)).toContain('Tienes 90.000 filas en importaciones abiertas');
      expect(flat(card.querySelector('a'))).toBe('Abrir la importación #9 · 80.000 filas');
      await press(card.querySelector<HTMLButtonElement>('button[aria-label="Descartar la importación #9"]')!);
      http.expectNone((req) => req.method === 'POST');
      await press(byText('Descartar', dialog('app-confirmation-modal')));
      http.expectOne(`${environment.apiUrl}/store/imports/imp_9/cancel`).flush(ok({}));
      await answerReads();
      expect(toast.info).toHaveBeenCalledOnceWith('Descartaste la importación #9');
      await press(byText('Reintentar análisis'));
      http.expectOne(`${RUN}/analyze`).flush(ok({ status: 'analyzing', revision: 6 }));
      server.view = { ...server.view, status: 'analyzing', revision: 6 };
      await answerReads();
    });
  });

  describe('partes de una importación dividida', () => {
    const limited = importSourceFixture({
      status: 'pending_analysis',
      row_limit: { rows: 73_412, max: 50_000, split_max: 100_000, can_split: null, reason: 'Tu archivo tiene 73.412 filas' },
    });

    it('«Dividir en 2 importaciones» desde Archivos: divide, y ya no se ofrece', async () => {
      await open({ status: 'needs_input', can_confirm: false, tables: [], sources: [limited] });
      byText('Dividir en 2 importaciones')!.click();
      await settle();
      const request = http.expectOne(`${RUN}/split`);
      server.view = { ...server.view, status: 'analyzing', revision: 6, split: split({ part: 1 }) };
      request.flush(ok({ public_id: 'imp_test_1' }));
      await answerReads();
      expect(byText('Dividir en 2 importaciones')).toBeUndefined();
      expect(el().querySelector('[data-pending^="row_limit"]')).toBeNull();
    });

    it('parte 2 con la 1 sin cargar: lo dice, enlaza la 1 y no deja cargar', async () => {
      await open({ can_confirm: false, split: split({ blocked_by_part: 1 }) });
      expect(text('[data-testid="part"]')).toBe('· Parte 2 de 2');
      expect(flat(strip('split'))).toContain('Carga primero la parte 1: esta parte usa registros que se crean allí');
      expect(strip('split')!.querySelector('a')!.getAttribute('href')).toBe('/admin/settings/imports/imp_parte_1');
      const asked = jasmine.createSpy('confirmRequested');
      fixture.componentInstance.confirmRequested.subscribe(asked);
      expect(primary().disabled).toBeFalse();
      await press(primary());
      expect(asked).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(strip('split'));
    });

    it('la parte 1 enlaza a su hermana', async () => {
      await open({ split: split({ part: 1, siblings: [{ public_id: 'imp_parte_2', number: 124, part: 2, status: 'ready' }] }) });
      expect(text('[data-testid="sibling"]')).toBe('Ir a la parte 2 (importación #124)');
      expect(strip('split')).toBeNull();
    });

    it('un archivo que no se pudo dividir: el motivo, «Subir versión reducida» y «Descartar importación»', async () => {
      const source = { ...limited, row_limit: { ...limited.row_limit!, can_split: false } };
      await open({
        status: 'needs_input',
        can_confirm: false,
        tables: [],
        sources: [source],
        decisions: [importDecisionFixture({ kind: 'row_limit', table_id: null, options: [], details: { reason: 'un documento queda partido' } })],
      });
      const card = strip('decision:90')!;
      expect(flat(card)).toContain('No pudimos dividir tu archivo: un documento queda partido');
      const picker = el().querySelector<HTMLInputElement>('input[data-corrected]')!;
      spyOn(picker, 'click');
      await press(byText('Subir versión reducida', card));
      expect(picker.click).toHaveBeenCalledTimes(1);
      await press(byText('Descartar importación', card));
      expect(store.discardOpen()).toBeTrue();
      store.discardOpen.set(false);
    });

    it('un archivo muy grande dice qué se puede hacer con él y envía la opción elegida (u6-12)', async () => {
      const reason = 'Este archivo es muy grande para cargarlo en una sola importación.';
      const source = { ...limited, row_limit: { ...limited.row_limit!, can_split: false, reason, large_options: ['archive' as const, 'periods' as const] } };
      await open({
        status: 'needs_input',
        can_confirm: false,
        tables: [],
        sources: [source],
        decisions: [importDecisionFixture({ kind: 'row_limit', table_id: null, options: [], details: { reason, large_options: ['archive', 'periods'] } })],
      });
      const card = strip('decision:90')!;
      expect(flat(card)).toContain(reason);
      expect(flat(card)).not.toContain('No pudimos dividir');
      expect(flat(card)).toContain('Guardar todo para consulta');
      const choose = spyOn(store, 'chooseLarge').and.resolveTo();
      await press(byText('Cargar los asientos por periodos', card));
      expect(choose).toHaveBeenCalledOnceWith('periods');
    });
  });

  describe('errores agrupados', () => {
    const wrong = (n: number): ImportReviewRow =>
      importRowFixture(n, {
        action: 'error',
        status: 'error',
        cells: [
          { column: '0', value: `Producto ${n}` },
          { column: '1', value: `SKU-${n}` },
          { column: '2', value: '', error: { code: 'required', message: 'precio vacío' } },
        ],
        issues: [{ field: 'base_price', code: 'required', message: 'precio vacío', severity: 'error' }],
      });
    const openErrors = async (): Promise<void> => {
      server.rows['10'] = Array.from({ length: 50 }, (_, index) => wrong(index + 2));
      server.counts = { '*': 212, base_price: 212 };
      await open({ tables: [importTableFixture({ counts: importCountsFixture({ total: 300, create: 88, error: 212 }) })] });
      await press(el().querySelector<HTMLButtonElement>('[data-filter="error"]')!);
      await answerReads();
    };
    const fixed = { tables: [importTableFixture({ counts: importCountsFixture({ total: 300, create: 300 }) })] };

    it('«Poner el mismo valor a las 212» cuenta todas las páginas y deja 0 errores con un solo envío', async () => {
      await openErrors();
      expect(el().textContent).toContain('212 filas: precio vacío');
      await press(byText('Poner el mismo valor a las 212'));
      const modal = dialog('app-import-bulk-value-modal');
      expect(flat(modal)).toContain('Precio para 212 filas');
      const input = modal.querySelector('input')!;
      input.value = '15000';
      input.dispatchEvent(new Event('input'));
      await press(byText('Aplicar a 212 filas', modal));
      server.rows = {};
      server.counts = {};
      const bulk = await accept('PATCH', '/tables/10/rows/bulk', fixed, { updated: 212 });
      expect(bulk.request.body).toEqual({
        revision: 5,
        filter: { error_code: 'required', column: '2' },
        set: { column: '2', value: '15000' },
      });
      expect(text('[data-testid="counters"]')).toBe('Sin pendientes');
    });

    it('«Excluir estas 212 filas» también es un solo envío', async () => {
      await openErrors();
      byText('Excluir estas 212 filas')!.click();
      server.rows = {};
      server.counts = {};
      const bulk = await accept('PATCH', '/tables/10/rows/bulk', fixed);
      expect(bulk.request.body).toEqual({ revision: 5, filter: { error_code: 'required', column: '2' }, exclude: true });
    });
  });

  describe('documentos', () => {
    const invoice = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable =>
      importTableFixture({
        extracted_by: 'pdf_text',
        layout: 'raw',
        document_header: {
          fields: [
            { key: 'nit', label: 'NIT', value: '900123456', extracted_by: 'pdf_text', required: true },
            { key: 'invoice_number', label: 'Número de factura', value: 'FV-1', extracted_by: 'pdf_text', required: false },
            { key: 'total', label: 'Total', value: '90000', extracted_by: 'pdf_text', required: false },
          ],
        },
        document_check: { doubtful_rows: 1, empty_columns: [], header_doubts: [] },
        counts: importCountsFixture({ total: 2, create: 2 }),
        ...patch,
      });

    it('«Con dudas» trae la fila con su motivo, y el total sin comparar se avisa en los datos del documento', async () => {
      server.rows['10'] = [
        importRowFixture(2),
        importRowFixture(3, {
          cells: [{ column: '0', value: 'Gorra' }, { column: '1', value: 'G-1' }, { column: '2', value: '20000', confidence: 'low', doubt: { code: 'low_confidence', message: 'La cifra se ve borrosa' } }],
        }),
      ];
      await open({ sources: [invoicePdf], tables: [invoice()] });
      expect(text('app-import-document-header')).toContain('Datos de la factura');
      expect(text('[data-testid="header-warning"]')).toContain('No pudimos comparar el total impreso');
      const pill = el().querySelector<HTMLButtonElement>('[data-filter="warning"]')!;
      expect(flat(pill)).toContain('Con dudas');
      await press(pill);
      await answerReads();
      expect(queries.at(-1)).toContain('doubtful=true');
      expect(pill.getAttribute('aria-pressed')).toBe('true');
      expect(el().querySelectorAll('tr[data-row]').length).toBe(1);
      expect(text('tr[data-row]')).toContain('La cifra se ve borrosa');
    });

    it('sin IA: se corrige el NIT, se une una columna y se llega a «Cargar»', async () => {
      server.columns['10'] = importColumnsFixture({ structural: true, layout_ops: [] });
      const missing = invoice();
      missing.document_header!.fields[0] = { ...missing.document_header!.fields[0], value: '' };
      await open({ ai_plan_enabled: false, can_confirm: false, sources: [invoicePdf], tables: [missing] });
      await press(primary());
      const nit = el().querySelector<HTMLInputElement>('[data-header="nit"] input')!;
      expect(document.activeElement).toBe(nit);
      nit.value = '900123456';
      nit.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      await press(byText('Guardar datos'));
      const header = await accept('PATCH', '/tables/10/header', { tables: [invoice()], can_confirm: true });
      expect(header.request.body).toEqual({ revision: 5, fields: { nit: { value: '900123456' } } });

      await press(byText('Columnas'));
      await press(el().querySelector<HTMLButtonElement>('button[aria-label="Unir «Código» con la siguiente"]')!);
      const layout = await accept('PATCH', '/tables/10/layout', {}, { edits_lost: 2 });
      expect(layout.request.body).toEqual({ revision: 6, ops: [{ op: 'merge', cols: [1, 2] }] });
      expect(toast.info).toHaveBeenCalledOnceWith('Cambiaste la forma de la tabla: se perdieron 2 ediciones');
      expect(primary().textContent).toContain('Cargar 2 productos');
      const asked = jasmine.createSpy('confirmRequested');
      fixture.componentInstance.confirmRequested.subscribe(asked);
      await press(primary());
      expect(asked).toHaveBeenCalledOnceWith('load');
    });

    it('«Ver documento» abre la página junto a las filas y «Excluir página» quita sus filas', async () => {
      await open({ sources: [invoicePdf], tables: [invoice()] });
      await press(byText('Ver documento'));
      await answerReads();
      const aside = el().querySelector<HTMLElement>('app-import-page-viewer aside')!;
      expect(document.activeElement).toBe(aside.querySelector('h2'));
      expect(aside.querySelector('img')!.alt).toBe('Página 1 de factura.pdf');
      byText('Excluir página', aside)!.click();
      const out = await accept('POST', '/sources/1/pages/exclude', {}, { rows_removed: 4 });
      expect(out.request.body).toEqual({ revision: 5, pages: [1] });
      expect(toast.info).toHaveBeenCalledOnceWith('Página excluida: 4 filas quitadas');
      await press(el().querySelector<HTMLButtonElement>('button[aria-label="Ocultar documento"]')!);
      await settle();
      expect(flat(document.activeElement)).toBe('Ver documento');
    });

    describe('dejar páginas por fuera con filas corregidas (u5-41)', () => {
      const lost = (): HTMLElement | null => el().querySelector('app-import-edits-lost-confirm');
      const waiting = importSourceFixture({ ...invoicePdf, pages_unread: [2] });

      it('«Excluir página» con 2 correcciones: lo avisa antes; cancelar no quita nada y confirmar sí', async () => {
        await open({ sources: [invoicePdf], tables: [invoice()] });
        await press(byText('Ver documento'));
        await answerReads();
        server.editsLost = 2;
        await press(byText('Excluir página', el().querySelector('app-import-page-viewer aside')!));
        expect(await answerEditsLost()).toEqual(['source_id=1&pages=1']);
        expect(flat(lost())).toContain('Perderás 2 ediciones');
        http.expectNone(`${RUN}/sources/1/pages/exclude`);
        await press(byText('Cancelar', lost()!));
        expect(lost()).toBeNull();
        http.expectNone(`${RUN}/sources/1/pages/exclude`);

        await press(byText('Excluir página', el().querySelector('app-import-page-viewer aside')!));
        await answerEditsLost();
        await press(byText('Excluir', lost()!));
        const out = await accept('POST', '/sources/1/pages/exclude', {}, { rows_removed: 4 });
        expect(out.request.body).toEqual({ revision: 5, pages: [1] });
        expect(lost()).toBeNull();
      });

      it('sin correcciones no hay paso nuevo; si no se puede saber, no se quita nada y lo dice', async () => {
        await open({ sources: [invoicePdf], tables: [invoice()] });
        await press(byText('Ver documento'));
        await answerReads();
        const aside = el().querySelector<HTMLElement>('app-import-page-viewer aside')!;
        await press(byText('Excluir página', aside));
        http.expectOne((req) => req.url === `${RUN}/edits-lost`).flush({ message: 'x' }, { status: 500, statusText: 'x' });
        await answerReads();
        http.expectNone(`${RUN}/sources/1/pages/exclude`);
        expect(toast.error).toHaveBeenCalledOnceWith('No pudimos revisar si perderías correcciones; intenta de nuevo');
        await press(byText('Excluir página', aside));
        await accept('POST', '/sources/1/pages/exclude', {}, { rows_removed: 4 });
        expect(lost()).toBeNull();
      });

      it('«Seguir sin IA» con 2 correcciones en una página a medio leer: lo avisa antes', async () => {
        await open({
          status: 'needs_input',
          needs_input_reason: 'ai_unavailable',
          ai_plan_enabled: false,
          can_confirm: false,
          tables: [invoice()],
          sources: [waiting],
          available_actions: ['manual_entry', 'skip_ai'],
        });
        server.editsLost = 2;
        await press(byText('Seguir sin IA', strip('ai_unavailable')!));
        expect(await answerEditsLost()).toEqual(['']);
        expect(flat(lost())).toContain('Perderás 2 ediciones');
        http.expectNone(`${RUN}/ai-read`);
        await press(byText('Seguir sin IA', lost()!));
        const skip = http.expectOne(`${RUN}/ai-read`);
        expect(skip.request.body).toEqual({ mode: 'skip', revision: 5 });
        server.view = { ...server.view, status: 'ready', needs_input_reason: null, revision: 6, available_actions: [], sources: [invoicePdf] };
        skip.flush(ok({ revision: 6, status: 'ready', needs_input_reason: null }));
        await answerReads();
        expect(lost()).toBeNull();
      });
    });

    it('solo líneas para un asistente: «Llevar a la orden de compra» navega sin confirmar ni escribir', async () => {
      const url = '/admin/orders/purchase-orders/new?import=imp_test_1';
      await open({
        can_confirm: false,
        tables: [invoice({ target: 'purchase_orders', movement: 'document_lines', delivery: 'assistant', handoff_url: url, document_header: undefined })],
        sources: [invoicePdf],
      });
      expect(flat(primary())).toBe('Llevar a la orden de compra');
      const go = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
      const asked = jasmine.createSpy('confirmRequested');
      fixture.componentInstance.confirmRequested.subscribe(asked);
      await press(primary());
      expect(go).toHaveBeenCalledOnceWith(url);
      expect(asked).not.toHaveBeenCalled();
      http.expectNone((req) => req.method !== 'GET');
    });

    describe('líneas para un asistente con algo pendiente', () => {
      const url = '/admin/inventory/pop?import_run=imp_test_1&table=10';
      // Como las manda el servidor: ninguna fila se carga aquí, así que solo se guardaría el archivo.
      const lines = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable =>
        invoice({
          target: 'document_lines',
          movement: 'document_lines',
          delivery: 'assistant',
          handoff_url: url,
          document_header: undefined,
          counts: importCountsFixture({ total: 2, skip: 2 }),
          ...patch,
        });
      const openLines = async (patch: Partial<ImportReviewView> = {}): Promise<jasmine.Spy> => {
        await open({ can_confirm: false, confirm_mode: 'save_only', tables: [lines()], sources: [invoicePdf], ...patch });
        return spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
      };
      const unreadPage = importSourceFixture({ ...invoicePdf, pages_total: 3, pages_failed_ai: [{ page: 2, code: 'provider_error' }] });

      it('una página que la IA no pudo leer: no navega y el foco va a su franja; excluida, sí navega', async () => {
        const go = await openLines({ sources: [unreadPage], available_actions: ['exclude_pages', 'manual_entry'] });
        expect(flat(primary())).toBe('Llevar a la orden de compra');
        await press(primary());
        expect(go).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(strip('failed_ai'));
        byText('Excluir estas páginas', strip('failed_ai')!)!.click();
        await accept('POST', '/sources/1/pages/exclude', { sources: [invoicePdf] }, { rows_removed: 0 });
        await press(primary());
        expect(go).toHaveBeenCalledOnceWith(url);
      });

      it('una decisión sin responder: no navega y el foco va a su tarjeta', async () => {
        const go = await openLines({ status: 'needs_input', confirm_mode: 'load', decisions: [importDecisionFixture()] });
        await press(primary());
        expect(go).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(strip('decision:90')!.querySelector('h3'));
      });

      it('sin la columna de la cantidad: no navega y el foco va a «Falta…», aunque no haya nada que cargar', async () => {
        server.columns['10'] = importColumnsFixture({
          fields: [{ key: 'quantity', label: 'Cantidad', required: true }],
          required_missing: ['quantity'],
        });
        const go = await openLines();
        await press(primary());
        expect(go).not.toHaveBeenCalled();
        expect(strip('required:10')).not.toBeNull();
        expect(document.activeElement).toBe(strip('required:10'));
      });

      it('el botón de la barra de la tabla sigue el mismo camino', async () => {
        const go = await openLines({ confirm_mode: 'load', tables: [lines(), importTableFixture({ table_id: '11' })], sources: [unreadPage] });
        expect(flat(primary())).toContain('Cargar');
        await press(el().querySelector<HTMLButtonElement>('[data-module="10"]')!);
        await answerReads();
        await press(byText('Llevar a la orden de compra'));
        expect(go).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(strip('failed_ai'));
      });

      it('una tabla a mano vacía avisa una vez y no encierra a la persona', async () => {
        const empty = lines({ table_id: '12', extracted_by: 'manual', locator: 'pág. 2', counts: importCountsFixture({}) });
        const go = await openLines({ tables: [lines(), empty] });
        await press(primary());
        expect(go).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(strip('manual:12'));
        await press(primary());
        expect(go).toHaveBeenCalledOnceWith(url);
      });
    });

    it('compra y remisión para sus asistentes: la barra lleva al documento abierto', async () => {
      const lines = (table_id: string, handoff_url: string): ImportReviewTable =>
        invoice({ table_id, handoff_url, target: 'purchase_orders', movement: 'document_lines', delivery: 'assistant', document_header: undefined });
      await open({
        can_confirm: false,
        tables: [lines('10', '/admin/compra'), lines('11', '/admin/remision')],
        sources: [invoicePdf],
      });
      const go = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
      await press(primary());
      expect(go.calls.mostRecent().args[0]).toBe('/admin/compra');
      fixture.componentInstance.showTable('11');
      await answerReads();
      await press(primary());
      expect(go.calls.mostRecent().args[0]).toBe('/admin/remision');
    });

    it('con productos además de las líneas, las líneas no se suman a «Cargar»', async () => {
      await open({
        tables: [
          importTableFixture(),
          invoice({ table_id: '11', target: 'dispatch_notes' as ImportReviewTable['target'], delivery: 'assistant', handoff_url: '/admin/dispatch-notes/new', document_header: undefined, counts: importCountsFixture({ total: 9, create: 9 }) }),
        ],
        sources: [invoicePdf],
      });
      expect(primary().textContent).toContain('Cargar 3 productos');
    });

    it('factura electrónica: se registra desde Archivos y no tiene pestaña', async () => {
      const xml = importTableFixture({ table_id: '12', locator: 'fv.xml', target: null, received_document: { status: 'pending', action: 'register' } });
      await open({ tables: [importTableFixture(), xml] });
      expect(el().querySelector('app-scrollable-tabs')).toBeNull();
      byText('Registrar en Documentos recibidos')!.click();
      await settle();
      const sent = http.expectOne(`${RUN}/tables/12/received-document`);
      server.view = { ...server.view, revision: 6, tables: [importTableFixture(), { ...xml, received_document: { status: 'registered', action: null, document_id: 3 } }] };
      sent.flush(ok(server.view));
      await answerReads();
      expect(text('[data-testid="received"]')).toContain('Registrada en Documentos recibidos');
      expect(el().querySelector('[data-testid="received"] button')).toBeNull();
    });
  });

  describe('relaciones', () => {
    const orders = importTableFixture({ table_id: '11', target: 'purchase_orders', locator: 'Compras' });
    const relation = { from_table_id: '11', to_target: 'products' as const, from_column: '1', to_field: 'sku', new_count: 6, matched_count: 18, derived_preview: [] };
    const openRelated = async (): Promise<void> => {
      server.columns['11'] = importColumnsFixture({
        table_id: '11',
        columns: [{ column: '1', header: 'Ref', samples: ['CA-1'], field: 'sku', decided_by: 'rule', relation: { to_target: 'products', to_field: 'sku' } }],
      });
      await open({ tables: [importTableFixture(), orders], relations: [relation] });
    };

    it('desde «Relacionar con…», desde «Relaciones» y en el teléfono: «18 coinciden · 6 nuevas» y se guarda', async () => {
      for (const from of ['Relacionar con…', 'Relaciones', 'teléfono']) {
        wide.set(from !== 'teléfono');
        panel.set(from !== 'teléfono');
        await openRelated();
        fixture.componentInstance.showTable('11');
        await answerReads();
        await press(byText(from === 'teléfono' ? 'Relaciones' : from));
        const modal = dialog('app-import-relation-modal');
        expect(modal.querySelector('[data-testid="relation-counts"]')!.textContent).toBe('18 coinciden · 6 nuevas');
        await press(byText('Cambiar', modal));
        await answerReads();
        // Antes de guardar ya dice cuántas coinciden con lo elegido.
        expect(modal.querySelector('[data-testid="relation-preview"]')!.textContent).toBe('18 coinciden · 6 nuevas');
        expect(queries).toContain('column=1&to_target=products&to_field=sku');
        http.expectNone((req) => req.method === 'PATCH');
        byText('Guardar relación', modal)!.click();
        const saved = await accept('PATCH', '/tables/11/relation');
        expect(saved.request.body).toEqual({ revision: 5, column: '1', to_target: 'products', to_field: 'sku' });
        expect(text('[data-testid="saved"]')).toBe('Relación guardada');
        fixture.destroy();
        store.reset();
      }
    });
  });

  describe('páginas e IA', () => {
    const NOTE = 'Las páginas viajan al proveedor de IA y no se usan para entrenar.';
    const preview = (pages: number, patch: object = {}) => ({
      pages: pagesTo(pages).map((n) => ({ source_id: 1, n, mode: 'image' })),
      estimate: { tokens: pages * 1_000, tokens_with_margin: pages * 1_200, plan_month_percent: 1, by_source: [] },
      rows_replaced: 12,
      pages_left: 0,
      edits_lost: 2,
      provider_note: NOTE,
      ...patch,
    });
    beforeEach(() => (closeScope = openImportAiScope()));

    it('36 páginas sin leer por una falla: «Volver a intentar» abre un solo modal y solo confirma con su botón', async () => {
      const failed = pagesTo(36).map((page) => ({ page, code: 'provider_error' as const }));
      await open({
        status: 'needs_input',
        can_confirm: false,
        ai_consent: importConsentFixture({ 1: pagesTo(36) }),
        available_actions: ['retry_pages', 'exclude_pages', 'manual_entry'],
        sources: [importSourceFixture({ file_name: 'escaneo.pdf', format: 'pdf', pages_total: 40, pages_done: 4, pages_failed_ai: failed })],
      });
      const zone = strip('failed_ai')!;
      expect(flat(zone)).toContain('No pudimos leer las págs. 1–36 de escaneo.pdf. La IA no respondió a tiempo');
      expect(buttons(zone).map(flat)).toEqual(['Volver a intentar', 'Excluir estas páginas', 'Escribir a mano']);
      await press(byText('Volver a intentar', zone));
      const dry = http.expectOne(`${RUN}/pages/reread`);
      expect(dry.request.body).toEqual({ revision: 5, selector: 'failed_ai' });
      dry.flush(ok(preview(36)));
      await answerReads();
      expect(el().querySelectorAll('app-confirmation-modal [role="dialog"]').length).toBe(1);
      const modal = dialog('app-import-reread-confirm');
      expect(flat(modal)).toContain('Volver a leer 36 páginas usa ≈ 11 % de tu saldo de IA');
      expect(flat(modal)).toContain(NOTE);
      http.expectNone(`${RUN}/pages/reread`);
      await press(byText('Leer con IA', modal));
      const sent = await accept('POST', '/pages/reread', { status: 'analyzing' });
      expect(sent.request.body).toEqual({ revision: 5, selector: 'failed_ai', confirm_replace: true });
    });

    it('«Mejorar con IA» en una tabla de 2 páginas: una llamada sin gastar, una confirmación y una que confirma', async () => {
      server.rows['10'] = [importRowFixture(1, { row_ref: '1:p1:f1' }), importRowFixture(2, { row_ref: '1:p2:f1' })];
      await open({
        ai_consent: null,
        sources: [invoicePdf],
        tables: [importTableFixture({ extracted_by: 'pdf_text', layout: 'raw' })],
      });
      await press(byText('Columnas'));
      await press(byText('Mejorar con IA', dialog('app-import-column-mapper')));
      await answerReads();
      const dry = http.expectOne(`${RUN}/pages/reread`);
      const pages = [{ source_id: 1, n: 1 }, { source_id: 1, n: 2 }];
      expect(dry.request.body).toEqual({ revision: 5, pages });
      dry.flush(ok(preview(2)));
      await answerReads();
      // Sin permiso de IA dado no se sabe el saldo: el costo se dice sobre lo que trae el plan.
      expect(flat(dialog('app-import-reread-confirm'))).toContain('≈ 1 % del saldo de IA que tu plan trae en un mes');
      await press(byText('Leer con IA', dialog('app-import-reread-confirm')));
      const sent = await accept('POST', '/pages/reread', { status: 'analyzing' });
      expect(sent.request.body).toEqual({ revision: 5, pages, confirm_replace: true });
    });

    for (const [pages, asked] of [[[2], [1, 3]], [[1, 2, 3], []]] as [number[], number[]][]) {
      it(`«Mejorar con IA» deja quietas las páginas excluidas o escritas a mano (${pages.join(', ')} de 3)`, async () => {
        server.rows['10'] = [importRowFixture(1, { row_ref: '1:p1:f1' }), importRowFixture(2, { row_ref: '1:p3:f1' })];
        await open({
          ai_consent: null,
          sources: [importSourceFixture({ ...invoicePdf, pages_total: 3, pages_done: 3, pages_not_rereadable: pages })],
          tables: [importTableFixture({ extracted_by: 'pdf_text', layout: 'raw' })],
        });
        await press(byText('Columnas'));
        await press(byText('Mejorar con IA', dialog('app-import-column-mapper')));
        await answerReads();
        if (asked.length > 0) {
          const dry = http.expectOne(`${RUN}/pages/reread`);
          expect(dry.request.body).toEqual({ revision: 5, pages: asked.map((n) => ({ source_id: 1, n })) });
          dry.flush(ok(preview(asked.length)));
          await answerReads();
          return;
        }
        http.expectNone(`${RUN}/pages/reread`);
        expect(toast.info).toHaveBeenCalledOnceWith('No hay páginas que se puedan leer otra vez');
      });
    }

    it('«Mejorar con IA»: con otra tabla en la página 2 y filas a mano al final, pide solo las páginas de esta', async () => {
      server.rows['10'] = [
        importRowFixture(1, { row_ref: '1:p1:f1' }),
        importRowFixture(2, { row_ref: '1:p3:f1' }),
        importRowFixture(3, { row_ref: '1:p1:3' }),
        importRowFixture(4, { row_ref: '1:p1:4' }),
      ];
      await open({
        ai_consent: null,
        sources: [importSourceFixture({ ...invoicePdf, pages_total: 3, pages_done: 3 })],
        tables: [importTableFixture({ extracted_by: 'pdf_text', layout: 'raw' })],
      });
      await press(byText('Columnas'));
      await press(byText('Mejorar con IA', dialog('app-import-column-mapper')));
      await answerReads();
      const dry = http.expectOne(`${RUN}/pages/reread`);
      expect(dry.request.body).toEqual({ revision: 5, pages: [1, 3].map((n) => ({ source_id: 1, n })) });
      dry.flush(ok(preview(2)));
      await answerReads();
    });

    it('«Mejorar con IA»: si no se pueden saber las páginas de la tabla, lo dice y no pide solo una', async () => {
      server.rows['10'] = [importRowFixture(1, { row_ref: '1:p1:f1' })];
      await open({
        ai_consent: null,
        sources: [importSourceFixture({ ...invoicePdf, pages_total: 3, pages_done: 3 })],
        tables: [importTableFixture({ extracted_by: 'pdf_text', layout: 'raw' })],
      });
      await press(byText('Columnas'));
      server.rowsFail = true;
      await press(byText('Mejorar con IA', dialog('app-import-column-mapper')));
      await answerReads();
      http.expectNone(`${RUN}/pages/reread`);
      expect(toast.error).toHaveBeenCalledOnceWith('No pudimos preparar la lectura; intenta de nuevo');
    });

    it('más de 50 páginas: dice el límite, no que no hay páginas', async () => {
      server.rows['10'] = pagesTo(51).map((page) => importRowFixture(page, { row_ref: `1:p${page}:f1` }));
      await open({
        ai_consent: null,
        sources: [importSourceFixture({ ...invoicePdf, pages_total: 60, pages_done: 60 })],
        tables: [importTableFixture({ extracted_by: 'pdf_text', layout: 'raw' })],
      });
      await press(byText('Columnas'));
      await press(byText('Mejorar con IA', dialog('app-import-column-mapper')));
      await answerReads();
      http
        .expectOne(`${RUN}/pages/reread`)
        .flush({ error_code: 'IMPORT_AI_RANGE_INVALID', message: 'x', details: { reason: 'over_limit' } }, { status: 422, statusText: 'x' });
      await answerReads();
      expect(toast.info.calls.mostRecent().args[0]).toContain('hasta 50 páginas');
      expect(toast.info.calls.mostRecent().args[0]).not.toContain('No hay páginas');
    });

    it('«Excluir estas páginas» de dos archivos: si uno falla sigue con el otro y dice cuál quedó', async () => {
      const failed = [{ page: 2, code: 'provider_error' as const }];
      const [a, b] = [1, 2].map((source_id) =>
        importSourceFixture({ source_id, file_name: `escaneo-${source_id}.pdf`, format: 'pdf', pages_total: 3, pages_failed_ai: failed }),
      );
      await open({ can_confirm: false, available_actions: ['exclude_pages'], sources: [a, b] });
      await press(byText('Excluir estas páginas', strip('failed_ai')!));
      await answerEditsLost();
      await answerEditsLost();
      http.expectOne(`${RUN}/sources/1/pages/exclude`).flush({ message: 'x' }, { status: 500, statusText: 'x' });
      const second = await accept('POST', '/sources/2/pages/exclude', { sources: [a, { ...b, pages_failed_ai: [] }] }, { rows_removed: 0 });
      expect(second.request.body).toEqual({ revision: 5, pages: [2] });
      expect(toast.warning).toHaveBeenCalledOnceWith('No pudimos excluir la pág. 2 de escaneo-1.pdf. Lo demás sí quedó excluido');
    });

    it('sin saldo todavía: lo dice y no abre el modal', async () => {
      await open({
        can_confirm: false,
        available_actions: ['retry_pages'],
        sources: [importSourceFixture({ format: 'pdf', pages_total: 2, pages_failed_ai: [{ page: 2, code: 'rate_limited' }] })],
      });
      await press(byText('Volver a intentar'));
      http.expectOne(`${RUN}/pages/reread`).flush({ error_code: 'IMPORT_AI_QUOTA_STILL_PAUSED', message: 'x' }, { status: 409, statusText: 'Conflict' });
      await answerReads();
      expect(toast.info).toHaveBeenCalledOnceWith('Tu saldo de IA todavía no alcanza para leer estas páginas');
      expect(el().querySelector('app-import-reread-confirm')).toBeNull();
    });

    it('respuesta cortada: texto propio, sin culpar al archivo, y con salidas', async () => {
      await open({
        can_confirm: false,
        available_actions: ['retry_pages', 'exclude_pages', 'manual_entry'],
        sources: [importSourceFixture({ file_name: 'f.pdf', format: 'pdf', pages_total: 3, pages_failed_ai: [{ page: 3, code: 'truncated' }] })],
      });
      const zone = strip('failed_ai')!;
      expect(flat(zone)).toContain('La página tiene demasiados datos para leerla de una sola vez. Tu archivo está bien');
      byText('Excluir estas páginas', zone)!.click();
      const out = await accept('POST', '/sources/1/pages/exclude', { sources: [invoicePdf], can_confirm: true }, { rows_removed: 0 });
      expect(out.request.body).toEqual({ revision: 5, pages: [3] });
      expect(strip('failed_ai')).toBeNull();
    });

    it('sin saldo de IA en el plan: franja sin recarga y «Seguir sin IA» salta la lectura', async () => {
      await open({
        status: 'needs_input',
        needs_input_reason: 'ai_unavailable',
        ai_plan_enabled: false,
        can_confirm: false,
        tables: [],
        sources: [photo],
        available_actions: ['manual_entry', 'skip_ai'],
      });
      const zone = strip('ai_unavailable')!;
      expect(flat(zone)).toContain('Tu plan no incluye saldo de IA');
      expect(flat(zone).toLowerCase()).not.toContain('recarga');
      await press(byText('Seguir sin IA', zone));
      expect(await answerEditsLost()).toEqual(['']);
      const skip = http.expectOne(`${RUN}/ai-read`);
      expect(skip.request.body).toEqual({ mode: 'skip', revision: 5 });
      server.view = { ...server.view, status: 'ready', needs_input_reason: null, revision: 6, available_actions: [], sources: [{ ...photo, pages_unread: [] }] };
      skip.flush(ok({ revision: 6, status: 'ready', needs_input_reason: null }));
      await answerReads();
      expect(strip('ai_unavailable')).toBeNull();
      expect(text('[data-testid="without-ai"]')).toContain('Sin IA: las páginas sin leer se pueden escribir a mano');
    });

    it('una foto sin IA, en el teléfono: Escribir a mano → Productos → 2 filas con la foto arriba → «Cargar 2 productos»', async () => {
      wide.set(false);
      panel.set(false);
      await open({
        status: 'needs_input',
        needs_input_reason: 'ai_unavailable',
        ai_plan_enabled: false,
        can_confirm: false,
        tables: [],
        sources: [photo],
        available_actions: ['manual_entry', 'skip_ai'],
      });
      await press(byText('Escribir a mano', strip('ai_unavailable')!));
      await answerReads();
      const start = dialog('app-import-manual-entry');
      expect(flat(start)).toContain('¿Qué datos hay en esta imagen?');
      choose(start, 0, 'Productos');
      await press(byText('Empezar a escribir', start));
      const manual = importTableFixture({ table_id: '20', extracted_by: 'manual', locator: 'pág. 1', counts: importCountsFixture({}) });
      server.rows['20'] = [];
      const created = await accept(
        'POST',
        '/tables',
        { status: 'ready', needs_input_reason: null, tables: [manual], sources: [{ ...photo, pages_unread: [] }], available_actions: [] },
        { table_id: '20' },
      );
      expect(created.request.body).toEqual({ revision: 5, target_key: 'products', source_id: 1, page: 1 });

      const row = (n: number): ImportReviewRow => importRowFixture(n, { row_ref: `m:${n}`, cells: [] });
      for (const n of [1, 2]) {
        if (n === 2) await press(el().querySelector<HTMLButtonElement>('[data-add-row] button')!);
        server.rows['20'] = pagesTo(n).map(row);
        await accept(
          'POST',
          '/tables/20/rows',
          { can_confirm: true, tables: [{ ...manual, counts: importCountsFixture({ total: n, create: n }) }] },
          { row_refs: [`m:${n}`] },
        );
        const form = dialog('app-import-row-form');
        expect(form.querySelector('app-import-page-photo img')).withContext(`fila ${n}`).not.toBeNull();
        const name = form.querySelector<HTMLInputElement>('app-import-field-input input')!;
        name.value = `Camisa ${n}`;
        name.dispatchEvent(new Event('input'));
        await press(byText('Guardar cambios', form));
        const written = await accept('PATCH', `/tables/20/rows/m%3A${n}`);
        expect((written.request.body as { cells: object }).cells).toEqual({ '0': `Camisa ${n}` });
      }
      expect(primary().textContent).toContain('Cargar 2 productos');
    });

    it('una página escrita a mano y sin filas no desaparece en silencio: avisa antes de cargar', async () => {
      const manual = importTableFixture({ table_id: '20', extracted_by: 'manual', locator: 'pág. 2', counts: importCountsFixture({}) });
      server.rows['20'] = [];
      await open({ sources: [invoicePdf], tables: [importTableFixture(), manual] });
      const zone = strip('manual:20')!;
      expect(flat(zone)).toContain('Todavía no escribiste nada de la pág. 2 de factura.pdf: sus datos no se cargarán');
      const asked = jasmine.createSpy('confirmRequested');
      fixture.componentInstance.confirmRequested.subscribe(asked);
      await press(primary());
      expect(asked).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(zone);
      byText('Excluir esta página', zone)!.click();
      const out = await accept('POST', '/sources/1/pages/exclude', { tables: [importTableFixture(), { ...manual, left_out: true }] }, { rows_removed: 0 });
      expect(out.request.body).toEqual({ revision: 5, pages: [2] });
      await press(primary());
      expect(asked).toHaveBeenCalledOnceWith('load');
    });

    it('una fila en blanco no es algo escrito: avisa, y «Escribirla» usa esa fila en vez de agregar otra', async () => {
      const manual = importTableFixture({
        table_id: '20', extracted_by: 'manual', locator: 'pág. 2', unwritten: true, counts: importCountsFixture({ total: 1, error: 1 }),
      });
      server.rows['20'] = [importRowFixture(1, { row_ref: 'm:1', cells: [] })];
      await open({ sources: [invoicePdf], tables: [importTableFixture(), manual] });
      const zone = strip('manual:20')!;
      expect(flat(zone)).toContain('Todavía no escribiste nada de la pág. 2');
      await press(byText('Escribirla', zone));
      await answerReads();
      http.expectNone((req) => req.method !== 'GET');
      expect(fixture.componentInstance.review.table()?.table_id).toBe('20');
      expect(el().querySelector('app-import-table-editor')!.contains(document.activeElement)).toBeTrue();
    });

    for (const extracted_by of ['pdf_text', 'ai'] as const) {
      it(`«Escribir a mano» sobre una página ya leída (${extracted_by}) agrega la fila en su tabla, sin preguntar qué es`, async () => {
        await open({
          sources: [invoicePdf],
          tables: [importTableFixture({ table_id: '9' }), importTableFixture({ extracted_by, layout: 'raw', locator: 'págs. 1–2' })],
        });
        fixture.componentInstance.writeByHand([{ source: invoicePdf, page: 2 }]);
        const added = await accept('POST', '/tables/10/rows', {}, { row_refs: ['1:p2:m1'] });
        expect((added.request.body as { revision: number }).revision).toBe(5);
        expect(fixture.componentInstance.review.table()?.table_id).toBe('10');
        expect(fixture.componentInstance.manualOpen()).toBeFalse();
      });
    }

    it('«Escribir a mano» sobre una tabla que nadie dijo qué es lleva a esa pregunta', async () => {
      const target = importDecisionFixture({ kind: 'target', options: [{ value: 'products', label: 'Productos' }] });
      await open({
        can_confirm: false,
        sources: [invoicePdf],
        tables: [importTableFixture({ target: null, extracted_by: 'pdf_text', locator: 'pág. 1' })],
        decisions: [target],
      });
      fixture.componentInstance.writeByHand([{ source: invoicePdf, page: 1 }]);
      await settle();
      expect(fixture.componentInstance.manualOpen()).toBeFalse();
      expect(strip('decision:90')!.contains(document.activeElement)).toBeTrue();
      http.expectNone((req) => req.method !== 'GET');
    });

    it('el consumo de IA está en la barra fija', async () => {
      await open({ ai_consent: importConsentFixture({ 1: [1] }), counters: { ...importReviewFixture().counters, ai_tokens: 9_000 } });
      expect(el().querySelector('app-import-action-bar app-import-ai-usage-chip')).not.toBeNull();
      expect(solids().length).toBeLessThanOrEqual(1);
    });
  });

  /** Saldos con dos cuentas que no están en el PUC, ya en «Por corregir». */
  const openMissingAccounts = async (): Promise<void> => {
    server.columns['10'] = importColumnsFixture({
      columns: [
        { column: '0', header: 'Cuenta', samples: ['X-1'], field: 'account_code', decided_by: 'rule' },
        { column: '1', header: 'Nombre', samples: ['Caja sur'], field: 'account_name', decided_by: 'rule' },
      ],
      fields: [{ key: 'account_code', label: 'Cuenta', required: true }, { key: 'account_name', label: 'Nombre', required: false }],
    });
    server.rows['10'] = [2, 3].map((n) =>
      importRowFixture(n, {
        action: 'error',
        status: 'error',
        cells: [{ column: '0', value: `X-${n}` }, { column: '1', value: `Caja ${n}` }],
        issues: [{ field: 'account_code', code: 'account_missing', message: `La cuenta X-${n} no existe`, severity: 'error' }],
      }),
    );
    server.counts = { '*': 60, account_code: 40 };
    await open({ tables: [importTableFixture({ target: 'opening_balances', movement: 'opening_balance', counts: importCountsFixture({ total: 61, create: 1, error: 60 }) })] });
    await press(el().querySelector<HTMLButtonElement>('[data-filter="error"]')!);
    await answerReads();
  };

  it('cuenta que no existe: «Elegir cuenta» y «Crear en el PUC» y «Excluir» solo las de esa cuenta', async () => {
    await openMissingAccounts();
    const groups = Array.from(el().querySelectorAll('ul[aria-label="Motivos de los errores"] li')).map(flat);
    expect(groups.length).toBe(2);
    expect(groups[0]).toContain('La cuenta X-2 no existe');
    expect(groups[0]).toContain('Elegir cuenta');
    expect(groups[0]).toContain('Crear en el PUC');
    const [first] = Array.from(el().querySelectorAll('ul[aria-label="Motivos de los errores"] li'));
    // Cuenta las de esa cuenta en todas las páginas, no solo las que se ven.
    byText('Excluir estas 40 filas', first)!.click();
    const out = await accept('PATCH', '/tables/10/rows/bulk');
    expect(out.request.body).toEqual({
      revision: 5,
      filter: { error_code: 'account_missing', column: '0', message: 'La cuenta X-2 no existe' },
      exclude: true,
    });
  });

  it('«Elegir cuenta»: se busca en el PUC y va su código, no su número, a todas las filas de esa cuenta', async () => {
    const found = { id: 77, code: 'E-7', name: 'Caja general', account_type: 'asset', accepts_entries: true };
    const lookup = TestBed.inject(ChartAccountLookupService);
    spyOn(lookup, 'firstPage').and.returnValue(of({ items: [found], total: 1, hasMore: false }));
    await openMissingAccounts();
    const first = el().querySelector('ul[aria-label="Motivos de los errores"] li')!;
    await press(byText('Elegir cuenta', first));
    const modal = dialog('app-import-bulk-value-modal');
    modal.querySelector<HTMLElement>('app-account-select [role="button"]')!.click();
    await settle();
    fixture.detectChanges();
    byText('Caja general', modal)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    fixture.detectChanges();
    await press(byText('Aplicar a 40 filas', modal));
    const sent = await accept('PATCH', '/tables/10/rows/bulk');
    expect(sent.request.body).toEqual({
      revision: 5,
      filter: { error_code: 'account_missing', column: '0', message: 'La cuenta X-2 no existe' },
      set: { column: '0', value: 'E-7' },
    });
  });

  it('«Crear en el PUC»: la fila se abre con el código puesto, y salir sin escribir no lo borra', async () => {
    // El plan de cuentas se enciende con su fase (D21).
    const deferred = IMPORT_DEFERRED_KINDS as Record<string, unknown>;
    const before = deferred['chart_of_accounts'];
    delete deferred['chart_of_accounts'];
    closeScope = () => {
      if (before !== undefined) deferred['chart_of_accounts'] = before;
    };
    await openMissingAccounts();
    server.columns['20'] = importColumnsFixture({
      table_id: '20',
      columns: [
        { column: '0', header: 'Código', samples: [], field: 'code', decided_by: 'user' },
        { column: '1', header: 'Nombre', samples: [], field: 'name', decided_by: 'user' },
      ],
      fields: [{ key: 'code', label: 'Código', required: true }, { key: 'name', label: 'Nombre', required: true }],
    });
    server.rows['20'] = [];
    const chart = importTableFixture({
      table_id: '20', target: 'chart_of_accounts', movement: 'chart_upsert', extracted_by: 'manual', locator: 'PUC', counts: importCountsFixture({}),
    });
    await press(byText('Crear en el PUC', el().querySelector('ul[aria-label="Motivos de los errores"] li')!));
    server.counts = {};
    const created = await accept('POST', '/tables', { tables: [...server.view.tables, chart] }, { table_id: '20' });
    expect(created.request.body).toEqual({ revision: 5, target_key: 'chart_of_accounts', movement: 'chart_upsert', source_id: 1 });
    const blank = importRowFixture(1, { row_ref: 'm:1', cells: [] });
    server.rows['20'] = [blank];
    await accept('POST', '/tables/20/rows', { tables: [server.view.tables[0], { ...chart, counts: importCountsFixture({ total: 1, create: 1 }) }] }, { row_refs: ['m:1'] });

    const editor = (): HTMLInputElement | null => el().querySelector('[data-editor]');
    expect(editor()).withContext('mientras se guarda').toBeNull();
    const row = { ...blank, row_version: 2, cells: [{ column: '0', value: 'X-2' }, { column: '1', value: 'Caja 2' }] };
    server.rows['20'] = [row];
    const filled = await accept('PATCH', '/tables/20/rows/m%3A1', {}, { row });
    expect((filled.request.body as { cells: object }).cells).toEqual({ '0': 'X-2', '1': 'Caja 2' });
    expect(editor()!.value).toBe('X-2');
    expect(document.activeElement).toBe(editor());

    editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await answerReads();
    http.expectNone((req) => req.method !== 'GET');
    expect(editor()).toBeNull();
    expect(flat(el().querySelector('app-import-table-editor tbody tr'))).toContain('X-2');
  });

  /**
   * Como dueño que carga su contabilidad, en Revisar, quiero ver lo que Vendix
   * me avisa y volver de Contabilidad sin pagar otra lectura de mis fotos.
   */
  describe('pendientes de Revisar (u5-31)', () => {
    const opening = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable =>
      importTableFixture({ target: 'opening_balances', movement: 'opening_balance', extracted_by: 'ai', locator: 'pág. 1', ...patch });
    const readPhoto = importSourceFixture({ file_name: 'balance.jpg', format: 'image', pages_total: 1, pages_done: 1 });
    const notReady = importDecisionFixture({ kind: 'fiscal_not_ready', impact: 'high', options: [], details: { missing: ['Periodo abierto'] } });

    it('falta Contabilidad con una foto ya leída: se va, se vuelve y se valida sin pedir otra lectura', async () => {
      await open({ status: 'needs_input', can_confirm: false, sources: [readPhoto], tables: [opening()], decisions: [notReady] });
      const card = strip('decision:90')!;
      expect(byText('Reintentar análisis')).toBeUndefined();
      // Cambiar de pestaña sin haber ido a Contabilidad no valida nada.
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      http.expectNone((req) => req.method !== 'GET');

      const link = card.querySelector('a')!;
      expect(flat(link)).toContain('Ir a Contabilidad');
      link.addEventListener('click', (event) => event.preventDefault());
      link.click();
      document.dispatchEvent(new Event('visibilitychange'));
      const checked = await accept('PATCH', '/tables/10/movement');
      expect(checked.request.body).toEqual({ revision: 5, movement: 'opening_balance' });
      expect(toast.info).toHaveBeenCalledOnceWith('Todavía falta configurar Contabilidad');

      await press(byText('Validar de nuevo', strip('decision:90')!));
      await accept('PATCH', '/tables/10/movement', { status: 'ready', can_confirm: true, decisions: [] });
      expect(strip('decision:90')).toBeNull();
      expect(toast.success).toHaveBeenCalledOnceWith('Contabilidad lista: validamos tus datos otra vez');
      http.expectNone((req) => /analyze|ai-read|reread/.test(req.url));
    });

    it('los avisos contables se ven con el texto del servidor', async () => {
      const said = {
        journal_entries: 'Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados',
        organization_accounting: 'Esta contabilidad es de la organización: afecta a 4 tiendas',
        initial_stock_waiting: 'Faltan 2 cargas de inventario inicial por volver a contar',
        initial_stock_missing: 'Faltan $300 de inventario: no podrás cerrar ese mes',
        initial_stock_elsewhere: '1 carga inicial de inventario no está en tu cuenta de inventario',
        inventory_other_accounts: 'Tu archivo mueve inventario en una cuenta distinta',
      };
      const notices = Object.entries(said).map(([key, message]) => ({ key: `imports.notice.${key}`, params: { message } }));
      await open({ tables: [opening({ target: 'journal_entries', movement: 'journal_entry', notices })] });
      const seen = Array.from(el().querySelectorAll('[data-testid="notice"]')).map(flat);
      for (const message of Object.values(said)) expect(seen).toContain(message);
    });

    it('las reservas futuras avisan que hoy nadie recibe mensajes y qué hacer con los anticipos', async () => {
      const said = ['Hoy tus clientes no reciben ningún mensaje por esta carga', '2 citas traen anticipos por $90.000'];
      const notices = said.map((message) => ({ key: 'imports.notice.bookings', params: { message } }));
      await open({ tables: [opening({ target: 'bookings_opening', movement: 'create', notices })] });
      const seen = Array.from(el().querySelectorAll('[data-testid="notice"]')).map(flat);
      for (const message of said) expect(seen).toContain(message);
    });

    it('otras cargas de inventario inicial: se envían, y la misma tarjeta vuelve con sus cifras', async () => {
      const load = (key: string, patch: object = {}) => ({
        key, label: `Carga ${key}`, store: 'Centro', from: '2026-01-05', to: '2026-01-05', count: 1, amount: '500.00', selected: true, blocked: [], ...patch,
      });
      const MARK = 'a1b2c3d4e5f6';
      const overlap = importDecisionFixture({
        kind: 'auto_entries_overlap', impact: 'high', requires_typed_confirmation: true,
        options: [{ value: `revert=r1s1~${MARK}`, label: 'Revertir la carga inicial' }, { value: 'keep', label: 'Cargar todo' }],
        details: { groups: [load('r1s1'), load('d2s1', { selected: false })] },
      });
      await open({ can_confirm: false, status: 'needs_input', tables: [opening({ target: 'journal_entries', movement: 'journal_entry' })], decisions: [overlap] });
      const card = strip('decision:90')!;
      const [first, second] = Array.from(card.querySelectorAll<HTMLInputElement>('[data-load] input'));
      first.click();
      second.click();
      await press(byText('Ver cómo quedaría', card));
      const sent = await accept('PATCH', '/decisions/90', {
        decisions: [{
          ...overlap,
          options: [...overlap.options, { value: `revert=d2s1~${MARK}`, label: 'Revertir solo las cargas que elegiste' }],
          details: { ...overlap.details, picked: ['d2s1'] },
        }],
      });
      expect(sent.request.body).toEqual({ revision: 5, value: 'revert=d2s1' });
      expect(flat(strip('decision:90'))).toContain('Revertir solo las cargas que elegiste');
      expect(document.activeElement).toBe(strip('decision:90')!.querySelector('h3'));
      expect(text('[data-testid="saved"]')).toContain('Ya ves cómo quedaría');
    });

    it('otras cargas que no se pueden revertir: dice el motivo de la tarjeta, no «Ya ves cómo quedaría»', async () => {
      const load = (key: string, selected: boolean) => ({
        key, label: `Carga ${key}`, store: 'Centro', from: '2026-01-05', to: '2026-01-05', count: 1, amount: '500.00', selected, blocked: [],
      });
      const overlap = importDecisionFixture({
        kind: 'auto_entries_overlap', impact: 'high', requires_typed_confirmation: true,
        options: [{ value: 'revert=r1s1~a1b2c3d4e5f6', label: 'Revertir la carga inicial' }, { value: 'keep', label: 'Cargar todo' }],
        details: { groups: [load('r1s1', true), load('d2s1', false)], message: 'Tu archivo mueve inventario' },
      });
      await open({ can_confirm: false, status: 'needs_input', tables: [opening({ target: 'journal_entries', movement: 'journal_entry' })], decisions: [overlap] });
      const card = strip('decision:90')!;
      card.querySelectorAll<HTMLInputElement>('[data-load] input').forEach((box) => box.click());
      await press(byText('Ver cómo quedaría', card));
      const why = 'Revertir la carga inicial dejaría el inventario en −300 al 05/01/2026';
      await accept('PATCH', '/decisions/90', { decisions: [{ ...overlap, details: { ...overlap.details, message: why, picked: ['d2s1'] } }] });
      expect(text('[data-testid="saved"]')).toContain(why);
      expect(text('[data-testid="saved"]')).not.toContain('Ya ves cómo quedaría');
    });

    it('partir una columna y unir otras dos seguido: quedan los dos ajustes', async () => {
      await open();
      const split = { op: 'split' as const, col: 0, separator: ';' as const };
      const merge = { op: 'merge' as const, cols: [1, 2] as [number, number] };
      fixture.componentInstance.adjust(split);
      fixture.componentInstance.adjust(merge);
      await settle();
      const first = http.expectOne((req) => req.method === 'PATCH');
      expect(first.request.body).toEqual({ revision: 5, ops: [split] });
      first.flush(ok({ revision: 6, edits_lost: 0 }));
      await settle();
      server.view = { ...server.view, revision: 6 };
      http.expectOne(RUN).flush(ok(server.view));
      await settle();
      // Las columnas con el primer ajuste vienen en camino: el segundo no sale con las viejas.
      http.expectNone((req) => req.method === 'PATCH');
      server.columns['10'] = importColumnsFixture({ layout_ops: [split] });
      await answerReads();
      server.columns['10'] = importColumnsFixture({ layout_ops: [split, merge] });
      expect((await accept('PATCH', '/tables/10/layout', {}, { edits_lost: 0 })).request.body).toEqual({ revision: 6, ops: [split, merge] });
    });

    it('unir y partir seguido: el segundo se pidió sobre otras columnas, así que lo dice y no lo aplica', async () => {
      await open();
      const merge = { op: 'merge' as const, cols: [0, 1] as [number, number] };
      fixture.componentInstance.adjust(merge);
      fixture.componentInstance.adjust({ op: 'split', col: 2, separator: ';' });
      server.columns['10'] = importColumnsFixture({ layout_ops: [merge] });
      await accept('PATCH', '/tables/10/layout', {}, { edits_lost: 0 });
      http.expectNone((req) => req.method === 'PATCH');
      expect(toast.info.calls.mostRecent().args[0]).toContain('repite este ajuste');
    });

    it('un motivo que solo está en otra página sale en los grupos; sin columna, «Excluir» toca solo esas filas', async () => {
      server.rows['10'] = [importRowFixture(2, { action: 'error', status: 'error', issues: [{ code: 'required', field: 'base_price', message: 'Falta el precio', severity: 'error' }] })];
      server.groups = [
        { code: 'required', field: 'base_price', message: 'Falta el precio', count: 59 },
        { code: 'required', field: 'barcode', message: 'Falta el código de barras', count: 3 },
      ];
      server.left = 4;
      await open({ tables: [importTableFixture({ counts: importCountsFixture({ total: 70, create: 10, error: 60 }) })] });
      expect(text('[data-filter="error"]')).toMatch(/Por corregir\s*60/);
      await press(el().querySelector<HTMLButtonElement>('[data-filter="error"]')!);
      await answerReads();
      const groups = Array.from(el().querySelectorAll('ul[aria-label="Motivos de los errores"] li'));
      expect(groups.map(flat).join('|')).toContain('3 filas: Falta el código de barras');
      expect(text('[data-testid="errors-left"]')).toBe('y 4 motivos más: salen aquí a medida que resuelvas estos');
      byText('Excluir estas 3 filas', groups[1])!.click();
      const bulk = await accept('PATCH', '/tables/10/rows/bulk');
      expect(bulk.request.body).toEqual({ revision: 5, filter: { error_code: 'required', field: 'barcode' }, exclude: true });
    });

    it('«Revisar» en los repetidos abre los repetidos', async () => {
      const duplicate = importDecisionFixture({ options: [{ value: 'keep_last', label: 'Quedarme con la última' }, { value: 'review', label: 'Revisar' }], details: { keys: 1, rows: 2 } });
      await open({ decisions: [duplicate] });
      byText('Revisar', strip('decision:90')!)!.click();
      await accept('PATCH', '/decisions/90', { decisions: [{ ...duplicate, status: 'resolved', chosen: 'review', chosen_by: 'user' }] });
      expect(el().querySelector('[data-filter="repeated"]')!.getAttribute('aria-pressed')).toBe('true');
      expect(queries.at(-1)).toContain('repeated=true');

      // Corregir una fila que sigue repetida no saca a la persona del filtro; al resolver el último grupo, sí.
      const pill = (): HTMLElement | null => el().querySelector('[data-filter="repeated"]');
      const after = async (rows: number): Promise<void> => {
        void fixture.componentInstance.review.editRow('10', importRowFixture(2), { '1': 'Otro' });
        await accept('PATCH', '/tables/10/rows/Productos!2', { decisions: [{ ...duplicate, status: 'resolved', chosen: 'review', chosen_by: 'user', details: { keys: rows / 2, rows } }] });
      };
      await after(2);
      expect(pill()!.getAttribute('aria-pressed')).toBe('true');
      const card = (): string => {
        byText('Cambiar', el().querySelector('[data-change="90"]')!)!.click();
        fixture.detectChanges();
        return flat(strip('decision:90')!.querySelector('h3'));
      };
      expect(card()).toBe('1 registro se repite en el archivo');
      fixture.componentInstance.reopened.set(null);
      await after(0);
      expect(card()).toBe('Ya no quedan registros repetidos en el archivo');
      expect(pill()).toBeNull();
      expect(queries.at(-1)).not.toContain('repeated=true');
    });

    it('el foco va al primer dato obligatorio vacío, no al opcional que va antes', async () => {
      const field = (key: string, required: boolean) => ({ key, label: key, value: '', extracted_by: 'pdf_text' as const, required });
      await open({
        can_confirm: false,
        tables: [importTableFixture({ document_header: { fields: [field('invoice_number', false), field('nit', true)] } })],
      });
      await press(primary());
      expect(document.activeElement!.closest('[data-header]')?.getAttribute('data-header')).toBe('nit');
    });

    for (const [choice, warns] of [['replace', true], ['update', false]] as const) {
      it(`«Celular» vacío en todas las filas con ${choice === 'replace' ? '«Reemplazar»: lo dice con su nombre' : '«Actualizar»: sin aviso'}`, async () => {
        const mobile = { column: '3', header: 'Celular', samples: [], field: null, decided_by: 'rule', empty_of: { field: 'phone', label: 'Teléfono' } };
        server.columns['10'] = importColumnsFixture({ columns: [...importColumnsFixture().columns, mobile] });
        const none = { update: 0, replace: 0, create_separate: 0, keep: 0 };
        await open({
          tables: [importTableFixture({
            target: 'customers',
            counts: importCountsFixture({ total: 2, update: 2 }),
            existing: { existing: 2, possible: 0, other_store: 0, choices: { existing: { ...none, [choice]: 2 }, possible: none, other_store: none } },
          })],
        });
        const notice = (): boolean => Array.from(el().querySelectorAll('[data-testid="notice"]')).some((line) => flat(line).includes('«Celular»'));
        expect(notice()).toBe(warns);
        if (!warns) return;
        // Al asignarle su campo deja de avisar: ese dato sí se limpia.
        server.columns['10'] = importColumnsFixture({ columns: [...importColumnsFixture().columns, { ...mobile, field: 'phone', decided_by: 'user', empty_of: undefined }] });
        fixture.componentInstance.onColumn({ column: '3', field: 'phone' });
        await accept('PATCH', '/tables/10/columns/3');
        expect(notice()).toBeFalse();
      });
    }

    describe('el aviso de columna vacía sigue a las filas (u5-44)', () => {
      const none = { update: 0, replace: 0, create_separate: 0, keep: 0 };
      const mobile = { column: '3', header: 'Celular', samples: [] as string[], field: null, decided_by: 'rule' };
      const empty = { ...mobile, empty_of: { field: 'phone', label: 'Teléfono' } };
      const withMobile = (column: object): ImportReviewColumns =>
        importColumnsFixture({ columns: [...importColumnsFixture().columns, column as ImportReviewColumns['columns'][number]] });
      const customers = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable =>
        importTableFixture({
          target: 'customers',
          counts: importCountsFixture({ total: 2, update: 2 }),
          existing: { existing: 2, possible: 0, other_store: 0, choices: { existing: { ...none, replace: 2 }, possible: none, other_store: none } },
          ...patch,
        });
      const row = (n: number, value: string): ImportReviewRow =>
        importRowFixture(n, { cells: [...importRowFixture(n).cells, { column: '3', value }] });
      const notice = (): boolean => Array.from(el().querySelectorAll('[data-testid="notice"]')).some((line) => flat(line).includes('«Celular»'));
      const review = () => fixture.componentInstance.review;
      let asked: jasmine.Spy;
      const start = async (column: object, tables = [customers()]): Promise<void> => {
        server.columns['10'] = withMobile(column);
        await open({ tables });
        asked = spyOn(TestBed.inject(ImportReviewApi), 'columns').and.callThrough();
      };

      it('escribir un celular lo quita; editar otra columna no vuelve a pedir las columnas', async () => {
        await start(empty, [customers(), customers({ table_id: '11', locator: 'Otra' })]);
        fixture.componentInstance.showTable('10');
        await answerReads();
        expect(notice()).toBeTrue();
        void review().editRow('10', row(2, ''), { '0': 'Otro nombre' });
        await accept('PATCH', '/tables/10/rows/Productos!2');
        void review().editRow('10', row(2, ''), { '3': '  ' });
        await accept('PATCH', '/tables/10/rows/Productos!2');
        expect(asked).not.toHaveBeenCalled();
        expect(notice()).toBeTrue();

        server.columns['10'] = withMobile({ ...mobile, samples: ['3001112233'] });
        void review().editRow('10', row(2, ''), { '3': '3001112233' });
        await accept('PATCH', '/tables/10/rows/Productos!2');
        expect(notice()).toBeFalse();
        // Solo las de esa tabla.
        expect(asked.calls.allArgs().map(([, table]) => table)).toEqual(['10']);
      });

      it('volver a incluir la fila que trae el celular también lo quita', async () => {
        server.rows['10'] = [row(2, '3001112233'), importRowFixture(3)];
        await start(empty);
        server.columns['10'] = withMobile({ ...mobile, samples: ['3001112233'] });
        void review().setExcluded('10', row(2, '3001112233'), false);
        await accept('POST', '/tables/10/rows/Productos!2/include');
        expect(notice()).toBeFalse();
      });

      for (const [what, leave, method, url] of [
        ['excluirla', () => review().setExcluded('10', row(2, '3001112233'), true), 'POST', '/tables/10/rows/Productos!2/exclude'],
        ['borrar su valor', () => review().editRow('10', row(2, '3001112233'), { '3': '' }), 'PATCH', '/tables/10/rows/Productos!2'],
      ] as const) {
        it(`la única fila con celular deja de contar (${what}): el aviso aparece`, async () => {
          server.rows['10'] = [row(2, '3001112233'), importRowFixture(3)];
          await start({ ...mobile, samples: ['3001112233'] });
          expect(notice()).toBeFalse();
          server.columns['10'] = withMobile(empty);
          void leave();
          await accept(method, url);
          expect(notice()).toBeTrue();
        });
      }

      describe('con 3 celulares (u5-41)', () => {
        const NUMBERS = ['3001112233', '3002223344', '3003334455'];
        const three = (): ImportReviewRow[] => NUMBERS.map((value, i) => row(i + 2, value));
        const startThree = (): Promise<void> => {
          server.rows['10'] = three();
          return start({ ...mobile, samples: NUMBERS });
        };

        for (const [what, leave, method, path] of [
          ['borrarlos', (line: ImportReviewRow) => review().editRow('10', line, { '3': '' }), 'PATCH', ''],
          ['excluir sus filas', (line: ImportReviewRow) => review().setExcluded('10', line, true), 'POST', '/exclude'],
        ] as const) {
          it(`${what} uno a uno: el aviso aparece con el último, sin pedir las columnas antes`, async () => {
            await startThree();
            for (const [i, line] of three().entries()) {
              expect(notice()).toBeFalse();
              expect(asked).not.toHaveBeenCalled();
              if (i === 2) server.columns['10'] = withMobile(empty);
              // Una lista nueva: la de antes es la que la pantalla todavía muestra.
              server.rows['10'] = server.rows['10'].map((old, at) => (at === i ? row(i + 2, '') : old));
              void leave(line);
              await accept(method, `/tables/10/rows/Productos!${i + 2}${path}`);
            }
            expect(notice()).toBeTrue();
            expect(asked).toHaveBeenCalledTimes(1);
          });
        }

        it('excluir sus filas de una vez: el aviso aparece; escribir uno lo quita y editar otra columna no pide las columnas', async () => {
          await startThree();
          server.columns['10'] = withMobile(empty);
          server.rows['10'] = [row(5, '')];
          void review().editRows('10', { filter: { error_code: 'x' }, exclude: true });
          await accept('PATCH', '/tables/10/rows/bulk');
          expect(notice()).toBeTrue();
          expect(asked).toHaveBeenCalledTimes(1);

          void review().editRow('10', row(5, ''), { '0': 'Otro nombre' });
          await accept('PATCH', '/tables/10/rows/Productos!5');
          expect(asked).toHaveBeenCalledTimes(1);

          server.columns['10'] = withMobile({ ...mobile, samples: [NUMBERS[0]] });
          server.rows['10'] = [row(5, NUMBERS[0])];
          void review().editRow('10', row(5, ''), { '3': NUMBERS[0] });
          await accept('PATCH', '/tables/10/rows/Productos!5');
          expect(notice()).toBeFalse();
        });

        it('escribir y borrar muy seguido: el aviso dice lo último', async () => {
          server.rows['10'] = [row(2, '')];
          await start(empty);
          const line = row(2, '');
          void review().editRow('10', line, { '3': NUMBERS[0] });
          void review().editRow('10', line, { '3': '' });
          server.columns['10'] = withMobile({ ...mobile, samples: [NUMBERS[0]] });
          server.rows['10'] = [row(2, NUMBERS[0])];
          await accept('PATCH', '/tables/10/rows/Productos!2', {}, { row: row(2, NUMBERS[0]) });
          expect(notice()).toBeFalse();
          server.columns['10'] = withMobile(empty);
          server.rows['10'] = [row(2, '')];
          await accept('PATCH', '/tables/10/rows/Productos!2', {}, { row: row(2, '') });
          expect(notice()).toBeTrue();
        });
      });
    });
  });

  /**
   * Como dueño que revisa un archivo grande, quiero que la barra de cargar no
   * me tape las filas ni la celda en la que estoy, en el computador y en el celular.
   */
  describe('la barra de cargar no tapa la tabla (u5-53)', () => {
    useImportChoices();
    let screen: HTMLElement;
    let header: ComponentFixture<ImportsHeaderComponent>;

    /** As in the panel: what scrolls is a box inside of the page, with the header of the importer stuck above. */
    beforeEach(() => {
      screen = document.createElement('main');
      screen.style.cssText = 'position:fixed;inset:0;overflow-x:hidden;overflow-y:auto;padding:0 1rem;display:flex;flex-direction:column';
      header = TestBed.createComponent(ImportsHeaderComponent);
      header.componentRef.setInput('tabs', [{ id: 'new', label: 'Nueva importación', icon: 'plus', route: '/new' }]);
      header.componentRef.setInput('activeTab', 'new');
      header.componentRef.setInput('screen', { step: 1, pending: true });
      document.body.appendChild(screen);
      screen.appendChild(header.nativeElement);
      header.detectChanges();
    });
    afterEach(() => screen.remove());

    const paint = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        fixture.detectChanges();
      }
    };
    /** Three modules; the one opened is an invoice with its data, a missing answer, repeated rows and rows to fix. */
    const openBusy = async (rows = 50): Promise<void> => {
      server.rows['10'] = Array.from({ length: rows }, (_, i) => {
        if (i % 5 === 1) return importRepeatedFixture(i + 2);
        if (i % 7 !== 3) return importRowFixture(i + 2);
        const code = `error_${i}`;
        return importRowFixture(i + 2, {
          action: 'error', status: 'error',
          cells: [{ column: '0', value: `Producto ${i}` }, { column: '1', value: '', error: { code, message: 'Falta el SKU' } }, { column: '2', value: '1000' }],
          issues: [{ field: 'sku', code, message: 'Falta el SKU', severity: 'error' }],
        });
      });
      server.counts = { '*': 3420 };
      server.columns['10'] = importColumnsFixture({
        columns: [
          ...importColumnsFixture().columns,
          ...Array.from({ length: 12 }, (_, i) => ({ column: String(i + 3), header: `Dato ${i + 1} del archivo`, samples: [], field: 'barcode', decided_by: 'rule' as const })),
        ],
      });
      const other = (table_id: string, target: 'customers' | 'suppliers') =>
        importTableFixture({ table_id, target, locator: target, counts: importCountsFixture({ total: 4, create: 3, error: 1 }) });
      await open({
        status: 'needs_input', can_confirm: false, sources: [invoicePdf],
        tables: [
          importTableFixture({
            extracted_by: 'pdf_text', layout: 'raw', counts: importCountsFixture({ total: 3420, create: 2400, skip: 700, error: 320, warning: 700 }),
            existing: { existing: 700, possible: 0, other_store: 0 },
            document_header: {
              fields: [
                { key: 'nit', label: 'NIT', value: '900123456', extracted_by: 'pdf_text', required: true },
                { key: 'invoice_number', label: 'Número de factura', value: 'FV-1', extracted_by: 'pdf_text', required: false },
                { key: 'total', label: 'Total', value: '90000', extracted_by: 'pdf_text', required: false },
              ],
            },
          }),
          other('11', 'customers'),
          other('12', 'suppliers'),
        ],
        decisions: [importDecisionFixture()],
      }, screen);
      await press(el().querySelector<HTMLButtonElement>('[data-module="10"]')!);
      await answerReads();
      await paint();
    };
    const box = (selector: string): DOMRect => el().querySelector(selector)!.getBoundingClientRect();
    const top = (): number => header.nativeElement.getBoundingClientRect().bottom;
    const bar = (): number => box('app-import-action-bar').top;
    const key = async (name: string, init: KeyboardEventInit = {}): Promise<void> => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
      await paint();
    };
    /** The cell in focus, the end of the rows and their horizontal scroll, all between the header and the bar. */
    const clear = (where: string): void => {
      const cell = (document.activeElement!.closest('td, th') ?? document.activeElement!).getBoundingClientRect();
      const rows = box('.rows');
      expect(document.activeElement!.closest('.rows')).withContext(where).not.toBeNull();
      expect(rows.height).withContext(`${where}: height`).toBeGreaterThan(200);
      expect(rows.bottom).withContext(`${where}: end of the rows`).toBeLessThanOrEqual(bar() + 0.5);
      expect(rows.top).withContext(`${where}: start of the rows`).toBeGreaterThanOrEqual(top() - 0.5);
      // A repeated row with its choices may be taller than the rows on a low screen: then it starts in sight.
      const names = box('.rows thead').height;
      if (cell.height < rows.height - names - 20) {
        expect(cell.bottom).withContext(`${where}: cell`).toBeLessThanOrEqual(rows.bottom + 0.5);
      } else expect(cell.top).withContext(`${where}: tall cell`).toBeLessThan(rows.top + names + 40);
      expect(cell.top).withContext(`${where}: cell`).toBeGreaterThanOrEqual(rows.top - 0.5);
    };
    const walk = async (where: string): Promise<void> => {
      screen.scrollTop = 0;
      el().querySelector<HTMLElement>('.rows [tabindex="0"]')!.focus();
      await key('ArrowDown');
      clear(`${where}, first row`);
      await key('End', { ctrlKey: true });
      clear(`${where}, last cell`);
      await key('Home');
      clear(`${where}, last row`);
      await key('ArrowUp');
      clear(`${where}, up`);
      await key('Home', { ctrlKey: true });
      clear(`${where}, names of the columns`);
    };

    it('una tabla en 1440 px: sin mover la página, las filas terminan donde empieza la barra', async () => {
      await onImportScreen(1440, 900, async () => {
        server.rows['10'] = Array.from({ length: 50 }, (_, i) => importRowFixture(i + 2));
        await open({}, screen);
        await paint();
        expect(screen.scrollTop).toBe(0);
        const rows = el().querySelector<HTMLElement>('.rows')!;
        expect(rows.scrollHeight).toBeGreaterThan(rows.clientHeight);
        expect(box('.rows').bottom).toBeLessThanOrEqual(bar());
        // And it takes the room there is: it is not a small table with an empty place below.
        expect(bar() - box('.rows').bottom).toBeLessThan(48);
        await walk('one table');
      });
    });

    it('varias tablas, factura, repetidos y errores en 1440 px: nada queda debajo de la barra, tampoco si crece', async () => {
      await onImportScreen(1440, 900, async () => {
        await openBusy();
        await walk('all the rows');

        el().querySelector<HTMLButtonElement>('[data-filter="error"]')!.click();
        await answerReads();
        await paint();
        expect(el().querySelectorAll('[aria-label="Motivos de los errores"] li').length).toBeGreaterThan(2);
        await walk('with the groups of errors');

        const before = box('app-import-action-bar').height;
        el().querySelector<HTMLElement>('app-import-action-bar')!.style.width = '20rem';
        await paint();
        expect(box('app-import-action-bar').height).toBeGreaterThan(before + 20);
        await walk('bar in two lines');
      });
    });

    it('pantalla baja (1440 × 560): la tabla conserva un alto útil y se mueve la página', async () => {
      await onImportScreen(1440, 560, async () => {
        await openBusy();
        await walk('low screen');
      });
    });

    it('celular (390 px): al pasar por las filas, la que tiene el foco nunca queda debajo de la barra', async () => {
      wide.set(false);
      panel.set(false);
      await onImportScreen(390, 844, async () => {
        await openBusy(8);
        const cards = Array.from(el().querySelectorAll<HTMLElement>('[role="listitem"]'));
        expect(cards.length).toBe(8);
        screen.scrollTop = 0;
        for (const button of cards.flatMap((card) => Array.from(card.querySelectorAll<HTMLElement>('button')))) {
          button.focus();
          await new Promise((resolve) => setTimeout(resolve, 0));
          const at = button.getBoundingClientRect();
          expect(at.bottom).withContext(flat(button)).toBeLessThanOrEqual(bar() + 0.5);
          expect(at.top).withContext(flat(button)).toBeGreaterThanOrEqual(top() - 0.5);
        }
        screen.scrollTop = screen.scrollHeight;
        expect(cards.at(-1)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(bar());
      });
    });
  });

  describe('panorama y preguntas (u5-53, corrección 1)', () => {
    const location = (id: string, table_id: string): ImportDecisionView =>
      importDecisionFixture({ id, table_id, kind: 'location', impact: 'high', options: [{ value: '7', label: `Bodega ${id}` }, { value: '8', label: 'Otra' }] });
    const module = (id: string): string => text(`[data-module="${id}"]`);

    it('un módulo que bloquea no dice «Listo»: le falta un dato de la factura, o está vacío por escribir', async () => {
      const field = { key: 'nit', label: 'NIT', value: '', extracted_by: 'pdf_text' as const, required: true };
      server.rows['20'] = [];
      await open({
        can_confirm: false, sources: [invoicePdf],
        tables: [
          importTableFixture(),
          importTableFixture({ table_id: '11', extracted_by: 'pdf_text', layout: 'raw', locator: 'pág. 1', document_header: { fields: [field] } }),
          importTableFixture({ table_id: '20', extracted_by: 'manual', locator: 'pág. 2', counts: importCountsFixture({}) }),
        ],
      });
      expect(module('10')).toContain('Listo');
      for (const id of ['11', '20']) {
        expect(module(id)).withContext(id).toContain('Por responder');
        expect(module(id)).withContext(id).not.toContain('Listo');
      }
    });

    it('con pregunta y errores, la tarjeta del módulo dice los dos', async () => {
      await open({
        status: 'needs_input', can_confirm: false, decisions: [location('90', '11')],
        tables: [importTableFixture(), importTableFixture({ table_id: '11', target: 'customers', counts: importCountsFixture({ total: 9, create: 7, error: 2 }) })],
      });
      expect(module('11')).toContain('Por responder');
      expect(module('11')).toContain('2 por corregir');
      // Vex says what there is to do in the same order.
      expect(text('[data-testid="mood"]')).toContain('Te hago una pregunta');
      expect(text('[data-testid="mood"]')).toContain('Después corrige lo que está en rojo');
    });

    it('al responder la segunda de tres se pasa a la tercera, no a la primera', async () => {
      const [first, second, third] = [location('90', '10'), location('91', '10'), location('92', '10')];
      await open({ status: 'needs_input', can_confirm: false, decisions: [first, second, third] });
      await press(el().querySelector<HTMLButtonElement>('button[aria-label="Pregunta siguiente"]')!);
      const card = strip('decision:91')!;
      card.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
      await press(byText('Guardar decisión', card));
      await accept('PATCH', '/decisions/91', { decisions: [first, { ...second, status: 'resolved', chosen: '7', chosen_by: 'user' }, third] });
      expect(strip('decision:92')).not.toBeNull();
      expect(strip('decision:90')).toBeNull();
      expect(text('[data-testid="question-of"]')).toContain('Pregunta 2 de 2');
      expect(document.activeElement).toBe(strip('decision:92')!.querySelector('h3'));
    });

    it('cambiar una decisión contable ya respondida, con otra pregunta abierta: vuelve su tarjeta y toma el foco', async () => {
      const load = (key: string, selected: boolean) => ({
        key, label: `Carga ${key}`, store: 'Centro', from: '2026-01-05', to: '2026-01-05', count: 1, amount: '500.00', selected, blocked: [],
      });
      const other = location('80', '10');
      const overlap = importDecisionFixture({
        kind: 'auto_entries_overlap', impact: 'high', requires_typed_confirmation: true, status: 'resolved', chosen: 'keep', chosen_by: 'user',
        options: [{ value: 'revert=r1s1~a1b2c3d4e5f6', label: 'Revertir la carga inicial' }, { value: 'keep', label: 'Cargar todo' }],
        details: { groups: [load('r1s1', true), load('d2s1', false)] },
      });
      await open({
        can_confirm: false, status: 'needs_input', decisions: [other, overlap],
        tables: [importTableFixture({ target: 'journal_entries', movement: 'journal_entry' })],
      });
      await press(el().querySelector<HTMLButtonElement>('[data-change="90"] button')!);
      await settle();
      const card = strip('decision:90')!;
      card.querySelectorAll<HTMLInputElement>('[data-load] input').forEach((input) => input.click());
      await press(byText('Ver cómo quedaría', card));
      // The server opens it again: what was picked is not an answer yet.
      await accept('PATCH', '/decisions/90', {
        decisions: [other, { ...overlap, status: 'open', chosen: null, chosen_by: null, details: { ...overlap.details, picked: ['d2s1'] } }],
      });
      expect(strip('decision:90')).not.toBeNull();
      expect(document.activeElement).toBe(strip('decision:90')?.querySelector('h3') ?? null);
    });
  });

  it('todos los iconos existen en el registro', () => {
    for (const name of [
      'scissors', 'git-merge', 'columns-2', 'link', 'layers', 'inbox', 'panel-right-close', 'maximize', 'chevron-left', 'chevron-right',
      'chevron-up', 'chevron-down', 'folder-open', 'image', 'file-spreadsheet', 'refresh-cw', 'save', 'upload', 'arrow-right', 'eye',
      'eye-off', 'pencil', 'plus', 'sparkles', 'ban', 'trash-2', 'external-link', 'history', 'lock',
    ]) {
      expect(Object.keys(ICON_REGISTRY)).withContext(name).toContain(name);
    }
  });
});

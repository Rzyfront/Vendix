import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { Subject } from 'rxjs';

import { environment } from '../../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_ROW_OUTCOMES,
  type ImportProgressEvent,
  type ImportRowOutcome,
  type ImportRunTallyView,
  type ImportRunView,
  type ImportStockEntryView,
  type ImportTableTallyView,
  importRevertPermissions,
} from '../../../../../../../../shared/constants/imports-contract';
import {
  importRevertBlockedFixture,
  importRevertPreviewFixture,
  importRevertRecordsFixture,
} from '../../../components/import-revert-dialog/import-revert.testing';
import { IMPORT_APPLY_COPY, IMPORT_CONFIRM_COPY, IMPORT_ORIGINAL_COPY } from '../../../constants/copy/apply';
import { ImportProgressSse } from '../../../services/import-progress.sse';
import { canDiscardImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { importRunViewFixture, importSourceFixture } from '../../../state/import-run.testing';
import { importReviewProviders, importTableFixture } from '../review/review.testing';
import { nextApplyProgress, recallApplyProgress, rememberApplyProgress } from './apply-progress';
import { IMPORT_ENTRIES_RECHECK_MS } from './apply-result.component';
import { ApplyLoadingComponent } from './apply-loading.component';
import { ApplyStepComponent } from './apply-step.component';

const RUN = `${environment.apiUrl}/store/imports/imp_test_1`;
const ok = <T>(data: T) => ({ success: true, data });
const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const outcomes = (patch: Partial<Record<ImportRowOutcome, number>>): Record<ImportRowOutcome, number> => ({
  ...(Object.fromEntries(IMPORT_ROW_OUTCOMES.map((key) => [key, 0])) as Record<ImportRowOutcome, number>),
  ...patch,
});
const tableTally = (
  received: number,
  counts: Partial<Record<ImportRowOutcome, number>>,
  patch: Partial<ImportTableTallyView> = {},
): ImportTableTallyView => ({
  table_id: '10',
  source_id: 1,
  received,
  outcomes: outcomes(counts),
  created_without_stock: 0,
  file_name: 'productos_siigo.xlsx',
  locator: 'Hoja1',
  label: 'Productos',
  stock_reasons: [],
  ...patch,
});
const tallyOf = (...tables: ImportTableTallyView[]): ImportRunTallyView => {
  const total = outcomes({});
  for (const key of IMPORT_ROW_OUTCOMES) total[key] = tables.reduce((sum, t) => sum + (t.outcomes?.[key] ?? 0), 0);
  return {
    tables,
    total: {
      received: tables.reduce((sum, t) => sum + (t.received ?? 0), 0),
      outcomes: total,
      created_without_stock: tables.reduce((sum, t) => sum + t.created_without_stock, 0),
      updated_without_stock: tables.reduce((sum, t) => sum + (t.updated_without_stock ?? 0), 0),
      unchanged_without_stock: tables.reduce((sum, t) => sum + (t.unchanged_without_stock ?? 0), 0),
      loaded_with_notice: tables.reduce((sum, t) => sum + (t.loaded_with_notice ?? 0), 0),
    },
    uncounted_tables: tables.filter((t) => t.received === null).length,
  };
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
  created: 367,
  in_process: 0,
  missing: 0,
  unclassified: 0,
  ...patch,
});
const done = (patch: Partial<ImportRunView> = {}): ImportRunView =>
  importRunViewFixture({
    status: 'completed',
    completed_at: '2026-12-25T10:00:00.000Z',
    undo_until: '2099-12-31T10:00:00.000Z',
    sources: [importSourceFixture()],
    tables: [importTableFixture()],
    tally: tallyOf(tableTally(412, { created: 369, existing: 40, error: 3 })),
    retry_of: null,
    retries: [],
    ...patch,
  });

describe('Cargando y Listo (u5-04a, §14.4 · §14.9 «Entrega básica» · §18.1)', () => {
  let fixture: ComponentFixture<ApplyStepComponent>;
  let http: HttpTestingController;
  let store: ImportRunStore;
  let router: Router;
  let toast: jasmine.SpyObj<ToastService>;
  let stream: Subject<unknown>;
  let downloaded: string[];
  /** Filas que responde `GET …/outcomes`. */
  let rows: Record<string, unknown>[];
  let permissions: string[];

  beforeEach(() => {
    sessionStorage.clear();
    stream = new Subject();
    rows = [];
    permissions = ['store:imports:use', 'store:imports:archive:read'];
    downloaded = [];
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'info', 'success', 'warning']);
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      if (this.download) downloaded.push(this.download);
    });
    TestBed.configureTestingModule({
      imports: [ApplyStepComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        ImportRunStore,
        { provide: ImportProgressSse, useValue: { watch: () => stream } },
        { provide: ToastService, useValue: toast },
        ...importReviewProviders(() => permissions),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    store = TestBed.inject(ImportRunStore);
    router = TestBed.inject(Router);
  });
  afterEach(() => {
    fixture?.destroy();
    http.verify({ ignoreCancelled: true });
    sessionStorage.clear();
  });

  const answerRows = async (): Promise<void> => {
    for (const request of http.match((req) => req.url === `${RUN}/outcomes`)) {
      if (!request.cancelled) request.flush({ ...ok(rows), meta: { total: rows.length } });
    }
    await settle(2);
    fixture.detectChanges();
  };
  const open = async (view: ImportRunView): Promise<void> => {
    const loading = store.load(view.public_id);
    http.expectOne(RUN).flush(ok(view));
    await loading;
    fixture = TestBed.createComponent(ApplyStepComponent);
    fixture.detectChanges();
    await settle(2);
    await answerRows();
  };
  const el = (): HTMLElement => fixture.nativeElement;
  const clean = (node: Element | null | undefined): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const text = (): string => clean(el());
  const part = (id: string): string => clean(el().querySelector(`[data-testid="${id}"]`));
  const h1 = (): string => clean(el().querySelector('h1'));
  const button = (label: string, scope: ParentNode = el()): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((b) => clean(b).includes(label));
  const solids = (): string[] =>
    Array.from(el().querySelectorAll('app-button[variant="primary"]')).map((node) => clean(node));
  const stats = (): string[] => Array.from(el().querySelectorAll('[data-testid="stat"]')).map((stat) => clean(stat).replace(/^(\D+) (?=\d)/, '$1'));

  // ─── Listo ────────────────────────────────────────────────────────────────

  it('«Ver productos importados» sale en Listo con el filtro de esta importación (e2-11)', async () => {
    permissions = [...permissions, 'store:products:read', 'store:customers:read'];
    await open(done());
    const links = Array.from(el().querySelectorAll('app-import-result-links a'));
    expect(links.map(clean)).toEqual(['Ver productos importados']);
    expect(links[0].getAttribute('href')).toBe('/admin/products?usage_nature=all&import_run=imp_test_1');
  });

  it('«Comparar con mi sistema anterior» sale en Listo solo con el informe encendido y con algo cargado (u6-13)', async () => {
    const link = () => el().querySelector('[data-testid="compare"]');
    const scope = IMPORT_ENABLED_SCOPE as { reconciliation: boolean };
    const today = scope.reconciliation;
    scope.reconciliation = false;
    try {
      await open(done());
      expect(link()).toBeNull();
      fixture.destroy();
      scope.reconciliation = true;
      fixture = TestBed.createComponent(ApplyStepComponent);
      fixture.detectChanges();
      await answerRows();
      expect(link()?.getAttribute('href')).toBe('/admin/settings/imports/imp_test_1/reconciliation');
    } finally {
      scope.reconciliation = today;
    }
  });

  // Como dueño, quiero leer en el resultado que falta inventario en mi
  // contabilidad y qué hacer, para no enterarme al cerrar el mes.
  describe('Inventario que falta o que espera (u5-33)', () => {
    const missing = 'Faltan $300 de inventario: no podrás cerrar ese mes. Usa «Corregir ahora»';
    const waiting = 'Falta 1 carga de inventario inicial por volver a contar: su periodo está cerrado';
    const sheet = (table_id: string, said: Record<string, string>) =>
      importTableFixture({
        table_id,
        notices: Object.entries(said).map(([key, message]) => ({ key: `imports.notice.${key}`, params: { message } })),
      });
    const told = (): string[] => Array.from(el().querySelectorAll('[data-testid="stock-notice"]')).map(clean);

    for (const status of ['partial', 'completed', 'partially_reverted', 'reverted'] as const) {
      it(`${status}: dice cada aviso con el texto del servidor, una vez aunque venga en dos hojas`, async () => {
        await open(
          done({
            status,
            tables: [
              sheet('10', { initial_stock_missing: missing, journal_entries: 'Se cargan 3 asientos' }),
              sheet('11', { initial_stock_missing: missing, initial_stock_waiting: waiting }),
            ],
          }),
        );
        expect(told()).toEqual([missing, waiting]);
      });
    }

    it('una carga inicial fuera de la cuenta de inventario, descubierta al cargar: también sale en el resultado (u5-51)', async () => {
      const elsewhere = '1 carga inicial de inventario no está en tu cuenta de inventario';
      await open(done({ status: 'completed', tables: [sheet('10', { initial_stock_elsewhere: elsewhere, journal_entries: 'Se cargan 3 asientos' })] }));
      expect(told()).toEqual([elsewhere]);
    });

    it('después de deshacer, desaparece cuando el servidor lo quita', async () => {
      await open(done({ status: 'partially_reverted', tables: [sheet('10', { initial_stock_waiting: waiting })] }));
      expect(told()).toEqual([waiting]);
      const again = store.load('imp_test_1');
      http.expectOne(RUN).flush(ok(done({ status: 'reverted', tables: [sheet('10', {})] })));
      await again;
      fixture.detectChanges();
      await answerRows();
      expect(told()).toEqual([]);
    });

    it('sin aviso no pinta nada', async () => {
      await open(done());
      expect(told()).toEqual([]);
    });
  });

  describe('Listo', () => {
    it('412 filas: 369 creados, 40 que ya existían y 3 por corregir; la suma da 412 y las 3 se descargan', async () => {
      rows = [
        { table_id: '10', source_id: 1, file_name: 'a.xlsx', locator: 'Hoja1', row_number: 14, outcome: 'error', failure_code: 'price_invalid', reason: 'El precio no es un número válido.' },
      ];
      await open(done());
      expect(h1()).toBe('¡Listo! Ya están en tu tienda');
      expect(stats()[0]).toContain('Creados369');
      expect(stats()[1]).toContain('Ya existían40');
      expect(stats()[2]).toContain('Por corregir3');
      expect(part('count')).toContain('412 filas en tu archivo: 369 creados · 40 ya existían · 3 por corregir');
      expect(part('count')).not.toContain('no cuadra');
      expect(part('reason')).toBe('El precio no es un número válido.');
      expect(part('to-fix')).toContain('Hoja1 · fila 14');
      expect(part('to-fix')).toContain('2 filas más por corregir');

      button('Descargar errores')!.click();
      http.expectOne(`${RUN}/export/errors`).flush(new Blob(['x']));
      button('Descargar archivo original')!.click();
      http.expectOne(`${RUN}/sources/1/original`).flush(new Blob(['x']));
      expect(downloaded).toEqual(['importacion-123-errores.xlsx', 'productos_siigo.xlsx']);
    });

    /**
     * Como dueño que acaba de cargar su lista, en Listo, quiero leer que ya está
     * en mi tienda y ver ahí mismo la fila que falta, para corregirla de una vez.
     */
    describe('el título y la fila por corregir (u5-55)', () => {
      const failed = (row_number: number, reason: string | null) =>
        ({ table_id: '10', source_id: 1, file_name: 'a.xlsx', locator: 'Hoja1', row_number, outcome: 'error', failure_code: 'x', reason });
      const card = (): HTMLElement | null => el().querySelector('section [data-testid="to-fix"]');

      it('completa y sin errores: «¡Listo! Ya están en tu tienda», sin fila por corregir', async () => {
        await open(done({ tally: tallyOf(tableTally(7, { created: 7 })) }));
        expect(h1()).toBe('¡Listo! Ya están en tu tienda');
        expect(card()).toBeNull();
        expect(button('Corregir ahora')).toBeUndefined();
      });

      it('con una fila por corregir dice lo mismo, y la fila va en la tarjeta con su motivo y «Corregir ahora»', async () => {
        const navigate = spyOn(router, 'navigate').and.resolveTo(true);
        rows = [failed(9, 'La cantidad debe ser un número entero.')];
        await open(done({ tally: tallyOf(tableTally(8, { created: 6, updated: 1, error: 1 })) }));
        expect(h1()).toBe('¡Listo! Ya están en tu tienda');
        expect(card()!.closest('section')).toBe(el().querySelector('h1')!.closest('section'));
        expect(clean(card())).toContain('Hoja1 · fila 9');
        expect(clean(card())).toContain('La cantidad debe ser un número entero.');
        expect(clean(card())).not.toContain('más por corregir');
        button('Corregir ahora', card()!)!.click();
        http.expectOne(`${RUN}/retry-errors`).flush(ok({ public_id: 'imp_2', number: 124 }));
        expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'imp_2']);
      });

      it('con varias, la primera y cuántas más; de otra persona, sin el botón', async () => {
        rows = [failed(9, 'Falta el precio.'), failed(12, 'Falta el nombre.'), failed(15, null)];
        await open(done({ actor: { name: 'Ana', is_me: false } }));
        expect(clean(card())).toContain('Hoja1 · fila 9');
        expect(clean(card())).toContain('Falta el precio.');
        expect(clean(card())).not.toContain('Falta el nombre.');
        expect(clean(card())).toContain('2 filas más por corregir');
        expect(button('Corregir ahora')).toBeUndefined();
      });

      it('«Guardar archivo» con todas las filas en error: el título no cambia y se pueden corregir; sin errores no sale nada', async () => {
        const navigate = spyOn(router, 'navigate').and.resolveTo(true);
        rows = [failed(9, 'Falta el precio.'), failed(12, 'Falta el nombre.'), failed(15, null)];
        await open(done({ confirm_mode: 'save_only', tally: tallyOf(tableTally(3, { error: 3 })) }));
        expect(h1()).toBe('Archivo guardado. No se cargó ningún registro');
        expect(clean(card())).toContain('Hoja1 · fila 9');
        expect(clean(card())).toContain('Falta el precio.');
        button('Corregir ahora', card()!)!.click();
        http.expectOne(`${RUN}/retry-errors`).flush(ok({ public_id: 'imp_2', number: 124 }));
        expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'imp_2']);

        fixture.destroy();
        rows = [];
        await open(done({ confirm_mode: 'save_only', tally: tallyOf(tableTally(3, { out_of_scope: 3 })) }));
        expect(card()).toBeNull();
        expect(button('Corregir ahora')).toBeUndefined();
      });

      it('los otros títulos no cambian: parcial, nada nuevo, ninguna cargada, guardada, deshecha y recuento que no cuadra', async () => {
        const cases: [Partial<ImportRunView>, string][] = [
          [{ status: 'partial', can_continue_until: '2020-01-01T00:00:00.000Z' }, 'Se cargó una parte'],
          [{ close_reason: 'auto_closed' }, 'Se cargó una parte'],
          [{ tally: tallyOf(tableTally(5, { existing: 5 })) }, 'Importación completada'],
          [{ tally: tallyOf(tableTally(3, { error: 3 })) }, 'Importación completada'],
          [{ confirm_mode: 'save_only' }, 'Archivo guardado. No se cargó ningún registro'],
          [{ status: 'reverted' }, 'Deshiciste esta importación'],
          [{ tally: tallyOf(tableTally(10, { created: 7 })) }, 'Importación completada'],
        ];
        for (const [patch, title] of cases) {
          fixture?.destroy();
          await open(done(patch));
          http.match((req) => req.url.includes('/revert')).forEach((request) => request.cancelled || request.flush(null, { status: 404, statusText: 'x' }));
          await settle(2);
          fixture.detectChanges();
          expect(h1()).withContext(JSON.stringify(patch).slice(0, 60)).toBe(title);
        }
      });
    });

    it('dice las categorías y marcas que se crearon, aparte del recuento de filas; sin ellas, guardada o deshecha, no (u5-04)', async () => {
      await open(done({ new_references: { categories: 18, brands: 0 } }));
      expect(part('references')).toBe('También se crearon 18 categorías');
      expect(stats()[0]).toContain('Creados369');
      expect(part('count')).not.toContain('no cuadra');
      for (const [patch, expected] of [
        [{ new_references: { categories: 1, brands: 0 } }, 'También se creó 1 categoría'],
        [{ status: 'partial', new_references: { categories: 1, brands: 2 } }, 'También se crearon 1 categoría y 2 marcas'],
        [{}, ''],
        [{ confirm_mode: 'save_only', new_references: { categories: 1, brands: 0 } }, ''],
      ] as [Partial<ImportRunView>, string][]) {
        fixture.destroy();
        await open(done(patch));
        expect(part('references')).toBe(expected);
      }
    });

    it('si no se cargó nada, no dice que ya está en la tienda', async () => {
      await open(done({ tally: tallyOf(tableTally(3, { error: 3 })) }));
      expect(h1()).toBe('Importación completada');
    });

    it('muestra cada resultado de una fila (S26a), por tabla y en total', async () => {
      await open(
        done({
          tally: tallyOf(
            tableTally(9, { created: 1, updated: 1, unchanged: 1, existing: 1, excluded: 1, error: 1, pending: 1, discarded: 2 }),
            tableTally(100, { out_of_scope: 100 }, { table_id: '11', locator: 'Ventas', label: 'Ventas históricas' }),
          ),
        }),
      );
      expect(clean(el().querySelector('[data-table="10"]'))).toContain(
        '9 filas en tu archivo: 1 creado · 1 actualizado · 1 sin cambios · 1 ya existía · 1 excluida · 1 por corregir · 1 sin cargar todavía · 2 vacías o de totales',
      );
      expect(clean(el().querySelector('[data-table="11"]'))).toContain('Ventas · Ventas históricas');
      expect(clean(el().querySelector('[data-table="11"]'))).toContain('100 fuera de alcance');
      expect(clean(el().querySelector('[data-table="total"]'))).toContain('109 filas en tu archivo');
    });

    it('si el recuento no cuadra, lo dice; no lo arregla', async () => {
      await open(done({ tally: tallyOf(tableTally(412, { created: 369, existing: 40, error: 2 })) }));
      const alert = el().querySelector('[data-testid="mismatch"][role="alert"]')!;
      expect(clean(alert)).toContain('El recuento no cuadra: tu archivo trajo 412 filas y aquí suman 411');
      // Up, before the rest of the detail: nobody has to scroll to know it.
      expect(alert.previousElementSibling!.querySelector('h1')).not.toBeNull();
      expect(part('count')).not.toContain('no cuadra');
    });

    it('una tabla sin recuento muestra el aviso del servidor', async () => {
      const uncounted = tableTally(0, {}, { table_id: '11', received: null, outcomes: null, notice: 'Vuelve a analizar el archivo.' });
      await open(done({ tally: tallyOf(tableTally(1, { created: 1 }), uncounted) }));
      expect(clean(el().querySelector('[data-table="11"]'))).toContain('Vuelve a analizar el archivo.');
      expect(part('count')).toContain('1 tabla quedó sin recuento');
      expect(part('count')).not.toContain('no cuadra');
    });

    it('creados sin inventario: aparte, sin sumarse, con motivo y qué hacer', async () => {
      const reason = 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.';
      await open(
        done({
          tally: tallyOf(
            tableTally(367, { created: 367 }, {
              created_without_stock: 2,
              stock_reasons: [{ code: 'variants_without_quantity', count: 2, text: reason }],
            }),
          ),
        }),
      );
      expect(part('without-stock')).toContain('367 creados · 2 sin inventario');
      expect(part('without-stock')).toContain('su inventario no se cargó. Cárgalo en Inventario → Ajustes');
      expect(part('without-stock')).toContain(`2: ${reason}`);
      expect(stats()[0]).toContain('Creados367');
      expect(text()).not.toContain('variants_without_quantity');
      expect(button('Descargar errores')).toBeDefined();
    });

    it('367 creados y 2 sin inventario: se ven cuáles son esos 2 y por qué, sin descargar nada (u5-04)', async () => {
      const row = (row_number: number, reason: string) => ({
        table_id: '10', source_id: 1, file_name: 'a.xlsx', locator: 'Hoja1', row_number, outcome: 'created', failure_code: 'stock_not_loaded', reason,
      });
      const view = done({ tally: tallyOf(tableTally(367, { created: 367 }, { created_without_stock: 2 })) });
      const loading = store.load(view.public_id);
      http.expectOne(RUN).flush(ok(view));
      await loading;
      fixture = TestBed.createComponent(ApplyStepComponent);
      fixture.detectChanges();
      await settle(2);
      expect(button('Ver más')).toBeUndefined();
      expect(part('stock-rows-loading')).toBe('Buscando las filas');
      const request = http.expectOne((req) => req.url === `${RUN}/outcomes`);
      expect(request.request.params.toString()).toBe('outcome=created&without_stock=true&page=1&limit=20');
      request.flush({ ...ok([{ ...row(14, 'Tiene variantes.'), name: 'Bota roja' }, row(20, 'Otra operación lo usaba.')]), meta: { total: 2 } });
      await settle(2);
      fixture.detectChanges();
      expect(part('without-stock')).toContain('367 creados · 2 sin inventario');
      expect(part('stock-rows-loading')).toBe('');
      expect(Array.from(el().querySelectorAll('[data-testid="stock-row"]')).map(clean)).toEqual([
        'Bota rojaHoja1 · fila 14Tiene variantes.',
        'Hoja1 · fila 20Otra operación lo usaba.',
      ]);
      expect(button('Ver más')).toBeUndefined();
    });

    it('si no se pueden leer cuáles son, lo dice y se reintenta (u5-04)', async () => {
      const view = done({ tally: tallyOf(tableTally(3, { created: 3 }, { created_without_stock: 1 })) });
      const loading = store.load(view.public_id);
      http.expectOne(RUN).flush(ok(view));
      await loading;
      fixture = TestBed.createComponent(ApplyStepComponent);
      fixture.detectChanges();
      await settle(2);
      http.expectOne((req) => req.url === `${RUN}/outcomes`).flush(null, { status: 500, statusText: 'x' });
      await settle(2);
      fixture.detectChanges();
      expect(part('without-stock')).toContain('No pudimos cargar las filas');
      button('Reintentar')!.click();
      await answerRows();
      expect(part('without-stock')).not.toContain('No pudimos cargar las filas');
    });

    it('actualizados sin inventario: aparte de los creados, con su motivo y cómo cargarlo; no se suman', async () => {
      const reason = 'Otra operación tenía ocupado el inventario del producto.';
      await open(
        done({
          tally: tallyOf(
            tableTally(12, { created: 7, updated: 5 }, {
              created_without_stock: 1,
              stock_reasons: [{ code: 'variants_without_quantity', count: 1, text: 'Tiene variantes.' }],
              updated_without_stock: 2,
              updated_stock_reasons: [{ code: 'stock_busy', count: 2, text: reason }],
            }),
          ),
        }),
      );
      const updated = part('updated-without-stock');
      expect(updated).toContain('2 productos que ya tenías quedaron con el inventario de antes');
      expect(updated).toContain(`2: ${reason}`);
      expect(updated).not.toContain('Tiene variantes.');
      expect(part('without-stock')).toContain('7 creados · 1 sin inventario');
      expect(part('without-stock')).not.toContain(reason);
      expect(text()).not.toContain('stock_busy');
      expect(stats()[2]).toContain('Actualizados5');
      expect(button('Descargar errores')).toBeDefined();
    });

    it('filas de solo cantidad que no se contaron: se dice cuántas, por qué, y se pueden descargar (u5-32)', async () => {
      const moved = 'Hubo movimientos de este producto durante la carga: su inventario no se cambió.';
      await open(
        done({
          tally: tallyOf(
            tableTally(5, { updated: 1, unchanged: 4 }, {
              updated_without_stock: 1,
              updated_stock_reasons: [{ code: 'stock_moved', count: 1, text: moved }],
              unchanged_without_stock: 3,
              unchanged_stock_reasons: [{ code: 'stock_moved', count: 2, text: moved }, { code: 'stock_busy', count: 1, text: 'Estaba ocupado.' }],
            }),
          ),
        }),
      );
      const kept = part('updated-without-stock');
      expect(kept).toContain('4 productos que ya tenías quedaron con el inventario de antes');
      expect(kept).toContain(`3: ${moved}`);
      expect(kept).toContain('1: Estaba ocupado.');
      expect(button('Descargar errores')).toBeDefined();
      expect(button('Corregir ahora')).toBeUndefined();
    });

    it('solo filas de cantidad sin contar, sin nada más que decir: también salen y se descargan (u5-32)', async () => {
      await open(done({ tally: tallyOf(tableTally(2, { unchanged: 2 }, { unchanged_without_stock: 1 })) }));
      expect(part('updated-without-stock')).toContain('1 producto que ya tenías quedó con el inventario de antes');
      expect(button('Descargar errores')).toBeDefined();
    });

    it('actualizados sin inventario en una respuesta de antes, sin motivos: se dice cuántos son', async () => {
      await open(done({ tally: tallyOf(tableTally(3, { updated: 3 }, { updated_without_stock: 1 })) }));
      expect(part('updated-without-stock')).toContain('1 producto que ya tenías quedó con el inventario de antes');
      expect(part('without-stock')).toBe('');
    });

    it('todo cargó y 1 fila dejó un aviso: se lee y se puede descargar, sin contarla como error', async () => {
      await open(done({ tally: tallyOf(tableTally(10, { updated: 10 }, { loaded_with_notice: 1 })) }));
      expect(part('loaded-with-notice')).toContain('1 fila quedó con un aviso');
      expect(part('loaded-with-notice')).toContain('«Descargar errores»');
      expect(stats().at(-1)).toContain('Por corregir0');
      expect(button('Corregir ahora')).toBeUndefined();
      button('Descargar errores')!.click();
      http.expectOne(`${RUN}/export/errors`).flush(new Blob(['x']));
    });

    it('sin avisos, o en una importación de antes sin ese dato: ni texto ni botón; pasados 7 días, se dice sin ofrecer el archivo', async () => {
      const plain = tallyOf(tableTally(10, { updated: 10 }));
      delete plain.total.loaded_with_notice;
      await open(done({ tally: plain }));
      expect(part('loaded-with-notice')).toBe('');
      expect(button('Descargar errores')).toBeUndefined();
      fixture.destroy();
      await open(done({ detail_level: 'summary', tally: tallyOf(tableTally(10, { updated: 10 }, { loaded_with_notice: 2 })) }));
      expect(part('loaded-with-notice')).toContain('2 filas quedaron con un aviso');
      expect(part('loaded-with-notice')).not.toContain('Descargar errores');
      expect(button('Descargar errores')).toBeUndefined();
    });

    it('todo repetido: «no había nada nuevo»; con filas excluidas no lo dice', async () => {
      await open(done({ tally: tallyOf(tableTally(41, { existing: 40, discarded: 1 })) }));
      expect(part('subtitle')).toBe('No había nada nuevo: todo ya estaba en tu tienda');
      fixture.destroy();
      await open(done({ tally: tallyOf(tableTally(41, { existing: 40, excluded: 1 })) }));
      expect(part('subtitle')).toBe('');
    });

    it('solo cambiaba el impuesto y no se aprobó: lo dice, ofrece la descarga y no que todo ya estaba (u2-14)', async () => {
      await open(done({ tally: tallyOf(tableTally(2, { unchanged: 2 }, { loaded_with_notice: 2 })) }));
      expect(part('subtitle')).toBe('');
      expect(part('loaded-with-notice')).toContain('2 filas quedaron con un aviso');
      expect(part('loaded-with-notice')).toContain('Su impuesto no cambió porque lo aprueba el dueño o el contador');
      expect(button('Descargar errores')).toBeDefined();
    });

    it('con posibles repetidos o clientes de otra tienda no dice que todo ya estaba', async () => {
      for (const existing of [
        { existing: 39, possible: 1, other_store: 0 },
        { existing: 39, possible: 0, other_store: 1 },
      ]) {
        await open(done({ tables: [importTableFixture({ existing })], tally: tallyOf(tableTally(40, { existing: 40 })) }));
        expect(part('subtitle')).toBe('');
        fixture.destroy();
      }
    });

    it('la fila interrumpida dice su texto tal cual, no un error genérico', async () => {
      const reason = 'Revisa este registro: la carga se interrumpió mientras se guardaba';
      rows = [{ locator: 'Hoja1', row_number: 7, outcome: 'error', failure_code: 'IMPORT_ROW_INTERRUPTED', reason }];
      await open(done());
      expect(part('reason')).toBe(reason);
    });

    it('cambiar de resultado pide sus filas y no mezcla las anteriores', async () => {
      rows = [{ locator: 'Hoja1', row_number: 7, outcome: 'error', reason: 'Motivo A' }];
      await open(done());
      rows = [{ locator: 'Hoja1', row_number: 9, outcome: 'existing', reason: 'Ya existe en la tienda.' }];
      el().querySelector<HTMLButtonElement>('[data-outcome="existing"]')!.click();
      fixture.detectChanges();
      const [request] = http.match((req) => req.url === `${RUN}/outcomes`);
      expect(request.request.params.get('outcome')).toBe('existing');
      request.flush({ ...ok(rows), meta: { total: 1 } });
      fixture.detectChanges();
      const list = clean(el().querySelector('app-import-outcome-rows'));
      expect(list).toContain('Ya existe en la tienda.');
      expect(list).not.toContain('Motivo A');
      // La fila por corregir sigue en la tarjeta principal (u5-55).
      expect(part('to-fix')).toContain('Motivo A');
    });

    it('con saldos iniciales: el inventario valorizado contra su saldo en contabilidad, cuadre o no (§6.4)', async () => {
      const compared = { inventory: '120000000.00', account_code: '1435', balance: '120000000.00', matches: true };
      const icon = () => el().querySelector('[data-testid="inventory-reconciliation"] svg')?.getAttribute('class') ?? '';
      await open(done({ inventory_reconciliation: compared }));
      expect(part('inventory-reconciliation')).toMatch(/^Inventario valorizado \D*120\.?000\.?000.* · Saldo 1435 en contabilidad \D*120\.?000\.?000/);
      expect(icon()).toContain('text-success');
      expect(part('inventory-reconciliation')).not.toContain('No coinciden');
    });

    it('sin nada que conciliar no se muestra la línea', async () => {
      await open(done());
      expect(el().querySelector('[data-testid="inventory-reconciliation"]')).toBeNull();
    });

    it('si el inventario y contabilidad no coinciden, se avisa con los dos valores', async () => {
      await open(done({ inventory_reconciliation: { inventory: '100.00', account_code: '1435', balance: '90.00', matches: false } }));
      const line = el().querySelector('[data-testid="inventory-reconciliation"]');
      expect(line?.querySelector('svg')?.getAttribute('class')).toContain('text-warning');
      expect(clean(line)).toContain('Saldo 1435 en contabilidad');
      expect(clean(line)).toContain('Mira de dónde sale la diferencia en Contabilidad');
      expect(clean(line)).not.toContain('no se cargaron');
    });

    it('si los saldos iniciales fallaron, dice que el inventario quedó sin asiento y qué hacer', async () => {
      await open(done({ inventory_reconciliation: { inventory: '100.00', account_code: '1435', balance: '0.00', matches: false, opening_missing: true } }));
      const line = el().querySelector('[data-testid="inventory-reconciliation"]');
      expect(line?.querySelector('svg')?.getAttribute('class')).toContain('text-warning');
      expect(clean(line)).toContain('Tus saldos iniciales no se cargaron y este inventario quedó en existencias, sin asiento en contabilidad. Corrígelos y vuelve a cargarlos');
      expect(clean(line)).not.toContain('No coinciden');
    });

    describe('asientos del inventario', () => {
      const entries = async (patch: Partial<ImportStockEntryView>) => {
        await open(done({ stock_entry: stockEntry(patch) }));
        return part('entries');
      };

      it('completos', async () => {
        const shown = await entries({});
        expect(shown).toBe('367 asientos registrados');
        expect(shown).not.toContain('Partidas por clasificar');
      });

      it('en proceso: dice cuántos van y se actualiza solo', async () => {
        const start = window.setInterval.bind(window);
        let recheck: (() => void) | undefined;
        const timer = 987_654;
        spyOn(window, 'setInterval').and.callFake(((handler: () => void, ms?: number) => {
          if (ms !== IMPORT_ENTRIES_RECHECK_MS) return start(handler, ms);
          recheck = handler;
          return timer;
        }) as typeof window.setInterval);
        const stop = spyOn(window, 'clearInterval').and.callThrough();
        expect(await entries({ created: 210, in_process: 157 })).toBe('Registrando asientos: 210 de 367');

        recheck!();
        http.expectOne(RUN).flush(ok(done({ stock_entry: stockEntry() })));
        await settle();
        fixture.detectChanges();
        await settle(2);
        expect(part('entries')).toBe('367 asientos registrados');
        expect(stop).toHaveBeenCalledWith(timer);
      });

      it('los que faltan, con sus productos', async () => {
        const shown = await entries({
          created: 364,
          missing: 3,
          missing_products: [
            { product_id: 1, variant_id: null, sku: 'CA-1', name: 'Camisa Azul', amount: '45000.00' },
            { product_id: 2, variant_id: null, sku: null, name: 'Camisa Roja', amount: '30000.00' },
          ] as ImportStockEntryView['missing_products'],
        });
        expect(shown).toContain('364 asientos registrados');
        expect(shown).toContain('Faltan 3 asientos por registrar');
        expect(shown).toContain('Camisa Azul · CA-1 · $45.000');
        expect(shown).toContain('y 1 más');
      });

      it('en «Partidas por clasificar»: dice cuántos; en 0 no se ve', async () => {
        expect(await entries({ unclassified: 5 })).toContain('5 asientos quedaron en «Partidas por clasificar»');
        fixture.destroy();
        expect(await entries({ unclassified: 0 })).not.toContain('Partidas por clasificar');
      });

      it('stock de varias tiendas: dice en cuál falta y en cuál quedó por clasificar (u5-25)', async () => {
        const store = { applies: true, entries_count: 2, total: '1.00', debit_account: null, credit_account: null, without_cost: 0 };
        const shown = await entries({
          created: 3, missing: 1, unclassified: 2,
          by_store: [
            { ...store, store_id: 1, store_name: 'Tienda Norte', created: 2, missing: 0, unclassified: 2 },
            { ...store, store_id: 2, store_name: 'Tienda Sur', created: 1, missing: 1, unclassified: 0 },
          ],
        });
        expect(shown).toContain('Falta 1 asiento por registrar. Tienda Sur: 1');
        expect(shown).toContain('después de «Cargar». Tienda Norte: 2');
      });

      it('una tienda que no se pudo leer: dice cuál, y la otra conserva lo suyo (u5-51)', async () => {
        const store = { applies: true, entries_count: 1, total: '1.00', debit_account: null, credit_account: null, without_cost: 0, created: 1, missing: 0 };
        const shown = await entries({
          created: 2, missing: 0, unclassified: 1,
          by_store: [
            { ...store, store_id: 1, store_name: 'Tienda Norte', unclassified: 1 },
            { ...store, store_id: 2, store_name: 'Tienda Sur' },
          ],
        });
        expect(shown).toContain('después de «Cargar». Tienda Norte: 1');
        expect(shown).toContain('No pudimos comprobar si quedaron asientos en «Partidas por clasificar» en Tienda Sur.');
      });

      it('la única tienda no se pudo leer: también lo dice; sin asientos no hay nada que comprobar (u5-57)', async () => {
        expect(await entries({ created: 2, missing: 0, unclassified: undefined })).toContain('No pudimos comprobar si quedaron asientos en «Partidas por clasificar». Recarga');
        fixture.destroy();
        expect(await entries({ created: 0, missing: 1, unclassified: undefined })).not.toContain('No pudimos comprobar');
        fixture.destroy();
        expect(await entries({ created: 2, missing: 0, unclassified: 0 })).not.toContain('No pudimos comprobar');
      });

      it('una tienda que no lleva esa contabilidad no ve asientos', async () => {
        expect(await entries({ applies: false })).toBe('');
      });
    });

    it('parcial: hasta cuándo, qué pasa con lo último y «Continuar» como única primaria', async () => {
      await open(
        done({
          status: 'partial',
          can_continue_until: '2099-12-31T15:00:00.000Z',
          tally: tallyOf(tableTally(412, { created: 200, pending: 212 })),
        }),
      );
      expect(h1()).toBe('Se cargó una parte. Puedes continuar hasta el 31 dic. 2099');
      expect(part('subtitle')).toBe(
        'Lo último que se estaba cargando puede estar ya en tu tienda sin aparecer todavía en este recuento. Al continuar se completa sin repetirse',
      );
      expect(solids()).toEqual(['Continuar']);
      button('Continuar')!.click();
      http.expectOne(`${RUN}/continue`).flush(ok({ status: 'queued' }));
      http.expectOne(RUN).flush(ok(done({ status: 'queued' })));
      await settle();
      fixture.detectChanges();
      expect(h1()).toBe('Cargando tus datos');
      expect(part('stop')).toBe('Detener');
    });

    it('parcial: «Continuar» es la primaria, «Volver» no, y dice hasta cuándo se deshace lo que cargue ahora (u5-04)', async () => {
      await open(done({ status: 'partial', can_continue_until: '2099-12-31T09:00:00.000Z' }));
      expect(solids()).toEqual(['Continuar']);
      expect(button('Ver historial')).toBeDefined();
      expect(part('continue-undo')).toBe('Lo que cargues ahora también se podrá deshacer hasta el 31 dic. 2099');
      fixture.destroy();
      await open(done());
      expect(part('continue-undo')).toBe('');
    });

    it('parte 1 lista con la 2 sin cargar: «Seguir con la parte 2» es la primaria y conserva el regreso (u5-04)', async () => {
      const navigate = spyOn(router, 'navigate').and.resolveTo(true);
      const split = (part: 1 | 2, status: ImportRunView['status'], waits?: true): ImportRunView['split'] => ({
        group_id: 'g', part, total: 2, requested: true,
        siblings: [{ public_id: 'imp_b', number: 124, part: part === 1 ? 2 : 1, status, ...(waits ? { waits_approval: waits } : {}) }],
      });
      store.setEntry({ return: '/admin/products?status=draft' });
      await open(done({ context_hint: 'products', split: split(1, 'ready') }));
      expect(part('part')).toBe('· Parte 1 de 2');
      expect(el().querySelector('[data-testid="sibling"]')!.getAttribute('href')).toContain('/admin/settings/imports/imp_b?return=');
      expect(solids()).toEqual(['Seguir con la parte 2']);
      button('Seguir con la parte 2')!.click();
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'imp_b'], {
        queryParams: { return: '/admin/products?status=draft' },
      });
      button('Volver a Productos')!.click();
      expect(navigate).toHaveBeenCalledWith(['/admin/products'], { queryParams: { status: 'draft' } });
      for (const view of [
        done({ context_hint: 'products', split: split(1, 'completed') }),
        // Part 2 is already being loaded: it waits for approvals.
        done({ context_hint: 'products', split: split(1, 'needs_input', true) }),
        done({ context_hint: 'products', split: split(2, 'completed') }),
      ]) {
        fixture.destroy();
        await open(view);
        expect(solids()).toEqual(['Volver a Productos']);
      }
      fixture.destroy();
      await open(done({ status: 'partial', can_continue_until: '2099-12-31T09:00:00.000Z', split: split(1, 'ready') }));
      expect(solids()).toEqual(['Continuar']);
    });

    it('parcial vencida o de otra persona: no ofrece continuar', async () => {
      await open(done({ status: 'partial', can_continue_until: '2020-01-01T00:00:00.000Z' }));
      expect(h1()).toBe('Se cargó una parte');
      expect(part('subtitle')).toContain('El plazo para continuar ya pasó');
      expect(solids()).toEqual(['Ver historial']);
      fixture.destroy();
      await open(done({ status: 'partial', can_continue_until: '2099-12-31T15:00:00.000Z', actor: { name: 'Ana', is_me: false } }));
      expect(h1()).toBe('Se cargó una parte. Quien la empezó puede continuar hasta el 31 dic. 2099');
      expect(part('subtitle')).not.toContain('Al continuar');
      expect(solids()).toEqual(['Ver historial']);
      expect(button('Corregir ahora')).toBeUndefined();
    });

    it('si no se puede continuar, dice el motivo del servidor', async () => {
      await open(done({ status: 'partial', can_continue_until: '2099-12-31T15:00:00.000Z' }));
      button('Continuar')!.click();
      http
        .expectOne(`${RUN}/continue`)
        .flush({ error_code: 'IMPORT_RUN_STATE_CONFLICT', message: 'La cuenta no sirve' }, { status: 409, statusText: 'x' });
      await settle();
      expect(toast.error).toHaveBeenCalledWith('La cuenta no sirve');
      http.expectOne(RUN).flush(ok(done({ status: 'partial' })));
    });

    it('guardado sin cargar: su propio resultado, con recuento y descarga del original', async () => {
      await open(
        done({ confirm_mode: 'save_only', tally: tallyOf(tableTally(140, { existing: 40, out_of_scope: 100 })) }),
      );
      expect(h1()).toBe('Archivo guardado. No se cargó ningún registro');
      expect(stats()).toEqual([]);
      expect(part('count')).toContain('140 filas en tu archivo: 40 ya existían · 100 fuera de alcance');
      expect(button('Descargar archivo original')).toBeDefined();
      expect(button('Descargar lo importado')).toBeUndefined();
    });

    it('un reintento enlaza a su origen y avisa que el original ya se eliminó', async () => {
      // Another tab, days later: nothing but the import says it.
      sessionStorage.clear();
      await open(
        done({
          sources: [importSourceFixture({ original: 'deleted' })],
          retry_of: { public_id: 'imp_0', number: 120, rows: 3, text: '3 reintentadas de la importación #120' },
          tables: [importTableFixture({ target: 'inventory_adjustments' })],
          tally: tallyOf(tableTally(3, { existing: 3 }, { label: 'Ajustes de inventario' })),
        }),
      );
      const link = el().querySelector<HTMLAnchorElement>('[data-testid="retry-of"]')!;
      expect(clean(link)).toBe('Reintento de la importación #120');
      expect(link.getAttribute('href')).toBe('/admin/settings/imports/imp_0');
      expect(part('notice')).toBe('El archivo original ya se eliminó');
      expect(button('Descargar archivo original')).toBeUndefined();
      // Existencias de productos que creó la importación original.
      expect(part('stock-of-existing')).toContain('3 cantidades son de productos que ya existen');
      expect(part('stock-of-existing')).toContain('vuelve a subirlo y elige «Conteo» en Revisar');
      expect(part('stock-of-existing')).not.toContain('Carga con plantilla');
    });

    it('un archivo que no terminó de subir se dice en el resultado; los demás se pueden descargar', async () => {
      await open(
        done({
          sources: [
            importSourceFixture({ original: 'kept' }),
            importSourceFixture({ source_id: 2, file_name: 'clientes.xlsx', original: 'none' }),
          ],
        }),
      );
      expect(part('notice')).toContain('Un archivo no terminó de subir: no se guardó ni se cargó');
      expect(clean(el().querySelector('[data-source="1"]'))).toContain('Descargar archivo original');
      expect(clean(el().querySelector('[data-source="2"]'))).toBe('clientes.xlsx: No quedó copia de este archivo');
    });

    it('un reintento de una importación que no guardó su original lo dice', async () => {
      await open(
        done({
          retry_of: { public_id: 'imp_0', number: 120, rows: 3, text: '3 reintentadas de la importación #120' },
          sources: [importSourceFixture({ original: 'none' })],
        }),
      );
      expect(part('notice')).toContain('La importación de origen no guardó su archivo original');
    });

    it('«Corregir ahora» abre la nueva, con las filas en Revisar; si ya hay una, solo su enlace', async () => {
      const navigate = spyOn(router, 'navigate').and.resolveTo(true);
      await open(done());
      button('Corregir ahora')!.click();
      http.expectOne(`${RUN}/retry-errors`).flush(ok({ public_id: 'imp_2', number: 124 }));
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'imp_2']);
      fixture.destroy();
      await open(done({ retries: [{ public_id: 'imp_2', number: 124, rows: 3, text: '3 reintentadas en la importación #124' }] }));
      expect(part('retry')).toBe('3 reintentadas en la importación #124');
      expect(button('Corregir ahora')).toBeUndefined();
    });

    it('pasados 7 días: detalle resumido, con recuento y sin descargas de filas ni reintento', async () => {
      await open(done({ detail_level: 'summary' }));
      expect(part('summary-only')).toContain('Detalle resumido');
      expect(part('count')).toContain('412 filas');
      expect(button('Descargar errores')).toBeUndefined();
      expect(button('Descargar lo importado')).toBeUndefined();
      expect(button('Corregir ahora')).toBeUndefined();
      expect(button('Descargar archivo original')).toBeDefined();
    });

    it('con una lista de origen, la primaria vuelve a ella; sin ella, al historial', async () => {
      const navigate = spyOn(router, 'navigate').and.resolveTo(true);
      store.setEntry({ return: '/admin/products?page=2' });
      await open(done({ context_hint: 'products' }));
      expect(solids()).toEqual(['Volver a Productos']);
      button('Volver a Productos')!.click();
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/products'], { queryParams: { page: '2' } });
      store.setEntry({});
      fixture.detectChanges();
      button('Ver historial')!.click();
      expect(navigate).toHaveBeenCalledWith(['/admin/settings/imports/history'], undefined);
    });

    it('sin lista de origen, la primaria lleva a lo que se cargó cuando es un solo módulo (u5-53)', async () => {
      const navigate = spyOn(router, 'navigateByUrl').and.resolveTo(true);
      const navigateTo = spyOn(router, 'navigate').and.resolveTo(true);
      await open(done());
      expect(solids()).toEqual(['Ver mis productos']);
      expect(button('Ver historial')).toBeDefined();
      button('Ver mis productos')!.click();
      expect([...navigate.calls.allArgs(), ...navigateTo.calls.allArgs()].flat(2)).toContain('/admin/products');
    });
  });

  // ─── Cargando ─────────────────────────────────────────────────────────────

  describe('Cargando', () => {
    const progress = (patch: Partial<ImportProgressEvent>): ImportProgressEvent =>
      ({
        type: 'import.progress',
        public_id: 'imp_test_1',
        status: 'applying',
        needs_input_reason: null,
        stage: 'applying',
        percent: 47,
        counters: { created: 220, updated: 0, skipped: 40, errors: 2, reverted: 0, blocked: 0, ai_tokens: 0 },
        eta_range: [180, 300],
        message_key: 'imports.progress.apply',
        target: 'products',
        ...patch,
      }) as unknown as ImportProgressEvent;
    const emit = async (patch: Partial<ImportProgressEvent>): Promise<void> => {
      stream.next({ kind: 'progress', event: progress(patch) });
      await settle(2);
      fixture.detectChanges();
    };
    const loading = (patch: Partial<ImportRunView> = {}): ImportRunView =>
      importRunViewFixture({
        status: 'applying',
        tables: [importTableFixture(), importTableFixture({ table_id: '11', target: 'customers' })],
        ...patch,
      });
    const state = (label: string): string | null | undefined =>
      Array.from(el().querySelectorAll('[data-state]'))
        .find((li) => clean(li).startsWith(label))
        ?.getAttribute('data-state');

    it('barra, tiempo, módulos y contadores del servidor; se puede salir', async () => {
      await open(loading());
      await emit({ load_modules: [{ target: 'products', state: 'loading', written: 1, errors: 0 }, { target: 'customers', state: 'waiting', written: 0, errors: 0 }] });
      expect(h1()).toBe('Cargando tus datos');
      expect(el().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('47');
      expect(part('time')).toBe('Faltan 3–5 min');
      expect(state('Productos')).toBe('current');
      expect(state('Clientes')).toBe('waiting');
      expect(part('counters')).toContain('220 creados');
      expect(part('counters')).toContain('2 con error');
      expect(text()).toContain('Puedes salir: te avisamos en la campana al terminar.');

      await emit({
        percent: 80,
        target: 'customers',
        load_modules: [{ target: 'products', state: 'done', written: 1, errors: 0 }, { target: 'customers', state: 'loading', written: 0, errors: 0 }],
      });
      expect(state('Productos')).toBe('done');
      expect(state('Clientes')).toBe('current');
    });

    describe('cada módulo dice lo que el servidor cuenta de él (u5-04)', () => {
      const counts = (create: number, update = 0) => ({ total: create + update, create, update, skip: 0, error: 0, warning: 0, excluded: 0 });
      // En el archivo, Clientes va primero; Productos se carga antes.
      const tables = [
        importTableFixture({ table_id: '11', target: 'customers', counts: counts(230) }),
        importTableFixture({ target: 'products', counts: counts(377, 32) }),
      ];
      type Module = NonNullable<ImportRunView['load_modules']>[number];
      const modules = (products: Partial<Module>, customers: Partial<Module> = {}): Module[] => [
        { target: 'products', state: 'loading', written: 0, errors: 0, ...products },
        { target: 'customers', state: 'waiting', written: 0, errors: 0, ...customers },
      ];
      const lines = (): string[] =>
        Array.from(el().querySelectorAll('[data-state]')).map((li) => Array.from(li.querySelectorAll('.min-w-0, [data-testid="table-rows"]')).map(clean).join(' '));
      const said = (): string => clean(el().querySelector('p.sr-only[aria-live]'));

      it('en orden de carga, y al terminar uno se anuncia una sola vez', async () => {
        await open(loading({ tables, load_modules: modules({ state: 'waiting' }) }));
        expect(lines()).toEqual(['Productos en espera', 'Clientes en espera']);
        await emit({ load_modules: modules({ written: 220, errors: 2 }) });
        expect(lines()).toEqual(['Productos, cargando 220 de 409 · 2 con error', 'Clientes en espera']);
        expect(said()).toBe('Cargando Productos');
        await emit({ target: 'customers', load_modules: modules({ state: 'done', written: 407, errors: 2 }, { state: 'loading', written: 100 }) });
        expect(lines()).toEqual(['Productos, cargado 407 de 409 · 2 con error', 'Clientes, cargando 100 de 230']);
        expect(said()).toBe('Productos: cargado. Cargando Clientes');
      });

      it('salir con Productos en 100 y volver con Clientes en curso: 409 y 50, no lo que esta pestaña dejó de ver', async () => {
        await open(loading({ tables, load_modules: modules({ state: 'waiting' }) }));
        await emit({ load_modules: modules({ written: 100 }) });
        fixture.destroy();
        const later = modules({ state: 'done', written: 409 }, { state: 'loading', written: 50 });
        const expected = ['Productos, cargado 409 de 409', 'Clientes, cargando 50 de 230'];
        await open(loading({ tables, load_modules: later }));
        expect(lines()).toEqual(expected);
        await emit({ target: 'customers', load_modules: later });
        expect(lines()).toEqual(expected);
      });

      it('en otra pestaña, con Productos ya terminado: nunca «en espera», también sin conexión en vivo', async () => {
        await open(loading({ tables, load_modules: modules({ state: 'done', written: 409 }, { state: 'loading', written: 50 }) }));
        // Without a live connection, the bar follows what the server counted: 459 of 639, not «0 %» (u5-53).
        expect(el().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('71');
        expect(lines()).toEqual(['Productos, cargado 409 de 409', 'Clientes, cargando 50 de 230']);
        // El sondeo de respaldo relee la importación.
        const reading = store.refresh();
        http.expectOne(RUN).flush(ok(loading({ tables, load_modules: modules({ state: 'done', written: 409 }, { state: 'loading', written: 150, errors: 1 }) })));
        await reading;
        fixture.detectChanges();
        expect(lines()).toEqual(['Productos, cargado 409 de 409', 'Clientes, cargando 150 de 230 · 1 con error']);
      });

      it('sin el dato del servidor no inventa cifras ni dice «en espera»', async () => {
        await open(loading({ tables }));
        await emit({});
        expect(lines()).toEqual(['Clientes', 'Productos, cargando']);
        await emit({ load_modules: [{ target: 'products', state: 'loading' }, { target: 'customers', state: 'waiting', written: 0, errors: 0 }] });
        expect(lines()).toEqual(['Productos, cargando', 'Clientes en espera']);
      });
    });

    it('esperando aprobación: cuántas van, «Revisar aprobaciones» vuelve a consultar y la carga sigue sola (u5-04)', async () => {
      const waiting = (approved: number, patch: Partial<ImportRunView> = {}) =>
        loading({ status: 'needs_input', needs_input_reason: 'approval', approval: { required: 412, approved }, ...patch });
      await open(waiting(3));
      expect(part('approval')).toBe('Esta tienda exige aprobar los ajustes de inventario: 412 filas esperan aprobación');
      expect(part('approved')).toBe('Aprobadas 3 de 412');
      expect(text()).toContain('puede tardar unos minutos en verse aquí');
      expect(el().querySelector('[role="progressbar"]')).toBeNull();
      expect(solids()).toEqual(['Revisar aprobaciones']);
      // Nothing written yet: it is discarded (the shell offers it), not stopped.
      expect(part('stop')).toBe('');
      const check = async (outcome: 'resumed' | 'waiting' | 'checking', after: ImportRunView): Promise<void> => {
        button('Revisar aprobaciones')!.click();
        // Asked first, read after: the screen says what the server just found.
        http.expectNone(RUN);
        http.expectOne((req) => req.url === `${RUN}/check-approvals` && req.method === 'POST').flush(ok({ outcome }));
        await settle(2);
        http.expectOne(RUN).flush(ok(after));
        await settle(2);
        fixture.detectChanges();
      };
      await check('waiting', waiting(10));
      expect(part('approved')).toBe('Aprobadas 10 de 412');
      expect(toast.info).not.toHaveBeenCalled();
      // The same answer: it says so, the button never seems dead.
      await check('waiting', waiting(10));
      expect(toast.info).toHaveBeenCalledOnceWith('Todavía faltan aprobaciones');
      await check('checking', waiting(10));
      expect(toast.info).toHaveBeenCalledWith('Estamos revisando las aprobaciones; puede tardar unos minutos');
      // It could not ask: it says so and still reads how the import is.
      button('Revisar aprobaciones')!.click();
      http.expectOne(`${RUN}/check-approvals`).flush(null, { status: 500, statusText: 'x' });
      await settle(2);
      http.expectOne(RUN).flush(ok(waiting(10)));
      await settle(2);
      fixture.detectChanges();
      expect(toast.error).toHaveBeenCalledOnceWith('No pudimos revisar las aprobaciones; intenta de nuevo');
      await check('resumed', loading());
      expect(h1()).toBe('Cargando tus datos');
      fixture.destroy();
      // With pages already written it can only be stopped.
      const written = { ...importRunViewFixture().counters, created: 100 };
      await open(waiting(3, { counters: written }));
      expect(part('stop')).toBe('Detener');
      expect(canDiscardImport(waiting(3, { counters: written }))).toBeFalse();
      expect(canDiscardImport(waiting(3))).toBeTrue();
      // A page of rows with errors, or only categories, moves no counter: the server says it was applied.
      const applied = waiting(3, { approval: { required: 412, approved: 3, applied: true } });
      expect(canDiscardImport(applied)).toBeFalse();
      fixture.destroy();
      await open(applied);
      expect(part('stop')).toBe('Detener');
    });

    /**
     * Como dueño de una tienda que exige aprobar los ajustes, quiero seguir la
     * carga sin ellos cuando el jefe no está, sabiendo cuántos quedan por fuera.
     */
    describe('«Excluir ajustes y seguir» (u5-36, §14.4)', () => {
      const waiting = (approval: Partial<NonNullable<ImportRunView['approval']>> = {}, patch: Partial<ImportRunView> = {}) =>
        loading({
          status: 'needs_input',
          needs_input_reason: 'approval',
          approval: { required: 1200, approved: 0, adjustments: 1200, ...approval },
          ...patch,
        });
      const ask = (): Element => {
        button('Excluir ajustes y seguir')!.click();
        fixture.detectChanges();
        return el().querySelector('app-confirmation-modal')!;
      };

      it('solo sale esperando aprobación, a quien la carga y si queda algo por excluir', async () => {
        for (const view of [
          loading(),
          loading({ status: 'queued', approval: { required: 3, approved: 0, adjustments: 3 } }),
          waiting({ adjustments: undefined }),
          waiting({}, { actor: { name: 'Ana', is_me: false } }),
        ]) {
          await open(view);
          expect(part('exclude')).withContext(view.status).toBe('');
          fixture.destroy();
        }
        await open(waiting());
        const node = el().querySelector('[data-testid="exclude"]')!;
        expect(clean(node)).toBe('Excluir ajustes y seguir');
        expect(node.getAttribute('variant')).toBe('outline');
        expect(solids()).toEqual(['Revisar aprobaciones']);
      });

      it('pide confirmar con el número; «Volver» no envía nada y confirmar la envía una vez', async () => {
        await open(waiting());
        const modal = ask();
        expect(clean(modal)).toContain('No se cargarán 1.200 ajustes; lo demás sigue');
        expect(clean(modal)).not.toContain('aprobado');
        button('Volver', modal)!.click();
        fixture.detectChanges();
        expect(el().querySelector('app-confirmation-modal')).toBeNull();
        http.expectNone(`${RUN}/exclude-adjustments`);

        button('Excluir ajustes y seguir', ask())!.click();
        const sent = http.expectOne(`${RUN}/exclude-adjustments`);
        expect(sent.request.body).toEqual({ revision: waiting().revision });
        void fixture.debugElement.query(By.directive(ApplyLoadingComponent)).componentInstance.exclude();
        http.expectNone(`${RUN}/exclude-adjustments`);
        sent.flush(ok({ excluded: 1200 }));
        await settle(2);
        http.expectOne(RUN).flush(ok(loading()));
        await settle(2);
        fixture.detectChanges();
        expect(h1()).toBe('Cargando tus datos');
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('dice cuántos ya estaban aprobados', async () => {
        await open(waiting({ approved: 40 }));
        expect(clean(ask())).toContain('No se cargarán 1.200 ajustes; lo demás sigue. Incluye 40 que ya están aprobados');
        fixture.destroy();
        await open(waiting({ required: 1, adjustments: 1 }));
        expect(clean(ask())).toContain('No se cargará 1 ajuste; lo demás sigue');
      });

      it('si la carga ya seguía, lo dice y relee; si falla, se puede intentar otra vez', async () => {
        await open(waiting());
        for (const [status, error_code] of [
          [409, 'IMPORT_RUN_STATE_CONFLICT'],
          [409, 'IMPORT_RUN_REVISION_CONFLICT'],
          [503, 'IMPORT_RUN_ENQUEUE_FAILED'],
          [500, 'X'],
        ] as const) {
          button('Excluir ajustes y seguir', ask())!.click();
          http.expectOne(`${RUN}/exclude-adjustments`).flush({ error_code, message: 'x' }, { status, statusText: 'x' });
          await settle(2);
          http.expectOne(RUN).flush(ok(waiting()));
          await settle(2);
          fixture.detectChanges();
        }
        expect(toast.info.calls.allArgs()).toEqual([
          ['La carga ya no esperaba aprobaciones: no se excluyó nada'],
          ['La importación cambió mientras la veías; revisa el número e intenta de nuevo'],
        ]);
        expect(toast.error.calls.allArgs()).toEqual([
          ['Los ajustes ya quedaron excluidos, pero la carga no pudo seguir. Vuelve a iniciarla en unos minutos'],
          ['No pudimos excluir los ajustes; intenta de nuevo'],
        ]);
        expect(part('exclude')).toBe('Excluir ajustes y seguir');
      });

      it('la pregunta abierta se cierra si la carga sigue, y no reaparece en otra espera', async () => {
        await open(waiting());
        ask();
        for (const view of [loading(), waiting()]) {
          void store.refresh();
          http.expectOne(RUN).flush(ok(view));
          await settle(2);
          fixture.detectChanges();
          expect(el().querySelector('app-confirmation-modal')).withContext(view.status).toBeNull();
        }
      });
    });

    it('deshaciendo: sin primaria (u5-04)', async () => {
      await open(loading({ status: 'reverting' }));
      expect(solids()).toEqual([]);
    });

    it('al terminar pasa sola a Listo y el foco queda en su título', async () => {
      await open(loading());
      await emit({ status: 'completed' });
      http.expectOne(RUN).flush(ok(done()));
      await settle();
      fixture.detectChanges();
      await settle();
      expect(h1()).toBe('¡Listo! Ya están en tu tienda');
      document.body.appendChild(el());
      await answerRows();
      el().remove();
    });

    it('«Detener» pide confirmación, dice qué se puede después y que está terminando', async () => {
      await open(loading());
      button('Detener')!.click();
      fixture.detectChanges();
      const modal = el().querySelector('app-confirmation-modal')!;
      expect(clean(modal)).toContain('¿Detener la carga?');
      expect(clean(modal)).toContain('Lo ya cargado se queda: podrás deshacerlo o continuar después');
      expect(clean(modal)).toContain('Seguir cargando');
      button('Detener', modal)!.click();
      http.expectOne(`${RUN}/cancel`).flush(ok(loading()));
      http.expectOne(RUN).flush(ok(loading()));
      await settle();
      fixture.detectChanges();
      expect(text()).toContain('Deteniendo la carga');
      expect(part('stop')).toBe('');
    });

    it('esperando turno: lo dice; sin «Detener» la primera vez (se descarta)', async () => {
      await open(loading({ status: 'queued' }));
      expect(text()).toContain('Esperando a que termine otra importación de esta tienda');
      expect(part('stop')).toBe('');
    });

    it('muestra los avisos de confirmar', async () => {
      await open(loading({ sources: [importSourceFixture({ original: 'kept' }), importSourceFixture({ source_id: 2, original: 'none' })] }));
      expect(part('notice')).toContain('Un archivo no terminó de subir');
    });

    it('la importación de otra persona no se puede detener', async () => {
      await open(loading({ actor: { name: 'Ana', is_me: false } }));
      expect(part('stop')).toBe('');
    });

    it('recuerda el avance de esta carga, no el de otra', () => {
      const view = { public_id: 'imp_test_1', revision: 5 };
      const start = recallApplyProgress(view);
      expect(start.percent).toBe(0);
      const next = nextApplyProgress(start, view, progress({}));
      expect(nextApplyProgress(next, view, progress({ public_id: 'otra', percent: 99 }))).toBe(next);
      expect(nextApplyProgress(next, view, null)).toBe(next);
      rememberApplyProgress(view, next);
      expect(recallApplyProgress(view)).toEqual(next);
      expect(recallApplyProgress({ ...view, revision: 6 }).percent).toBe(0);
    });
  });

  // ─── Deshacer (u5-06a) ────────────────────────────────────────────────────

  describe('Deshacer', () => {
    const scope = IMPORT_ENABLED_SCOPE as { undo: boolean };
    /** What undoing Productos asks for besides the permission of the importer. */
    const ofProducts = importRevertPermissions('products')!.filter((name) => name !== 'store:imports:revert');
    beforeEach(() => {
      scope.undo = true;
      permissions.push(...ofProducts, 'store:imports:revert');
    });
    afterEach(() => void (scope.undo = true));

    const counters = (patch: Partial<ImportRunView['counters']>): ImportRunView['counters'] => ({
      ...importRunViewFixture().counters,
      created: 398,
      ...patch,
    });
    const loaded = (patch: Partial<ImportRunView> = {}): ImportRunView => done({ counters: counters({}), ...patch });
    const undone = (patch: Partial<ImportRunView> = {}): ImportRunView =>
      loaded({ status: 'partially_reverted', counters: counters({ reverted: 768, blocked: 28 }), ...patch });
    // Products with their quantity: 28 items stay, and they are 14 products.
    const so_far = [importRevertRecordsFixture('products', { reverted: 384, blocked: 14, with_stock: 384 })];
    const blocked14 = {
      to_revert: 0,
      blocked: importRevertBlockedFixture(28),
      blocked_total: 28,
      nodes: ['products' as const, 'inventory_adjustments' as const],
      records: [importRevertRecordsFixture('products', { blocked: 14 })],
      blocked_records: importRevertBlockedFixture(14),
      so_far,
    };
    const preview = async (patch: Parameters<typeof importRevertPreviewFixture>[0]): Promise<unknown> => {
      const request = http.expectOne(`${RUN}/revert/preview`);
      request.flush(ok(importRevertPreviewFixture(patch)));
      await settle(2);
      fixture.detectChanges();
      return request.request.body;
    };
    /** Answers what the last undo was; `null` = the import has none. */
    const latest = async (view: Record<string, unknown> | null): Promise<void> => {
      const [request, ...others] = http.match(`${RUN}/reverts/latest`).filter(({ cancelled }) => !cancelled);
      expect(others.length).toBe(0);
      request.flush(ok(view));
      await settle(1);
      fixture.detectChanges();
    };
    const status = (patch: Record<string, unknown> = {}) => ({
      public_id: 'rev-1',
      run_public_id: 'imp_test_1',
      status: 'partial',
      counts: { total: 398, reverted: 384, already_reverted: 0, blocked: 14, failed: 0, not_applicable: 0 },
      finished_at: '2026-12-25T11:00:00.000Z',
      run_status: 'partially_reverted',
      stop: null,
      unrecognised: 0,
      ...patch,
    });

    it('más de 20 bloqueados: 20 a la vista y el resto en el archivo; quien no puede bajarlo los ve aquí', async () => {
      const many = [importRevertRecordsFixture('products', { reverted: 264, blocked: 134 })];
      const held = { ...blocked14, records: [importRevertRecordsFixture('products', { blocked: 134 })], blocked_records: importRevertBlockedFixture(100), so_far: many };
      const lines = (): number => el().querySelectorAll('[data-testid="blocked"] li').length;
      await open(undone());
      await latest(status({ so_far: many }));
      await preview(held);
      await answerRows();
      button('Ver cuáles')!.click();
      fixture.detectChanges();
      expect([lines(), part('blocked-rest')]).toEqual([21, 'Ver los 134 en un archivo:']);
      expect(part('blocked-download')).toBe('Descargar bloqueados');
    });

    it('de principio a fin: 384 y 14 antes de aceptar, el avance, y después lo mismo', async () => {
      await open(loaded());
      expect(part('undo-until')).toBe('Puedes deshacer hasta el 31 dic. 2099');
      button('Deshacer importación')!.click();
      fixture.detectChanges();
      http.expectOne(RUN).flush(ok(loaded()));
      fixture.detectChanges();
      await preview({ ...blocked14, to_revert: 768, records: so_far, so_far: undefined });
      const dialog = el().querySelector('app-import-revert-dialog')!;
      expect(clean(dialog)).toContain('Se desharán 384 productos y su inventario');
      expect(clean(dialog)).toContain('14 productos no se pueden deshacer');

      button('Deshacer 384 productos', dialog)!.click();
      http.expectOne(`${RUN}/revert`).flush(ok(status({ status: 'queued', finished_at: null })));
      await settle(2);
      http.expectOne(RUN).flush(ok(loaded({ status: 'reverting' })));
      await settle(2);
      fixture.detectChanges();
      expect(h1()).toBe('Deshaciendo la importación');
      expect(el().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('0');

      const event = { type: 'import.progress', public_id: 'imp_test_1', status: 'reverting', needs_input_reason: null, stage: 'revert', percent: 60, counters: counters({}), eta_range: null, message_key: 'imports.progress.revert', target: 'products' };
      stream.next({ kind: 'progress', event });
      await settle(2);
      fixture.detectChanges();
      expect(part('undoing')).toBe('Deshaciendo Productos');
      expect(el().querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('60');
      expect(part('counters')).toBe('');
      expect(part('stop')).toBe('');

      stream.next({ kind: 'progress', event: { ...event, status: 'partially_reverted', percent: 100 } });
      http.expectOne(RUN).flush(ok(undone()));
      await settle(2);
      fixture.detectChanges();
      await latest(status({ so_far }));
      await preview(blocked14);
      await answerRows();
      expect(h1()).toBe('Deshiciste una parte');
      expect(part('revert-summary')).toBe('Se deshicieron 384 productos y su inventario · 14 bloqueados · 0 fallidos');
      expect(stats()[0]).toContain('Deshechos384');
      expect(stats()[1]).toContain('Bloqueados14');
      expect(part('blocked')).toContain('14 productos no se pueden deshacer');
      // Nothing of what stayed can be undone now: no button that does nothing.
      expect(button('Reintentar los')).toBeUndefined();
      expect(button('Deshacer lo que queda')).toBeUndefined();
      expect(part('undo-until')).toBe('');
      expect(solids().length).toBe(1);
    });

    it('reemplazada por otra importación: dice cuál, también si solo se deshizo una parte; sin el dato, como siempre', async () => {
      const replaced_by = { public_id: 'imp_9', number: 131 };
      const cases: [Partial<ImportRunView>, string][] = [
        [{ status: 'reverted', replaced_by }, 'Saldos iniciales reemplazados por la importación #131'],
        [{ status: 'partially_reverted', replaced_by }, 'Saldos iniciales reemplazados por la importación #131'],
        [{ status: 'reverted' }, 'Deshiciste esta importación'],
        [{ status: 'partially_reverted' }, 'Deshiciste una parte'],
        [{ status: 'completed', replaced_by }, '¡Listo! Ya están en tu tienda'],
      ];
      for (const [patch, title] of cases) {
        store.reset();
        fixture?.destroy();
        await open(undone(patch));
        for (const request of http.match(`${RUN}/revert/preview`)) {
          if (!request.cancelled) request.flush(ok(importRevertPreviewFixture(blocked14)));
        }
        await settle(2);
        fixture.detectChanges();
        expect(h1()).toBe(title);
      }
    });

    it('sin botón: pasados los 7 días, sin permiso, de otra persona sin poder ver lo de todos, sin nada cargado o apagado', async () => {
      const cases: [string, () => ImportRunView][] = [
        ['vencida', () => loaded({ undo_until: '2020-01-01T00:00:00.000Z' })],
        ['de otra persona', () => loaded({ actor: { name: 'Ana', is_me: false } })],
        ['nada cargado', () => loaded({ counters: counters({ created: 0 }) })],
        ['deshecha', () => loaded({ status: 'reverted', counters: counters({ reverted: 398 }) })],
        ['sin permiso', () => (permissions.pop(), loaded())],
        ['apagado', () => (permissions.push('store:imports:revert'), (scope.undo = false), loaded())],
      ];
      for (const [name, run] of cases) {
        store.reset();
        fixture?.destroy();
        await open(run());
        expect(part('undo-until')).withContext(name).toBe('');
        expect(button('Deshacer')).withContext(name).toBeUndefined();
      }
    });

    it('quien puede ver lo de todos deshace lo de otra persona, y ve que está en curso sin un porcentaje inventado', async () => {
      permissions.push('store:imports:read');
      await open(loaded({ actor: { name: 'Ana', is_me: false } }));
      expect(button('Deshacer importación')).toBeDefined();
      store.reset();
      fixture.destroy();
      await open(loaded({ status: 'reverting', actor: { name: 'Ana', is_me: false } }));
      expect(part('undoing')).toBe('Deshaciendo la importación');
      expect(el().querySelector('[role="progressbar"]')).toBeNull();
    });

    it('con aprobados, «Reintentar los bloqueados»; con fallidos, los suyos; con módulos sin deshacer, «lo que queda»', async () => {
      await open(undone());
      // One question to the server, not three.
      const seen = { ...blocked14, to_revert: 10, retryable: { blocked: 3, failed: 2 }, so_far: [{ ...so_far[0], failed: 2 }] };
      expect(await preview(seen)).toEqual({ scope: 'all' });
      expect(button('Deshacer lo que queda')).toBeDefined();
      expect(part('revert-summary')).toContain('14 bloqueados · 2 fallidos');
      button('Reintentar los bloqueados')!.click();
      fixture.detectChanges();
      http.expectOne(RUN).flush(ok(undone()));
      fixture.detectChanges();
      expect(await preview({ to_revert: 3 })).toEqual({ scope: 'all', retry: 'blocked' });
      expect(button('Deshacer 3 registros')).toBeDefined();
      expect(button('Reintentar los fallidos')).toBeDefined();
      expect(part('undo-until')).toBe('Puedes deshacer hasta el 31 dic. 2099');
    });

    it('lo que espera aprobación se cuenta aparte y se puede solicitar desde el resultado', async () => {
      await open(undone());
      await preview({
        to_revert: 0,
        blocked: importRevertBlockedFixture(4, 'approval_required'),
        blocked_total: 28,
        records: [importRevertRecordsFixture('products', { blocked: 10, approval: 4 })],
        blocked_records: importRevertBlockedFixture(10),
        so_far: [{ ...so_far[0], blocked: 10, approval: 4 }],
        approval: { required: 4, requested: 0, approved: 0, rejected: 0, pending: 0 },
      });
      expect(part('revert-summary')).toBe('Se deshicieron 384 productos y su inventario · 10 bloqueados · 4 esperan aprobación · 0 fallidos');
      // The cards say the same figures as the summary.
      expect(stats()[1]).toContain('Bloqueados10');
      expect(stats()[2]).toContain('Esperan aprobación4');
      button('Solicitar aprobación de la reversión')!.click();
      http.expectOne(`${RUN}/revert/approval`).flush(ok({}));
      await settle(1);
      fixture.detectChanges();
      await preview(blocked14);
    });

    it('los que ya no esperan aprobación no se suman a los bloqueados: el resumen dice los mismos que trae el archivo', async () => {
      await open(undone());
      const rows = [{ ...so_far[0], blocked: 10, approval: 4 }];
      await latest(status({ so_far: rows }));
      await preview({ ...blocked14, to_revert: 4, retryable: { blocked: 4, failed: 0 }, so_far: rows });
      expect(part('revert-summary')).toContain('10 bloqueados · 4 ya no esperan aprobación');
      expect(stats()[1]).toContain('Bloqueados10');
      expect(stats()[2]).toContain('Ya no esperan aprobación4');
      expect(button('Descargar bloqueados')).toBeDefined();
      expect(button('Reintentar los bloqueados')).toBeDefined();
    });

    it('de 4 que esperaban, 1 aprobado, 1 vendido y 2 pendientes: cada uno se cuenta donde está ahora', async () => {
      await open(undone());
      await latest(status({ so_far: [{ ...so_far[0], blocked: 10, approval: 4 }] }));
      await preview({
        ...blocked14,
        to_revert: 1,
        records: [importRevertRecordsFixture('products', { reverted: 1, blocked: 11, approval: 2 })],
        so_far: [{ ...so_far[0], blocked: 11, approval: 3 }],
        approval: { required: 2, requested: 4, approved: 1, rejected: 0, pending: 2 },
      });
      expect(part('revert-summary')).toContain('11 bloqueados · 2 esperan aprobación · 1 ya no espera aprobación');
      expect(stats()[1]).toContain('Bloqueados11');
      expect(stats()[2]).toContain('Esperan aprobación2');
      expect(stats()[3]).toContain('Ya no esperan aprobación1');
      expect(part('approval')).toContain('2 ajustes necesitan aprobación');
    });

    it('todos los que esperaban se vendieron: la lista los muestra y se pueden descargar', async () => {
      await open(undone());
      await latest(status({ so_far: [{ ...so_far[0], blocked: 0, approval: 14 }] }));
      expect(button('Descargar bloqueados')).toBeUndefined();
      await preview(blocked14);
      expect(part('revert-summary')).toContain('14 bloqueados · 0 fallidos');
      expect(button('Descargar bloqueados')).toBeDefined();
    });

    it('sin el permiso del módulo que se quedó no se ofrece un archivo que el servidor negaría', async () => {
      permissions = permissions.filter((name) => !ofProducts.includes(name));
      await open(undone({ undo_until: '2020-01-01T00:00:00.000Z' }));
      await latest(status({ so_far }));
      expect(part('revert-summary')).toContain('14 bloqueados');
      expect(button('Descargar bloqueados')).toBeUndefined();
    });

    it('otra pestaña deshizo sin cambiar ninguna cifra: al releer la importación, manda el motivo del último', async () => {
      await open(loaded());
      await latest(status({ status: 'failed', stop: 'lock_wait_exhausted' }));
      expect(part('revert-stop')).toContain('otra importación ocupaba la tienda');
      button('Deshacer importación')!.click();
      fixture.detectChanges();
      http.expectOne(RUN).flush(ok(loaded()));
      fixture.detectChanges();
      http.expectOne(`${RUN}/revert/preview`).flush({ error_code: 'IMPORT_RUN_STATE_CONFLICT', message: 'x' }, { status: 409, statusText: 'Conflict' });
      await settle(1);
      http.expectOne(RUN).flush(ok(loaded()));
      await settle(2);
      fixture.detectChanges();
      await latest(status({ public_id: 'rev-2', status: 'failed', stop: 'forbidden' }));
      expect(part('revert-stop')).toContain('ya no tienes permiso');
      await answerRows();
    });

    it('mientras se calcula qué queda no hay plazo ni botón; si no se pudo calcular, «lo que queda»', async () => {
      await open(undone());
      await latest(status({ so_far: [{ ...so_far[0], failed: 2 }] }));
      expect(part('revert-summary')).toContain('14 bloqueados · 2 fallidos');
      expect(part('undo-until')).toBe('');
      expect(button('Deshacer lo que queda')).toBeUndefined();
      // The file has the blocked ones only, and says so.
      expect(part('download-without')).toBe('El archivo no incluye los 2 fallidos, que siguen en tu tienda');
      http.expectOne(`${RUN}/revert/preview`).flush(null, { status: 500, statusText: 'Error' });
      await settle(2);
      fixture.detectChanges();
      expect(button('Deshacer lo que queda')).toBeDefined();
      expect(part('undo-until')).toContain('Puedes deshacer hasta el');
    });

    it('un deshacer que se detuvo sin cambiar nada lo dice con su motivo y deja intentar de nuevo', async () => {
      await open(loaded());
      await latest(status({ status: 'failed', stop: 'lock_wait_exhausted', unrecognised: 2 }));
      expect(h1()).toBe('¡Listo! Ya están en tu tienda');
      expect(part('revert-summary')).toBe('No se deshizo ningún registro');
      expect(part('revert-stop')).toContain('otra importación ocupaba la tienda');
      expect(part('revert-unrecognised')).toContain('2 filas quedan para revisar a mano');
      expect(button('Deshacer importación')).toBeDefined();
    });

    it('vencida y abierta en otra pestaña, o sin permiso para deshacer: 384 y 14 a la vista, sin preguntar qué falta', async () => {
      await open(undone({ undo_until: '2020-01-01T00:00:00.000Z', detail_level: 'summary' }));
      await latest(status({ so_far }));
      const seen = (): void => {
        expect(part('revert-summary')).toBe('Se deshicieron 384 productos y su inventario · 14 bloqueados · 0 fallidos');
        expect(stats()[0]).toContain('Deshechos384');
        expect(stats()[1]).toContain('Bloqueados14');
        expect(part('undo-until')).toBe('');
      };
      seen();
      // Every one of them, with its reason.
      button('Descargar bloqueados')!.click();
      http.expectOne({ method: 'GET', url: `${RUN}/reverts/latest/blocked` }).flush(new Blob(['x']));
      expect(downloaded).toEqual(['importacion-123-bloqueados.xlsx']);

      store.reset();
      fixture.destroy();
      permissions.pop();
      await open(undone());
      await latest(status({ so_far }));
      seen();
      expect(button('Descargar bloqueados')).toBeUndefined();
    });

    it('dos deshacer desde pestañas distintas: manda el último, aunque el anterior fuera de esta', async () => {
      await open(undone());
      await latest(status({ public_id: 'rev-2', stop: 'forbidden', so_far }));
      await preview(blocked14);
      expect(part('revert-stop')).toContain('ya no tienes permiso');
      expect(sessionStorage.length).toBe(0);
    });

    it('solo quedan vendidos: sin botón y sin «Puedes deshacer hasta el…», también si no se deshizo nada', async () => {
      await open(loaded({ counters: counters({ blocked: 28 }) }));
      await latest(status({ status: 'completed', so_far: [importRevertRecordsFixture('products', { blocked: 14 })] }));
      await preview({ ...blocked14, so_far: [importRevertRecordsFixture('products', { blocked: 14 })] });
      expect(part('revert-summary')).toBe('No se deshizo ningún registro · 14 bloqueados');
      expect(part('undo-until')).toBe('');
      expect(button('Deshacer importación')).toBeUndefined();
    });

    it('el plazo vence con la pantalla abierta: se va el botón, y lo que esperaba aprobación solo se queda', async () => {
      await open(undone({ undo_until: new Date(Date.now() + 1500).toISOString() }));
      await latest(status({ so_far: [{ ...so_far[0], blocked: 10, approval: 4 }] }));
      await preview({
        ...blocked14,
        to_revert: 3,
        retryable: { blocked: 3, failed: 0 },
        records: [importRevertRecordsFixture('products', { reverted: 3, blocked: 7, approval: 4 })],
        so_far: [{ ...so_far[0], blocked: 10, approval: 4 }],
        approval: { required: 4, requested: 0, approved: 0, rejected: 0, pending: 0 },
      });
      expect(button('Reintentar los bloqueados')).toBeDefined();
      expect(part('revert-summary')).toContain('10 bloqueados · 4 esperan aprobación');
      expect(part('blocked')).not.toBe('');
      await new Promise((resolve) => setTimeout(resolve, 1600));
      fixture.detectChanges();
      expect(button('Reintentar los bloqueados')).toBeUndefined();
      expect(button('Solicitar aprobación')).toBeUndefined();
      expect(part('undo-until')).toBe('');
      // The list of before says 10: the summary and the file have all of them.
      expect(part('blocked')).toBe('');
      expect(button('Descargar bloqueados')).toBeDefined();
      expect(part('revert-summary')).toContain('14 bloqueados');
      expect(stats()[1]).toContain('Bloqueados14');
    });

    it('enlaza el ajuste que devolvió el inventario y el asiento de reversión; sin permiso no vienen y no se ven', async () => {
      await open(undone());
      await latest(
        status({
          so_far,
          documents: [
            { kind: 'adjustment', total: 7, first: [{ id: 91, number: null }, { id: 90, number: null }] },
            { kind: 'entry', total: 1, first: [{ id: 55, number: 'AC-55' }] },
          ],
        }),
      );
      const links = Array.from(el().querySelectorAll('[data-testid="revert-document"] a')).map((a) => [
        clean(a),
        a.getAttribute('href'),
      ]);
      expect(links).toEqual([
        ['Ajuste #91', '/admin/inventory/adjustments?adjustmentId=91'],
        ['Ajuste #90', '/admin/inventory/adjustments?adjustmentId=90'],
        ['y 5 más en Ajustes', '/admin/inventory/adjustments'],
        ['AC-55', '/admin/accounting/journal-entries?entryId=55'],
      ]);
      store.reset();
      fixture.destroy();
      await open(undone());
      await latest(status({ so_far, documents: [] }));
      expect(part('revert-document')).toBe('');
    });

    it('si nadie puede decir los productos, no muestra la cuenta doble; clientes y proveedores sí tienen la suya', async () => {
      await open(undone({ undo_until: '2020-01-01T00:00:00.000Z' }));
      expect(part('revert-summary')).toBe('Lo demás sigue en tu tienda');
      expect(stats()).toEqual([]);
      expect(text()).not.toContain('768');
      store.reset();
      fixture.destroy();
      await open(
        undone({
          undo_until: '2020-01-01T00:00:00.000Z',
          tables: [importTableFixture({ target: 'customers' })],
          counters: counters({ reverted: 28, blocked: 2 }),
        }),
      );
      expect(part('revert-summary')).toBe('Se deshicieron 28 registros · 2 bloqueados · 0 fallidos');
      expect(stats()[0]).toContain('Deshechos28');
    });

    it('deshacer solo Clientes: sus bloqueados siguen en el resumen aunque en Productos falte aprobar inventario', async () => {
      await open(undone());
      await preview({
        to_revert: 0,
        records: [importRevertRecordsFixture('customers', { blocked: 5 }), importRevertRecordsFixture('products', { approval: 14 })],
        blocked_records: importRevertBlockedFixture(5),
        approval: { required: 14, requested: 0, approved: 0, rejected: 0, pending: 0, unrequested: 14 },
        so_far: [importRevertRecordsFixture('customers', { reverted: 20, blocked: 5, gone: 2 })],
      });
      expect(part('revert-summary')).toBe('Se deshicieron 20 clientes · 5 bloqueados · 0 fallidos · 2 ya no existían');
      expect(stats()[1]).toContain('Bloqueados5');
      expect(part('approval')).toContain('14 ajustes necesitan aprobación');
    });

    it('los textos vuelven a prometer el deshacer cuando se enciende', async () => {
      expect(IMPORT_CONFIRM_COPY.notUndone('15 dic.')).toContain('Podrás deshacerlo hasta el 15 dic.');
      expect(IMPORT_CONFIRM_COPY.stockEntriesStay).toContain('también se anulan');
      expect(IMPORT_APPLY_COPY.stopText).toBe('Lo ya cargado se queda: podrás deshacerlo o continuar después');
      await open(loaded({ status: 'partial', can_continue_until: '2099-12-31T09:00:00.000Z' }));
      expect(part('undo-until')).toBe('Lo que cargues ahora también se podrá deshacer hasta el 31 dic. 2099');
      // Said once: the section of the undo already tells it.
      expect(part('continue-undo')).toBe('');
      expect(solids()).toEqual(['Continuar']);
    });

    it('el avance del deshacer no hereda el de la carga', () => {
      const load = { public_id: 'imp_test_1', revision: 5, status: 'applying' as const };
      rememberApplyProgress(load, { percent: 100, current: 'products' });
      expect(recallApplyProgress({ ...load, status: 'reverting' }).percent).toBe(0);
    });
  });

  // ─── Textos ───────────────────────────────────────────────────────────────

  it('sin el deshacer encendido ningún texto dice que se puede, y todos los iconos existen', () => {
    const scope = IMPORT_ENABLED_SCOPE as { undo: boolean };
    scope.undo = false;
    const texts = (value: unknown): string[] =>
      typeof value === 'string'
        ? [value]
        : typeof value === 'function'
          ? [String((value as (...args: unknown[]) => unknown)(2, 3, 4, 5))]
          : value && typeof value === 'object'
            ? Object.values(value).flatMap(texts)
            : [];
    const all = [IMPORT_APPLY_COPY, IMPORT_CONFIRM_COPY, IMPORT_ORIGINAL_COPY].flatMap(texts);
    scope.undo = true;
    expect(all.length).toBeGreaterThan(50);
    for (const sentence of all) {
      expect(sentence).not.toMatch(/(puedes|podr[áa]s|se puede|quieres) (deshacer|anular)/i);
      expect(sentence).not.toMatch(/^deshacer/i);
    }
    for (const icon of ['alert-triangle', 'hourglass', 'shield-alert', 'timer', 'square', 'check-circle', 'loader-2', 'circle', 'refresh-cw', 'ban', 'x-circle', 'copy', 'clock', 'info', 'lock', 'download', 'rotate-ccw', 'trash-2']) {
      expect(Object.keys(ICON_REGISTRY)).toContain(icon);
    }
  });
});

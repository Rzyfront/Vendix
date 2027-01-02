import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import { ListSearchBarComponent } from '../../../../../../../shared/components/list-search-bar/list-search-bar.component';
import { ResponsiveDataViewComponent } from '../../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_TARGET_KEYS, importTargetEnabled } from '../../../../../../../shared/constants/imports-contract';
import { importShortDate } from '../../constants/copy/history';
import { IMPORTS_ROUTES } from '../../imports.routes';
import type { ImportHistoryRow, ImportHistoryStats } from '../../services/history.api';
import { ImportProgressSse } from '../../services/import-progress.sse';
import { importRunViewFixture } from '../../state/import-run.testing';
import { importRevertPreviewFixture } from '../../components/import-revert-dialog/import-revert.testing';
import { ImportHistoryPageComponent, type ImportHistoryItem } from './history-page.component';

const HISTORY = `${environment.apiUrl}/store/imports/history`;
const LOADS = `${environment.apiUrl}/store/bulk-uploads`;

const importRow = (over: Record<string, unknown> = {}): ImportHistoryRow =>
  ({
    key: 'import:run-124',
    via: 'importer',
    number: 124,
    public_id: 'run-124',
    log_id: null,
    created_at: '2026-01-05T03:00:00.000Z',
    user_name: 'Ana Ruiz',
    is_me: true,
    files: [{ name: 'productos_siigo.xlsx', chat_attachment: null }],
    modules: [{ target: 'products', count: 4310 }],
    ai_percent: null,
    status: 'completed',
    needs_input_reason: null,
    close_reason: null,
    can_open: true,
    available_actions: [],
    ...over,
  }) as ImportHistoryRow;

const loadRow = (over: Record<string, unknown> = {}): ImportHistoryRow =>
  importRow({
    key: 'log:31',
    via: 'template',
    number: null,
    public_id: null,
    log_id: 31,
    user_name: 'Luis',
    is_me: false,
    files: [{ name: 'clientes.xlsx', chat_attachment: null }],
    modules: [{ target: 'customers', count: 230 }],
    ...over,
  });

const STATS: ImportHistoryStats = { imports: 12, records: 4310, ai_percent: null, undoable: null };

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Como dueño o empleado de una tienda, en Configuración > Importación
 * inteligente > Historial, quiero ver en una sola lista lo que cargué con el
 * importador, con plantilla y con Vex, para saber qué entró y por dónde.
 */
describe('Historial (u5-05, §14.7 · fila u5-05 de §14.13)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];

  beforeEach(async () => {
    // Solo la fecha queda fija (sin `install`): `settle` usa temporizadores reales.
    jasmine.clock().mockDate(new Date('2026-12-31T17:00:00Z'));
    permissions = ['store:imports:use'];
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/settings/imports', children: IMPORTS_ROUTES }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (name: string) => permissions.includes(name) },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify({ ignoreCancelled: true });
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const historyRequest = (): TestRequest => http.expectOne((req) => req.url === HISTORY);
  const answer = async (request: TestRequest, rows: ImportHistoryRow[], total = rows.length, stats = STATS) => {
    const page = Number(request.request.params.get('page'));
    request.flush({ success: true, data: rows, meta: { total, page, limit: 20, stats } });
    await settle();
    harness.detectChanges();
  };
  const open = async (rows: ImportHistoryRow[], total?: number, stats?: ImportHistoryStats): Promise<void> => {
    await harness.navigateByUrl('/admin/settings/imports/history');
    await answer(historyRequest(), rows, total, stats);
  };
  const page = (): ImportHistoryPageComponent =>
    harness.fixture.debugElement.query(By.directive(ImportHistoryPageComponent)).componentInstance;
  const view = (): ResponsiveDataViewComponent =>
    harness.fixture.debugElement.query(By.directive(ResponsiveDataViewComponent)).componentInstance;
  /** The mobile cards always paint; the table waits for the viewport. */
  const cards = (): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>('app-item-list .item-card'));
  const menus = (): HTMLButtonElement[] =>
    Array.from(root().querySelectorAll<HTMLButtonElement>('app-item-list [data-testid="row-actions-trigger"]'));
  /** La acción de una tarjeta: el botón directo si es la única, o la opción de su menú «⋯» (que queda abierto). */
  const labelled = (label: string): HTMLButtonElement | null => {
    const direct = root().querySelector<HTMLButtonElement>(`app-item-list button[aria-label="${label}"]`);
    if (direct) return direct;
    for (const trigger of menus()) {
      trigger.click();
      harness.detectChanges();
      const option = document.querySelector<HTMLButtonElement>(
        `[data-testid="row-actions-menu"] [role="menuitem"][aria-label="${label}"]`,
      );
      if (option) return option;
      trigger.click();
      harness.detectChanges();
    }
    return null;
  };
  const buttonByText = (text: string): HTMLButtonElement | undefined =>
    Array.from(root().querySelectorAll('button')).find((button) => button.textContent?.trim() === text);
  const stats = (): string[] =>
    Array.from(root().querySelectorAll('.stats-container app-stats')).map(
      (card) => card.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    );

  it('lista las 3 vías con su nombre, la columna # y los textos de §14.7', async () => {
    await open([
      importRow(),
      loadRow(),
      loadRow({ key: 'log:32', log_id: 32, via: 'vex', modules: [{ target: 'journal_entries', count: 9 }] }),
    ]);
    const items = view().data() as ImportHistoryItem[];
    expect(items.map((i) => [i.number, i.via_label, i.files, i.modules, i.who])).toEqual([
      ['#124', 'Importación inteligente', 'productos_siigo.xlsx', 'Productos 4.310', 'Ana Ruiz'],
      ['—', 'Carga con plantilla', 'clientes.xlsx', 'Clientes 230', 'Luis'],
      ['—', 'Vex', 'clientes.xlsx', 'Asientos 9', 'Luis'],
    ]);
    // 03:00 UTC is still the day before in the store.
    expect(items[0].date).toBe('4 ene.');
    expect(view().columns().map((c) => c.label)).toEqual(['#', 'Fecha', 'Quién', 'Archivos', 'Módulos', 'Estado', 'Vía']);
    expect(cards().length).toBe(3);
    expect(cards()[0].textContent).toContain('Completada');
    expect(cards()[1].textContent).toContain('Carga con plantilla');
  });

  it('la tabla de escritorio pinta la insignia de la vía y la del estado', async () => {
    await open([importRow({ status: 'needs_input', needs_input_reason: 'decisions' })]);
    // The test window is narrower than `md`: show the table so its viewport block loads.
    root().querySelector('app-table')!.parentElement!.style.setProperty('display', 'block', 'important');
    for (let i = 0; i < 40 && !root().querySelector('app-table app-import-origin-badge'); i++) {
      root().querySelector('app-table')?.scrollIntoView();
      await new Promise((resolve) => setTimeout(resolve, 10));
      harness.detectChanges();
    }
    const table = root().querySelector('app-table')!;
    expect(table.querySelector('app-import-origin-badge')?.textContent?.trim()).toBe('Importación inteligente');
    expect(table.querySelector('app-import-status-badge')?.textContent?.trim()).toBe('Requiere tu decisión');
  });

  it('muestra «Este mes» y «Registros este mes»; la IA espera su entrega y deshacer, a que el servidor lo ofrezca', async () => {
    await open([importRow()]);
    expect(stats().length).toBe(2);
    expect(stats()[0]).toContain('Este mes12');
    expect(stats()[1]).toContain('Registros este mes4.310');
    expect(root().textContent).not.toContain('Deshacer');
    expect(root().textContent).not.toContain('Se pueden deshacer');
  });

  it('con IA y deshacer encendidos salen las 4 tarjetas y la columna IA', async () => {
    await open([importRow({ ai_percent: 0.4 })], 1, { ...STATS, ai_percent: 18.2, undoable: 3 });
    expect(stats()[2]).toContain('IA este mes18 %');
    expect(stats()[3]).toContain('Se pueden deshacer3');
    expect(view().columns().map((c) => c.label)).toContain('IA');
    expect((view().data()[0] as ImportHistoryItem).ai).toBe('menos del 1 %');
  });

  it('«Deshacer» sale solo si el servidor lo ofrece; al confirmar abre la importación, que muestra el avance', async () => {
    await open([importRow({ available_actions: ['revert'] }), importRow({ key: 'import:run-9', public_id: 'run-9', number: 9 })]);
    expect(labelled('Deshacer importación #9')).toBeNull();
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    labelled('Deshacer importación #124')!.click();
    harness.detectChanges();
    const run = `${environment.apiUrl}/store/imports/run-124`;
    http.expectOne(run).flush({
      data: importRunViewFixture({ public_id: 'run-124', number: 124, status: 'completed', undo_until: '2099-12-11T20:00:00.000Z' }),
    });
    harness.detectChanges();
    http.expectOne(`${run}/revert/preview`).flush({ data: importRevertPreviewFixture({ to_revert: 384 }) });
    harness.detectChanges();
    const dialog = root().querySelector('app-import-revert-dialog')!;
    expect(dialog.textContent).toContain('Deshacer la importación #124');
    expect(dialog.textContent).toContain('Se desharán 384 registros');
    dialog.querySelector<HTMLButtonElement>('[data-testid="confirm"] button')!.click();
    http.expectOne(`${run}/revert`).flush({ data: { public_id: 'rev-1', run_public_id: 'run-124' } });
    harness.detectChanges();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-124']);
    expect(root().querySelector('app-import-revert-dialog')).toBeNull();
    sessionStorage.clear();
  });

  it('una importación abre su detalle; «Ver» hace lo mismo con el teclado', async () => {
    await open([importRow()]);
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    cards()[0].click();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-124']);
    labelled('Ver importación #124')!.click();
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('una importación hecha en Vex dice «Vex», lleva su número y su estado, y abre la importación', async () => {
    await open([importRow({ via: 'vex', number: 31, public_id: 'run-31', status: 'ready' })]);
    const item = view().data()[0] as ImportHistoryItem;
    expect([item.number, item.via_label, item.state.status]).toEqual(['#31', 'Vex', 'ready']);
    expect(cards()[0].textContent).toContain('#31 · Vex');
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    labelled('Ver importación #31')!.click();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-31']);
  });

  it('una carga vieja abre su detalle de hoy, y si falla se puede reintentar', async () => {
    await open([loadRow()]);
    cards()[0].click();
    harness.detectChanges();
    http.expectOne(`${LOADS}/31`).flush(null, { status: 500, statusText: 'error' });
    await settle();
    harness.detectChanges();
    buttonByText('Reintentar')!.click();
    harness.detectChanges();
    http.expectOne(`${LOADS}/31`).flush({
      success: true,
      data: {
        id: 31, upload_type: 'customers', file_name: 'clientes.xlsx', total_rows: 230, successful_rows: 228,
        created_rows: null, failed_rows: 2, skipped_rows: 0, status: 'partial', result_reference: null,
        user_name: 'Luis', created_at: '2026-01-05T03:00:00.000Z',
      },
    });
    await settle();
    harness.detectChanges();
    const detail = Array.from(document.querySelectorAll('app-import-load-detail-modal dl > div')).map((field) =>
      field.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(detail).toContain('Cargadas228');
    expect(detail).toContain('Con error2');
    expect(detail.some((field) => field?.startsWith('Creadas'))).toBe(false);
    buttonByText('Cerrar')!.click();
    harness.detectChanges();
    expect(document.querySelector('app-import-load-detail-modal')).toBeNull();
  });

  it('la fila abre lo que trae, no lo que diga su vía (u5-04a)', async () => {
    await open([importRow({ via: 'vex' }), loadRow({ via: 'importer' })]);
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    cards()[0].click();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'run-124']);
    cards()[1].click();
    harness.detectChanges();
    expect(navigate).toHaveBeenCalledTimes(1);
    http.expectOne(`${LOADS}/31`);
    expect((view().data() as ImportHistoryItem[]).map((i) => i.via_label)).toEqual(['Vex', 'Importación inteligente']);
  });

  describe('Archivo original (u5-04a)', () => {
    const LABEL = 'Archivo original de la importación #124';

    it('se descarga desde el historial', async () => {
      permissions.push('store:imports:archive:read');
      await open([importRow()]);
      labelled(LABEL)!.click();
      harness.detectChanges();
      http
        .expectOne(`${environment.apiUrl}/store/imports/run-124`)
        .flush({ success: true, data: { sources: [{ source_id: 7, file_name: 'productos_siigo.xlsx' }] } });
      await settle();
      harness.detectChanges();
      const names: string[] = [];
      spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
        names.push(this.download);
      });
      const modal = document.querySelector('app-import-history-original-modal')!;
      expect(modal.textContent).not.toContain('Eliminar archivo original');
      Array.from(modal.querySelectorAll('button')).find((b) => b.textContent!.includes('Descargar archivo original'))!.click();
      http.expectOne(`${environment.apiUrl}/store/imports/run-124/sources/7/original`).flush(new Blob(['x']));
      expect(names).toEqual(['productos_siigo.xlsx']);
    });

    it('el dueño también puede eliminarlo desde aquí', async () => {
      permissions.push('store:imports:archive:read', 'store:imports:archive:delete');
      await open([importRow()]);
      labelled(LABEL)!.click();
      harness.detectChanges();
      http
        .expectOne(`${environment.apiUrl}/store/imports/run-124`)
        .flush({ success: true, data: { sources: [{ source_id: 7, file_name: 'a.xlsx' }] } });
      await settle();
      harness.detectChanges();
      expect(document.querySelector('app-import-history-original-modal')!.textContent).toContain('Eliminar archivo original');
    });

    it('no sale sin permiso, en un borrador ni en una carga con plantilla', async () => {
      await open([importRow()]);
      expect(labelled(LABEL)).toBeNull();
      permissions.push('store:imports:archive:read');
      page().load();
      await answer(historyRequest(), [importRow({ status: 'ready' }), loadRow()]);
      expect(labelled(LABEL)).toBeNull();
      expect(menus().length).toBe(0);
    });
  });

  it('sin permiso para ver su detalle, la carga vieja no es clicable ni ofrece «Ver»', async () => {
    await open([loadRow({ can_open: false })]);
    expect(labelled('Ver carga de clientes.xlsx')).toBeNull();
    expect(cards()[0].classList).toContain('!cursor-default');
    cards()[0].click();
    harness.detectChanges();
    http.expectNone(`${LOADS}/31`);
    expect(document.querySelector('app-import-load-detail-modal')).toBeNull();
  });

  describe('Descartar', () => {
    const draft = () => importRow({ status: 'ready', available_actions: ['discard'] });

    it('solo sale en las filas que el servidor lo permite, con su nombre completo', async () => {
      await open([draft(), importRow({ key: 'import:x', public_id: 'x', number: 123, status: 'ready' }), loadRow()]);
      expect(labelled('Descartar importación #124')).not.toBeNull();
      // Las otras dos solo ofrecen «Ver», como botón directo.
      expect(menus().length).toBe(1);
    });

    it('pide confirmación; «Volver» no descarta y «Descartar» sí, y refresca la lista', async () => {
      await open([draft()]);
      labelled('Descartar importación #124')!.click();
      harness.detectChanges();
      expect(root().textContent).toContain('¿Descartar esta importación?');
      buttonByText('Volver')!.click();
      harness.detectChanges();
      expect(page().toDiscard()).toBeNull();
      expect(root().textContent).not.toContain('¿Descartar esta importación?');

      labelled('Descartar importación #124')!.click();
      harness.detectChanges();
      buttonByText('Descartar')!.click();
      harness.detectChanges();
      const cancel = http.expectOne(`${environment.apiUrl}/store/imports/run-124/cancel`);
      expect(cancel.request.method).toBe('POST');
      cancel.flush({ success: true, data: { status: 'cancelled' } });
      expect(toast.success).toHaveBeenCalledWith('Descartaste esta importación');
      await answer(historyRequest(), [importRow({ status: 'cancelled' })]);
      expect(cards()[0].textContent).toContain('Descartada');
      expect(page().toDiscard()).toBeNull();
    });

    for (const [status, text] of [
      ['partial', 'La carga ya había empezado: quedó cargada en parte'],
      ['applying', 'La carga ya había empezado: se está deteniendo'],
      ['completed', 'La carga ya había terminado: no se descartó'],
    ]) {
      it(`si el servidor responde «${status}», el aviso dice lo que pasó (u5-04a)`, async () => {
        await open([draft()]);
        labelled('Descartar importación #124')!.click();
        harness.detectChanges();
        buttonByText('Descartar')!.click();
        http
          .expectOne(`${environment.apiUrl}/store/imports/run-124/cancel`)
          .flush({ success: true, data: { status } });
        expect(toast.info).toHaveBeenCalledOnceWith(text);
        expect(toast.success).not.toHaveBeenCalled();
        await answer(historyRequest(), [importRow({ status: 'completed' })]);
      });
    }

    it('si falla lo dice y vuelve a leer cómo quedó', async () => {
      await open([draft()]);
      labelled('Descartar importación #124')!.click();
      harness.detectChanges();
      buttonByText('Descartar')!.click();
      http
        .expectOne(`${environment.apiUrl}/store/imports/run-124/cancel`)
        .flush(null, { status: 409, statusText: 'conflict' });
      expect(toast.error).toHaveBeenCalledWith('No pudimos descartar la importación; intenta de nuevo');
      await answer(historyRequest(), [importRow({ status: 'applying' })]);
      expect(labelled('Descartar importación #124')).toBeNull();
      expect(cards()[0].textContent).toContain('Cargando');
    });
  });

  it('vacío: «Todavía no has importado nada» con «Nueva importación», que abre Subir', async () => {
    await open([]);
    expect(root().textContent).toContain('Todavía no has importado nada');
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    const action = Array.from(root().querySelectorAll('app-empty-state button')).find((b) =>
      b.textContent?.includes('Nueva importación'),
    ) as HTMLButtonElement;
    action.click();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/imports', 'new']);
  });

  it('vacío para quien no puede importar: sin un botón que no le serviría', async () => {
    permissions = ['store:bulk_uploads:read'];
    await open([]);
    expect(root().textContent).toContain('Todavía no has importado nada');
    expect(root().querySelector('app-empty-state button')).toBeNull();
  });

  it('error: «Reintentar» vuelve a pedir la lista', async () => {
    await harness.navigateByUrl('/admin/settings/imports/history');
    historyRequest().flush(null, { status: 500, statusText: 'error' });
    await settle();
    harness.detectChanges();
    expect(root().textContent).toContain('No pudimos cargar el historial');
    Array.from(root().querySelectorAll<HTMLButtonElement>('app-empty-state button'))
      .find((b) => b.textContent?.includes('Reintentar'))!
      .click();
    await answer(historyRequest(), [importRow()]);
    expect(cards().length).toBe(1);
  });

  it('buscar y filtrar piden la página 1 con sus parámetros; «Limpiar filtros» los quita', async () => {
    await open([importRow()], 45);
    page().onPage(3);
    const third = historyRequest();
    expect(third.request.params.get('page')).toBe('3');
    await answer(third, [importRow()], 45);

    const bar: ListSearchBarComponent = harness.fixture.debugElement.query(
      By.directive(ListSearchBarComponent),
    ).componentInstance;
    bar.searchChange.emit(' siigo ');
    let request = historyRequest();
    expect(request.request.params.get('page')).toBe('1');
    expect(request.request.params.get('search')).toBe('siigo');
    await answer(request, [importRow()]);

    bar.filterChange.emit({ status: 'draft', module: 'products', via: 'importer' });
    request = historyRequest();
    expect(request.request.params.keys().sort()).toEqual(['limit', 'module', 'page', 'search', 'status', 'via']);
    await answer(request, []);
    expect(root().textContent).toContain('Nada coincide con tu búsqueda');
    expect(root().textContent).not.toContain('Todavía no has importado nada');

    Array.from(root().querySelectorAll<HTMLButtonElement>('app-empty-state button'))
      .find((b) => b.textContent?.includes('Limpiar filtros'))!
      .click();
    request = historyRequest();
    expect(request.request.params.keys().sort()).toEqual(['limit', 'page']);
    await answer(request, [importRow()]);
  });

  it('los filtros son Estado, Módulo y Vía; «Deshecha» sale porque ya se puede deshacer (O2)', async () => {
    await open([importRow()]);
    expect(page().filters.map((f) => f.label)).toEqual(['Estado', 'Módulo', 'Vía']);
    expect(page().filters[0].options!.map((o) => o.label)).toContain('Deshecha');
    expect(page().filters[2].options!.map((o) => o.label)).toEqual(['Importación inteligente', 'Carga con plantilla', 'Vex']);
  });

  it('«Módulo» solo ofrece lo que se puede importar hoy o tiene carga con plantilla (u5-04a)', async () => {
    await open([importRow()]);
    const offered = page().filters[1].options!.map((o) => String(o.value));
    const templates = ['products', 'product_images_zip', 'employees', 'inventory_adjustments', 'customers', 'bank_statement', 'purchase_orders', 'memberships', 'document_lines', 'suppliers', 'menu_items', 'recipes', 'services', 'service_stations', 'journal_entries'];
    for (const target of templates) expect(offered).withContext(target).toContain(target);
    for (const target of offered) {
      expect(importTargetEnabled(target) || templates.includes(target)).withContext(target).toBeTrue();
    }
    expect(offered.length).toBeLessThan(IMPORT_TARGET_KEYS.length);
  });

  it('dice qué pasó con el archivo que vino de Vex y cuántos archivos hay', async () => {
    await open([
      importRow({
        files: [
          { name: 'a.xlsx', chat_attachment: 'deleted' },
          { name: 'b.xlsx', chat_attachment: null },
          { name: 'c.xlsx', chat_attachment: null },
        ],
      }),
      importRow({ key: 'import:y', files: [{ name: 'd.xlsx', chat_attachment: 'linked' }] }),
    ]);
    expect(cards()[0].textContent).toContain('a.xlsx y 2 más');
    expect(cards()[0].textContent).toContain('Archivo del chat eliminado tras importar');
    expect(cards()[1].textContent).toContain('El archivo se conserva porque está guardado');
  });

  it('con una carga en curso lo dice y se actualiza sola; un fallo de ese refresco no vacía la lista', async () => {
    await open([loadRow({ status: 'running' })]);
    expect(root().querySelector('p[role="status"]')?.textContent).toContain('Hay cargas en curso');
    expect(cards()[0].textContent).toContain('Cargando');
    page().load(true);
    historyRequest().flush(null, { status: 502, statusText: 'error' });
    await settle();
    harness.detectChanges();
    expect(cards().length).toBe(1);
    page().load(true);
    await answer(historyRequest(), [loadRow()]);
    expect(root().querySelector('p[role="status"]')).toBeNull();
  });

  it('sin botón sólido en la lista (§14.3: el historial no tiene primaria) y con iconos registrados', async () => {
    await open([importRow({ status: 'ready', available_actions: ['discard'] }), loadRow()]);
    const solid = Array.from(root().querySelectorAll('app-import-history-page app-button')).filter((host) =>
      [null, 'primary', 'danger', 'ai'].includes(host.getAttribute('variant')),
    );
    expect(solid.length).toBe(0);
    const icons = [
      ...page().actions.map((a) => a.icon as string),
      ...page().cardConfig.detailKeys!.map((d) => d.icon!),
      'history', 'upload', 'sparkles', 'rotate-ccw', 'search', 'alert-circle',
    ];
    for (const icon of icons) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
  });

  it('fecha corta: «4 dic.» y con año solo cuando es de otro', () => {
    expect(importShortDate('04/12/2026', '10/12/2026')).toBe('4 dic.');
    expect(importShortDate('04/12/2025', '10/12/2026')).toBe('4 dic. 2025');
    expect(importShortDate('', '10/12/2026')).toBe('—');
  });
});

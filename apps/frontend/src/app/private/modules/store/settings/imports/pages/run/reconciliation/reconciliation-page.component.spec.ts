import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { environment } from '../../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../../shared/constants/import-decisions';
import { ImportProgressSse } from '../../../services/import-progress.sse';
import type { ReconciliationLine, ReconciliationReport } from '../../../services/reconciliation.api';
import { importRunViewFixture } from '../../../state/import-run.testing';
import { IMPORTS_ROUTES } from '../../../imports.routes';
import { importReviewProviders } from '../review/review.testing';
import { ReconciliationTotalModalComponent } from './reconciliation-total-modal.component';

const RUN = `${environment.apiUrl}/store/imports/imp_test_1`;
const BASE = `${RUN}/reconciliation`;
const PAGE = '/admin/settings/imports/imp_test_1/reconciliation';

const line = (key: string, over: Partial<ReconciliationLine> = {}): ReconciliationLine => ({
  key,
  label: key,
  money: true,
  origin: '100',
  origin_text: '$100',
  origin_from: 'file_total',
  vendix: '100',
  vendix_text: '$100',
  difference: '0',
  difference_text: '$0',
  status: 'match',
  status_text: 'Cuadra',
  headline: null,
  reasons: [],
  missing_rows: 0,
  notes: [],
  ...over,
});
/** The portfolio of the acceptance: $12.400.000 in the file, $12.350.000 loaded. */
const receivables = (over: Partial<ReconciliationLine> = {}): ReconciliationLine =>
  line('receivables', {
    label: 'Por cobrar',
    origin: '12400000',
    origin_text: '$12.400.000',
    vendix: '12350000',
    vendix_text: '$12.350.000',
    difference: '-50000',
    difference_text: '−$50.000',
    status: 'review',
    status_text: 'Revisar',
    headline: 'Falta 1 factura de $50.000: no trae cliente',
    reasons: [{ outcome: 'error', code: 'party_required', rows: 1, amount_text: '$50.000', text: 'No trae cliente.' }],
    missing_rows: 1,
    ...over,
  });
const silent = (over: Partial<ReconciliationLine> = {}): ReconciliationLine =>
  line('wallets', {
    label: 'Saldos a favor',
    origin: null,
    origin_text: 'Sin dato',
    origin_from: null,
    vendix: '80000',
    vendix_text: '$80.000',
    difference: null,
    difference_text: null,
    status: 'no_data',
    status_text: 'Sin dato para comparar',
    notes: ['El archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.'],
    ...over,
  });
const report = (over: Partial<ReconciliationReport> = {}): ReconciliationReport => ({
  public_id: 'imp_test_1',
  number: 123,
  can_edit: true,
  status: 'review',
  subtitle: 'Comparé los totales con los de tu sistema anterior.',
  lines: [receivables(), silent()],
  imports: [
    {
      public_id: 'imp_test_1',
      number: 123,
      file_names: ['cartera.xlsx'],
      received: 3,
      outcomes: { created: 2, error: 1 },
      can_fix: true,
      tables: [{ label: 'Cartera por cobrar', file_name: 'cartera.xlsx', locator: 'Hoja 1', received: 3, outcomes: { created: 2, error: 1 } }],
    },
  ],
  consult: [{ import_number: 123, label: 'Cotizaciones', file_name: 'cotizaciones.xlsx', rows: 12, reason: 'Todavía no se carga aquí.' }],
  not_loaded: [],
  notices: [],
  ...over,
});
const missingRow = (over: Record<string, unknown> = {}) => ({
  import_public_id: 'imp_test_1',
  import_number: 123,
  file_name: 'cartera.xlsx',
  locator: 'Hoja 1',
  row_number: 3,
  document: 'FV-3',
  amount_text: '$50.000',
  outcome: 'error',
  reason: 'No trae cliente.',
  ...over,
});

const settle = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Como dueño que cambió de sistema, en Listo → «Comparar con mi sistema
 * anterior», quiero ver mis totales de antes al lado de los de Vendix, para
 * saber qué falta y por qué antes de apagar el otro programa.
 */
describe('Cuadre contra el sistema anterior (u6-13, §18.2, S26b)', () => {
  const scope = IMPORT_ENABLED_SCOPE as { reconciliation: boolean };
  const before = scope.reconciliation;
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];

  beforeEach(async () => {
    scope.reconciliation = true;
    permissions = ['store:imports:use', 'store:imports:archive:read'];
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
  });
  afterEach(() => {
    scope.reconciliation = before;
    http.match((req) => /\/reverts|\/revert/.test(req.url));
    http.verify({ ignoreCancelled: true });
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const text = (node: Element | null | undefined = root()): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const byId = (id: string): HTMLElement | null => root().querySelector(`[data-testid="${id}"]`);
  const row = (key: string): HTMLElement => root().querySelector<HTMLElement>(`[data-line="${key}"][role="row"]`)!;
  const figure = (key: string, id: string): string => text(row(key).querySelector(`[data-figure="${id}"] span:last-child`));
  const button = (name: string, scope: ParentNode = root()): HTMLButtonElement =>
    Array.from(scope.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === name || text(b) === name)!;
  const dialog = (): HTMLElement => root().querySelector<HTMLElement>('[role="dialog"]')!;
  const paint = async (): Promise<void> => {
    await settle();
    harness.detectChanges();
  };
  const open = async (data = report()): Promise<void> => {
    await harness.navigateByUrl(PAGE);
    http.expectOne(RUN).flush({ data: importRunViewFixture({ status: 'completed' }) });
    http.expectOne(BASE).flush({ data });
    await paint();
  };

  it('muestra −$50.000 y la factura que no entró; el que no tiene total no dice que cuadra', async () => {
    await open();
    expect(text(root().querySelector('h1'))).toBe('Revisa las diferencias con tu sistema anterior');
    expect(root().querySelector('app-import-vex img')?.getAttribute('src')).toContain('error.webp');
    expect(['origin', 'vendix', 'difference'].map((id) => figure('receivables', id))).toEqual(['$12.400.000', '$12.350.000', '−$50.000']);
    expect(text(row('receivables'))).toContain('Revisar');
    expect(text(row('receivables').querySelector('[data-testid="headline"]'))).toBe('Falta 1 factura de $50.000: no trae cliente');
    expect(figure('wallets', 'origin')).toBe('Sin dato');
    expect(figure('wallets', 'difference')).toBe('');
    expect(text(row('wallets'))).toContain('Sin dato para comparar');
    expect(text()).not.toContain('Cuadra');

    button('Resolver la que falta').click();
    await paint();
    const request = http.expectOne((req) => req.url === `${BASE}/rows`);
    expect(request.request.params.get('line')).toBe('receivables');
    request.flush({ data: [missingRow()], meta: { total: 1 } });
    await paint();
    const missing = text(dialog().querySelector('[data-testid="missing-row"]'));
    for (const said of ['FV-3', '$50.000', 'No trae cliente.', 'cartera.xlsx', 'fila 3']) expect(missing).toContain(said);
    expect(dialog().querySelector('a')?.getAttribute('href')).toBe('/admin/settings/imports/imp_test_1');
  });

  it('«Corregir» abre la importación con las filas que fallaron; un rechazo dice por qué', async () => {
    await open();
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    button('Resolver la que falta').click();
    await paint();
    http.expectOne((req) => req.url === `${BASE}/rows`).flush({ data: [missingRow()], meta: { total: 1 } });
    await paint();
    button('Corregir en la importación #123', dialog()).click();
    http.expectOne(`${RUN}/retry-errors`).flush({ message: 'Las filas ya se borraron.' }, { status: 409, statusText: 'Conflict' });
    await paint();
    expect(text(dialog().querySelector('[role="alert"]'))).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    button('Corregir en la importación #123', dialog()).click();
    http.expectOne(`${RUN}/retry-errors`).flush({ data: { public_id: 'imp_2', number: 124 } });
    expect(navigate).toHaveBeenCalledWith(['/admin/settings/imports', 'imp_2']);
  });

  it('la persona escribe el total con centavos y el informe cambia; lo que no es una cifra no se envía', async () => {
    await open(report({ lines: [silent()], status: 'no_data' }));
    button('Escribir el total de Saldos a favor').click();
    await paint();
    const modal = harness.fixture.debugElement.query(By.directive(ReconciliationTotalModalComponent)).componentInstance as ReconciliationTotalModalComponent;
    modal.save();
    await paint();
    expect(text(dialog())).toContain('Escribe solo el número');
    modal.write(80000.25);
    modal.save();
    const request = http.expectOne(`${BASE}/source-totals`);
    expect(request.request.method).toBe('PUT');
    expect(request.request.body).toEqual({ line: 'wallets', amount: '80000.25' });
    request.flush({
      data: report({ lines: [silent({ origin: '80000.25', origin_text: '$80.000,25', origin_from: 'person', difference: '-0.25', difference_text: '−$0,25', status: 'review', status_text: 'Revisar', notes: [] })] }),
    });
    await paint();
    expect(dialog()).toBeNull();
    expect(figure('wallets', 'difference')).toBe('−$0,25');
    expect(text(row('wallets'))).toContain('lo escribió quien hizo la importación');
    expect(button('Cambiar el total de Saldos a favor')).toBeTruthy();
  });

  it('las unidades se escriben con los decimales de un peso: 12,375', async () => {
    await open(report({ lines: [silent({ key: 'inventory_units', label: 'Unidades en inventario', money: false })], status: 'no_data' }));
    button('Escribir el total de Unidades en inventario').click();
    await paint();
    const modal = harness.fixture.debugElement.query(By.directive(ReconciliationTotalModalComponent)).componentInstance as ReconciliationTotalModalComponent;
    modal.write('1,1234567');
    modal.save();
    await paint();
    expect(text(dialog())).toContain('máximo 9 cifras enteras y seis decimales');
    modal.write('12,375');
    modal.save();
    const request = http.expectOne(`${BASE}/source-totals`);
    expect(request.request.body).toEqual({ line: 'inventory_units', amount: '12.375' });
    request.flush({ data: report() });
    await paint();
  });

  it('el punto es de los miles, como en el informe: 12.375 son doce mil trescientas setenta y cinco unidades', async () => {
    await open(report({ lines: [silent({ key: 'inventory_units', label: 'Unidades en inventario', money: false, origin: '12.375', origin_text: '12,375', origin_from: 'person' })], status: 'no_data' }));
    for (const [typed, amount] of [['12.375', '12375'], ['1.012.375,5', '1012375.5'], ['12.5', '12.5'], ['0.375', '0.375'], ['12375', '12375']]) {
      button('Cambiar el total de Unidades en inventario').click();
      await paint();
      const modal = harness.fixture.debugElement.query(By.directive(ReconciliationTotalModalComponent)).componentInstance as ReconciliationTotalModalComponent;
      // Lo guardado se muestra con coma: guardar sin tocarlo deja la misma cifra.
      expect(modal.amount()).toBe('12,375');
      modal.write(typed);
      modal.save();
      const request = http.expectOne(`${BASE}/source-totals`);
      expect(request.request.body).withContext(typed).toEqual({ line: 'inventory_units', amount });
      request.flush({ data: report({ lines: [silent({ key: 'inventory_units', label: 'Unidades en inventario', money: false, origin: '12.375', origin_text: '12,375', origin_from: 'person' })] }) });
      await paint();
    }
  });

  it('el total de productos es un número entero, sin signo', async () => {
    await open(report({ lines: [silent({ key: 'products', label: 'Productos', money: false })], status: 'no_data' }));
    button('Escribir el total de Productos').click();
    await paint();
    const modal = harness.fixture.debugElement.query(By.directive(ReconciliationTotalModalComponent)).componentInstance as ReconciliationTotalModalComponent;
    for (const wrong of ['-5', '10,5']) {
      modal.write(wrong);
      modal.save();
      await paint();
      expect(text(dialog())).toContain('número entero mayor o igual a cero');
    }
    modal.write('105');
    modal.save();
    const request = http.expectOne(`${BASE}/source-totals`);
    expect(request.request.body).toEqual({ line: 'products', amount: '105' });
    request.flush({ data: report() });
    await paint();
  });

  it('suma otras importaciones de la misma migración', async () => {
    await open();
    button('Sumar otras importaciones').click();
    await paint();
    http.expectOne(`${BASE}/imports`).flush({
      data: [
        { public_id: 'imp_a', number: 120, file_names: ['clientes.xlsx'], with: [121, 122], date: '28/12/2026', state: 'Todavía no termina.', included: true },
        { public_id: 'imp_b', number: 119, file_names: ['productos.xlsx'], with: [], date: '27/12/2026', state: null, included: false },
      ],
    });
    await paint();
    // A family is one box: its retries come and go with it.
    expect(text(dialog())).toContain('Incluye también #121, #122');
    // One of the report without totals is on the list, marked: saving does not take it out unseen.
    expect(Array.from(dialog().querySelectorAll('[data-testid="import-state"]')).map((node) => text(node))).toEqual(['Todavía no termina.']);
    expect(dialog().querySelector<HTMLInputElement>('[data-import="imp_a"]')!.checked).toBeTrue();
    expect(text(dialog())).not.toContain('100 importaciones más recientes');
    dialog().querySelector<HTMLInputElement>('[data-import="imp_b"]')!.click();
    button('Guardar', dialog()).click();
    const request = http.expectOne(`${BASE}/imports`);
    expect(request.request.body).toEqual({ public_ids: ['imp_a', 'imp_b'] });
    request.flush({ data: report({ notices: ['La importación #120 se deshizo: no cuenta en el informe.'] }) });
    await paint();
    expect(dialog()).toBeNull();
    expect(text(byId('notice'))).toContain('La importación #120 se deshizo');
  });

  it('trae el recuento de cada hoja y el motivo de lo que quedó en consulta', async () => {
    await open();
    expect(text(byId('count'))).toContain('Cartera por cobrar · cartera.xlsx · Hoja 1');
    expect(text(byId('count'))).toContain('3 filas en tu archivo: 2 creados · 1 por corregir');
    for (const said of ['Cotizaciones', '12 filas', 'Todavía no se carga aquí.']) expect(text(byId('consult'))).toContain(said);
  });

  it('descarga el informe en PDF y Excel; si falla, lo dice', async () => {
    const names: string[] = [];
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      if (this.download) names.push(this.download);
    });
    await open();
    for (const [name, format] of [['PDF', 'pdf'], ['Excel', 'xlsx']]) {
      button(`Descargar informe para mi contador: ${name}`).click();
      http.expectOne(`${BASE}/${format}`).flush(new Blob(['x']));
      await paint();
    }
    expect(names).toEqual(['cuadre-importacion-123.pdf', 'cuadre-importacion-123.xlsx']);
    button('Descargar informe para mi contador: PDF').click();
    http.expectOne(`${BASE}/pdf`).flush(new Blob([]), { status: 500, statusText: 'Error' });
    await paint();
    expect(toast.error).toHaveBeenCalledWith('No pudimos descargar el informe; intenta de nuevo');
  });

  it('quien solo consulta no escribe, no agrupa ni corrige, y sin permiso no ve los datos anteriores', async () => {
    permissions = ['store:imports:read'];
    await open(report({ can_edit: false }));
    expect(byId('write-total')).toBeNull();
    expect(byId('group')).toBeNull();
    expect(byId('archive')).toBeNull();
    button('Ver la que falta').click();
    await paint();
    http.expectOne((req) => req.url === `${BASE}/rows`).flush({ data: [missingRow()], meta: { total: 1 } });
    await paint();
    expect(dialog().querySelector('[data-testid="fix"]')).toBeNull();
  });

  it('pasados los siete días no ofrece corregir en la importación y dice cómo hacerlo', async () => {
    const [only] = report().imports;
    await open(report({ imports: [{ ...only, can_fix: false }] }));
    button('Ver la que falta').click();
    await paint();
    http.expectOne((req) => req.url === `${BASE}/rows`).flush({ data: [missingRow()], meta: { total: 1 } });
    await paint();
    expect(dialog().querySelector('[data-testid="fix"]')).toBeNull();
    expect(text(byId('late'))).toContain('Corrígelas en tu archivo, súbelo de nuevo');
  });

  it('no ofrece resolver lo que no se puede corregir, ni dice que el negocio ya está si no cargó nada', async () => {
    const [only] = report().imports;
    await open(
      report({
        status: 'no_data',
        lines: [receivables({ missing_rows: 2, reasons: [{ outcome: 'existing', code: null, rows: 2, amount_text: '$50.000', text: 'Ya existe en la tienda.' }] })],
        imports: [{ ...only, outcomes: { excluded: 2, error: 1 } }],
      }),
    );
    expect(text(byId('solve'))).toBe('Ver lo que falta');
    expect(text(root().querySelector('h1'))).toBe('Compara con tu sistema anterior');
  });

  it('solo muestra «Tu negocio ya está en Vendix» y la mascota celebrando cuando el informe cuadra', async () => {
    await open(report({ status: 'match', lines: [line('products', { label: 'Productos', money: false })] }));
    expect(text(root().querySelector('h1'))).toBe('Tu negocio ya está en Vendix');
    expect(root().querySelector('app-import-vex img')?.getAttribute('src')).toContain('listo.webp');
  });

  it('QUI-1471 · si falta la cartera o los saldos del mismo libro, no dice que el negocio ya está en Vendix ni celebra', async () => {
    const subtitle = 'Comparé los totales. Todavía falta en Vendix, y quedó solo para consultar: Gastos.';
    await open(report({ status: 'match', subtitle, not_loaded: ['Gastos'], lines: [line('products', { label: 'Productos', money: false })] }));
    expect(text(root().querySelector('h1'))).toBe('Lo que cargaste ya está en Vendix');
    expect(text(byId('subtitle'))).toBe(subtitle);
    expect(root().querySelector('app-import-vex img')?.getAttribute('src')).not.toContain('listo.webp');
  });

  it('si no se puede leer lo dice y se intenta de nuevo; apagado, la dirección no existe', async () => {
    await harness.navigateByUrl(PAGE);
    http.expectOne(RUN).flush({ data: importRunViewFixture({ status: 'completed' }) });
    http.expectOne(BASE).flush(null, { status: 500, statusText: 'Error' });
    await paint();
    expect(text()).toContain('No pudimos abrir el informe');
    button('Reintentar').click();
    await paint();
    http.match(RUN).forEach((request) => request.flush({ data: importRunViewFixture({ status: 'completed' }) }));
    http.expectOne(BASE).flush({ data: report() });
    await paint();
    expect(figure('receivables', 'difference')).toBe('−$50.000');

    scope.reconciliation = false;
    await expectAsync(TestBed.inject(Router).navigateByUrl('/admin/settings/imports/otra/reconciliation')).toBeRejected();
  });

  it('usa iconos registrados', async () => {
    await open();
    const names = harness.fixture.debugElement.queryAll(By.css('app-icon')).map((icon) => icon.componentInstance.name());
    expect(names.length).toBeGreaterThan(3);
    for (const name of names) expect(ICON_REGISTRY as Record<string, unknown>).withContext(name).toEqual(jasmine.objectContaining({ [name]: jasmine.anything() }));
  });
});

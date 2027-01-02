import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { environment } from '../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import {
  IMPORT_REVERT_BLOCK_REASONS,
  type ImportRevertPreview,
  type ImportRunView,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVERT_COPY, IMPORT_REVERT_NODE_LABELS, importRevertReasonText, importRevertRecordText } from '../../constants/copy/revert';
import { importReviewProviders, importTableFixture } from '../../pages/run/review/review.testing';
import type { ImportRevertRetry } from '../../services/revert.api';
import { importRunViewFixture } from '../../state/import-run.testing';
import { ImportRevertDialogComponent } from './import-revert-dialog.component';
import { canUndoImport, importRevertDropsIncluded, importRevertSoft } from './import-revert-model';
import { importRevertBlockedFixture, importRevertPreviewFixture, importRevertRecordsFixture } from './import-revert.testing';

const RUN = `${environment.apiUrl}/store/imports/imp_test_1`;

const productsRun = (patch: Partial<ImportRunView> = {}): ImportRunView =>
  importRunViewFixture({
    status: 'completed',
    undo_until: '2099-12-15T20:00:00.000Z',
    tables: [importTableFixture()],
    ...patch,
  });
const mixedRun = (): ImportRunView =>
  productsRun({
    tables: [
      importTableFixture(),
      importTableFixture({ table_id: '11', target: 'customers' }),
      importTableFixture({ table_id: '12', target: 'suppliers' }),
    ],
  });

/**
 * Como dueño de una tienda, quiero ver qué se deshace y qué se queda, con su
 * motivo, antes de aceptar, para no romper lo que ya vendí.
 */
describe('Diálogo Deshacer (u5-06, §9.5 · §14.4)', () => {
  let fixture: ComponentFixture<ImportRevertDialogComponent>;
  let http: HttpTestingController;
  let events: string[];

  beforeEach(() => {
    sessionStorage.clear();
    TestBed.configureTestingModule({
      imports: [ImportRevertDialogComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), ...importReviewProviders()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    fixture.destroy();
    http.verify({ ignoreCancelled: true });
    sessionStorage.clear();
  });

  const open = (run: ImportRunView, retry: ImportRevertRetry | null = null): void => {
    events = [];
    fixture = TestBed.createComponent(ImportRevertDialogComponent);
    fixture.componentRef.setInput('publicId', run.public_id);
    fixture.componentRef.setInput('number', run.number);
    fixture.componentRef.setInput('retry', retry);
    fixture.componentInstance.closed.subscribe(() => events.push('closed'));
    fixture.componentInstance.started.subscribe(({ public_id }) => events.push(`started:${public_id}`));
    fixture.componentInstance.refused.subscribe(() => events.push('refused'));
    fixture.detectChanges();
    http.expectOne(RUN).flush({ data: run });
    fixture.detectChanges();
  };
  /** Answers the preview in flight and says what was asked. */
  const answer = (patch: Partial<ImportRevertPreview> = {}): unknown => {
    const request = http.expectOne((req) => req.url === `${RUN}/revert/preview`);
    request.flush({ data: importRevertPreviewFixture(patch) });
    fixture.detectChanges();
    return request.request.body;
  };
  const el = (): HTMLElement => fixture.nativeElement;
  const clean = (node: Element | null | undefined): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const part = (id: string): string => clean(el().querySelector(`[data-testid="${id}"]`));
  const press = (id: string): void => {
    el().querySelector<HTMLButtonElement>(`[data-testid="${id}"] button`)!.click();
    fixture.detectChanges();
  };
  const confirmButton = (): HTMLButtonElement => el().querySelector('[data-testid="confirm"] button')!;
  const box = (key: string): HTMLInputElement => el().querySelector(`[data-module="${key}"] input`)!;
  const module = (key: string): string => clean(el().querySelector(`[data-module="${key}"]`));

  it('398 registros con 14 ya vendidos: antes de aceptar dice 384 y cuáles 14, con su motivo', () => {
    open(productsRun());
    expect(part('loading')).toContain('Calculando');
    expect(confirmButton().disabled).toBeTrue();
    expect(answer({ to_revert: 384, blocked: importRevertBlockedFixture(14), blocked_total: 14 })).toEqual({ scope: 'all' });

    expect(clean(el())).toContain('Deshacer la importación #123');
    expect(clean(el())).toContain('Disponible hasta el 15 dic. 2099');
    expect(part('to-revert')).toBe('Se desharán 384 registros');
    expect(part('blocked')).toContain('14 no se pueden deshacer');
    press('blocked-toggle');
    const lines = Array.from(el().querySelectorAll('[data-testid="blocked"] li')).map(clean);
    expect(lines.length).toBe(14);
    expect(lines[0]).toBe('productos_siigo.xlsx · Hoja1, fila 2 · Camisa 1 · Ya se usa en otros registros');
    expect(clean(confirmButton())).toBe('Deshacer 384 registros');

    confirmButton().click();
    const start = http.expectOne(`${RUN}/revert`);
    expect(start.request.body).toEqual({ scope: 'all' });
    start.flush({ data: { public_id: 'rev-1', run_public_id: 'imp_test_1' } });
    expect(events).toEqual(['started:rev-1']);
  });

  it('productos con cantidad: 384 y 14, no el doble; el inventario va con su producto y las categorías, aparte', () => {
    open(productsRun({ stock_entry: { applies: false } as ImportRunView['stock_entry'] }));
    const preview = {
      // The engine works by item: product and stock are two, and so is each category.
      to_revert: 771,
      blocked: importRevertBlockedFixture(29),
      blocked_total: 29,
      nodes: ['categories', 'products', 'inventory_adjustments'],
      records: [
        importRevertRecordsFixture('products', { reverted: 384, blocked: 14, with_stock: 384 }),
        importRevertRecordsFixture('categories', { reverted: 3, blocked: 1 }),
      ],
      blocked_records: importRevertBlockedFixture(15),
    } satisfies Partial<ImportRevertPreview>;
    answer(preview);
    expect(part('to-revert')).toBe('Se desharán 384 productos y su inventario');
    expect(part('to-revert-extra')).toBe('También lo que se creó con la carga: 3 categorías');
    expect(part('blocked')).toContain('14 productos no se pueden deshacer');
    expect(part('blocked-extra')).toBe('También se queda lo que usan: 1 categoría');
    expect(clean(confirmButton())).toBe('Deshacer 384 productos');
    press('blocked-toggle');
    expect(el().querySelectorAll('[data-testid="blocked"] li').length).toBe(15);
    expect(clean(el())).not.toMatch(/768|771|28 |29 /);
    // The import made no brand, so the box does not name them.
    expect(module('products:lookups')).toBe('Categorías · 4');

    // Without the categories, the box of the products says how many there are.
    box('products:lookups').click();
    fixture.detectChanges();
    answer(preview);
    expect(module('products')).toBe('Productos · 398');
    expect(module('inventory_adjustments')).toBe('Inventario cargado · Se incluye con Productos');
  });

  it('varios módulos: cada uno con su nombre; sin categorías creadas, no hay casilla para ellas', () => {
    open(mixedRun());
    answer({
      to_revert: 780,
      nodes: ['products', 'inventory_adjustments', 'customers', 'suppliers'],
      records: [
        importRevertRecordsFixture('suppliers', { reverted: 1 }),
        importRevertRecordsFixture('customers', { reverted: 12, gone: 2 }),
        importRevertRecordsFixture('products', { reverted: 384, with_stock: 380 }),
      ],
    });
    expect(part('to-revert')).toBe('Se desharán 1 proveedor, 12 clientes y 384 productos con su inventario');
    expect(clean(confirmButton())).toBe('Deshacer 397 registros');
    expect(part('stays')).toBe('2 ya no existen o ya se deshicieron');
    expect(box('products:lookups')).toBeNull();
    expect(box('products').disabled).toBeFalse();
  });

  it('un módulo ya deshecho no vuelve a salir en «lo que queda»', () => {
    open(mixedRun());
    answer({ to_revert: 9, nodes: ['suppliers'], records: [importRevertRecordsFixture('suppliers', { reverted: 9 })] });
    expect(el().querySelector('fieldset')).toBeNull();
    expect(part('to-revert')).toBe('Se desharán 9 proveedores');
    confirmButton().click();
    const start = http.expectOne(`${RUN}/revert`);
    expect(start.request.body).toEqual({ scope: 'all' });
    start.flush({ data: { public_id: 'rev-1', run_public_id: 'imp_test_1' } });
  });

  it('un producto que espera la aprobación de su inventario no cuenta como bloqueado; aprobado y en turno, no se vuelve a pedir', () => {
    open(productsRun());
    const waiting = {
      to_revert: 2,
      blocked: importRevertBlockedFixture(2, 'approval_required'),
      blocked_total: 2,
      records: [importRevertRecordsFixture('products', { reverted: 1, approval: 1, with_stock: 1 })],
      blocked_records: [],
    };
    answer({ ...waiting, approval: { required: 1, requested: 0, approved: 0, rejected: 0, pending: 0, unrequested: 1 } });
    expect(part('to-revert')).toBe('Se deshará 1 producto y su inventario');
    expect(part('blocked')).toBe('');
    expect(part('approval-holds')).toBe('Mientras tanto se queda 1 producto');
    press('approval-request');
    http.expectOne(`${RUN}/revert/approval`).flush({ data: {} });
    fixture.detectChanges();
    // Approved, but behind another one of the same product: `required` still has it.
    answer({ ...waiting, approval: { required: 2, requested: 2, approved: 1, rejected: 0, pending: 1, unrequested: 0 } });
    expect(part('approval-request')).toBe('');
  });

  it('134 bloqueados: 20 a la vista y todos en «Descargar bloqueados»', async () => {
    open(productsRun());
    answer({ to_revert: 1, blocked: importRevertBlockedFixture(100), blocked_total: 134 });
    expect(part('to-revert')).toBe('Se deshará 1 registro');
    press('blocked-toggle');
    const count = (): number => el().querySelectorAll('[data-testid="blocked"] li').length;
    expect(count()).toBe(21);
    expect(part('blocked-rest')).toBe('Ver los 134 en un archivo:');
    expect(part('blocked-download')).toBe('Descargar bloqueados');

    const saved: string[] = [];
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    press('blocked-download');
    const request = http.expectOne(`${RUN}/revert/blocked`);
    // The same selection of the preview.
    expect([request.request.body, request.request.responseType]).toEqual([{ scope: 'all' }, 'blob']);
    request.flush(new Blob(['x']));
    fixture.detectChanges();
    expect(saved).toEqual(['importacion-123-bloqueados.xlsx']);

    press('blocked-download');
    http.expectOne(`${RUN}/revert/blocked`).flush(
      new Blob([JSON.stringify({ message: 'No tienes permiso para deshacer Productos.' })], { type: 'application/json' }),
      { status: 403, statusText: 'Forbidden' },
    );
    // The refusal is read from the Blob: wait for it, not a fixed time (a busy CI takes longer).
    const alert = (): Element | null => el().querySelector('app-import-revert-download [role="alert"]');
    for (let i = 0; i < 100 && !alert(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      fixture.detectChanges();
    }
    expect(clean(alert())).toBe('No tienes permiso para deshacer Productos.');
  });

  it('sin permiso para el archivo, los bloqueados que mandó el servidor se pueden ver todos aquí', () => {
    open(productsRun({ stock_entry: { applies: false } as ImportRunView['stock_entry'] }));
    const held: Partial<ImportRevertPreview> = {
      blocked: importRevertBlockedFixture(100),
      blocked_total: 134,
      missing_permissions: [{ target: 'inventory_adjustments' }],
    };
    answer(held);
    answer(held);
    press('blocked-toggle');
    expect(part('blocked-more')).toBe('Ver 80 más');
    press('blocked-more');
    expect(el().querySelectorAll('[data-testid="blocked"] li').length).toBe(101);
    expect(part('blocked-rest')).toBe('y 34 más');
  });

  it('una aprobación rechazada dice quién y por qué, y no se cuenta como en espera; un bloqueado dice su texto', () => {
    open(productsRun());
    answer({
      to_revert: 5,
      records: [importRevertRecordsFixture('inventory_adjustments', { reverted: 5, blocked: 3, approval: 1 })],
      blocked_records: [
        { ...importRevertBlockedFixture(1, 'approval_required')[0], label: 'Camiseta · XL', message: 'Rechazada por Marta Ruiz: El conteo ya se cerró' },
      ],
      approval: {
        required: 4,
        requested: 4,
        approved: 0,
        rejected: 3,
        pending: 1,
        unrequested: 0,
        rejections: [
          { by: 'Marta Ruiz', reason: 'El conteo ya se cerró', count: 1 },
          { by: null, reason: null, count: 2 },
        ],
      },
    });
    const rejected = Array.from(el().querySelectorAll('[data-testid="approval-rejected"]')).map(clean);
    expect(rejected).toEqual(['Rechazada por Marta Ruiz: El conteo ya se cerró', '2 aprobaciones rechazadas']);
    expect(part('approval')).toContain('1 ajuste necesita aprobación');
    expect(part('blocked')).toContain('3 ajustes de inventario no se pueden deshacer');
    press('blocked-toggle');
    expect(clean(el().querySelector('[data-testid="blocked"] li'))).toBe(
      'productos_siigo.xlsx · Hoja1, fila 2 · Camiseta · XL · Rechazada por Marta Ruiz: El conteo ya se cerró',
    );
  });

  it('rechazada a otra persona: se dice quién y por qué, y quien mira todavía puede solicitar la suya', () => {
    open(productsRun());
    answer({
      to_revert: 5,
      records: [importRevertRecordsFixture('inventory_adjustments', { reverted: 5, blocked: 1 })],
      approval: {
        required: 1, requested: 0, approved: 0, rejected: 0, pending: 0, unrequested: 1,
        rejections: [{ by: 'Marta Ruiz', reason: 'El conteo ya se cerró', count: 1 }],
      },
    });
    expect(part('approval')).toContain('Rechazada por Marta Ruiz: El conteo ya se cerró');
    expect(part('approval')).not.toContain('necesita aprobación');
    expect(el().querySelector('[data-testid="approval-request"]')).not.toBeNull();
  });

  it('por módulo: quitar uno vuelve a calcular; lo que depende de otro va marcado y fijo, con su motivo', () => {
    open(mixedRun());
    answer();
    expect(box('products').checked && box('products').disabled).toBeTrue();
    expect(module('products')).toContain('Se incluye con Categorías y marcas');
    expect(box('customers').checked && !box('customers').disabled).toBeTrue();

    box('customers').click();
    fixture.detectChanges();
    expect(confirmButton().disabled).toBeTrue();
    expect(answer({ to_revert: 300 })).toEqual({
      scope: 'modules',
      modules: jasmine.arrayWithExactContents(['suppliers', 'categories', 'brands', 'products']),
    });
    expect(box('customers').checked).toBeFalse();

    // Without its categories, products can be left out too.
    box('products:lookups').click();
    fixture.detectChanges();
    answer({ to_revert: 290 });
    expect(box('products').disabled).toBeFalse();
    box('products').click();
    fixture.detectChanges();
    expect(answer({ to_revert: 9 })).toEqual({ scope: 'modules', modules: ['suppliers'] });

    // Only categories: the server says how many products fall with them.
    box('products:lookups').click();
    fixture.detectChanges();
    answer({ to_revert: 140, dragged: [{ target: 'products', count: 120 }] });
    expect(box('products').checked && box('products').disabled).toBeTrue();
    expect(module('products')).toContain('120 registros se incluyen con Categorías y marcas');
  });

  it('sin nada marcado no pregunta al servidor ni deja deshacer', () => {
    open(mixedRun());
    answer();
    for (const key of ['customers', 'suppliers', 'products:lookups', 'products']) {
      box(key).click();
      fixture.detectChanges();
    }
    expect(part('none')).toBe('Elige al menos un módulo');
    // The button takes the person to what is missing (§14.1 P1); it undoes nothing.
    expect(confirmButton().disabled).toBeFalse();
    confirmButton().click();
    expect(document.activeElement).toBe(box('suppliers'));
    http.expectNone(`${RUN}/revert`);
    http.match(() => true);
  });

  it('un módulo sin permiso queda bloqueado con su motivo y el resto se puede deshacer', () => {
    open(mixedRun());
    answer({ missing_permissions: [{ target: 'customers' }] });
    expect(answer({ to_revert: 380 })).toEqual(jasmine.objectContaining({ scope: 'modules' }));
    expect(box('customers').checked).toBeFalse();
    expect(box('customers').disabled).toBeTrue();
    expect(module('customers')).toContain('Necesitas permiso para deshacer Clientes');
    expect(confirmButton().disabled).toBeFalse();
  });

  it('si lo elegido arrastra un módulo sin permiso, no se puede confirmar', () => {
    open(productsRun({ stock_entry: { applies: false } as ImportRunView['stock_entry'] }));
    answer({ missing_permissions: [{ target: 'inventory_adjustments' }] });
    answer({ missing_permissions: [{ target: 'inventory_adjustments' }], dragged: [{ target: 'inventory_adjustments', count: 40 }], blocked: importRevertBlockedFixture(2), blocked_total: 2 });
    expect(part('missing-permission')).toContain('Inventario cargado');
    // The server would refuse the file too.
    expect(part('blocked')).toContain('2');
    expect(fixture.nativeElement.querySelector('[data-testid="blocked-download"]')).toBeNull();
    confirmButton().click();
    http.expectNone(`${RUN}/revert`);
    expect(document.activeElement).toBe(el().querySelector('[data-testid="missing-permission"]'));
  });

  it('sin permiso de ningún módulo lo dice y no deja deshacer', () => {
    open(productsRun());
    answer({ missing_permissions: [{ target: 'products' }] });
    expect(part('none')).toContain('Necesitas permiso para deshacer');
    expect(confirmButton().disabled).toBeTrue();
  });

  it('ajustes que necesitan aprobación: aparte, se solicita y dice cómo va; el resto no espera', () => {
    const waiting = { to_revert: 384, blocked: importRevertBlockedFixture(14, 'approval_required'), blocked_total: 14 };
    open(productsRun());
    answer({
      ...waiting,
      approval: { required: 14, requested: 0, approved: 0, rejected: 0, pending: 0 },
      notices: ['La aprobación vale para quien la solicita'],
    });
    expect(part('approval')).toContain('14 ajustes necesitan aprobación para deshacerse');
    expect(part('blocked')).toBe('');
    expect(part('notice')).toBe('La aprobación vale para quien la solicita');
    expect(clean(confirmButton())).toBe('Deshacer 384 registros');

    press('approval-request');
    const request = http.expectOne(`${RUN}/revert/approval`);
    expect(request.request.body).toEqual({ scope: 'all' });
    request.flush({ data: {} });
    fixture.detectChanges();
    answer({ ...waiting, approval: { required: 11, requested: 14, approved: 3, rejected: 1, pending: 10 } });
    expect(part('approval')).toContain('Esperando aprobación · 3 de 14');
    expect(part('approval')).toContain('1 aprobación rechazada');
    expect(part('approval-request')).toBe('');
  });

  it('«Reintentar los bloqueados» pide solo esos y no ofrece módulos', () => {
    open(mixedRun(), 'blocked');
    expect(answer({ to_revert: 3 })).toEqual({ scope: 'all', retry: 'blocked' });
    expect(el().querySelector('fieldset')).toBeNull();
    confirmButton().click();
    const start = http.expectOne(`${RUN}/revert`);
    expect(start.request.body).toEqual({ scope: 'all', retry: 'blocked' });
    start.flush({ data: { public_id: 'rev-2', run_public_id: 'imp_test_1' } });
  });

  it('plazo vencido mientras miraba: dice el motivo del servidor y avisa a la pantalla', () => {
    open(productsRun());
    answer();
    confirmButton().click();
    http.expectOne(`${RUN}/revert`).flush(
      { error_code: 'IMPORT_UNDO_WINDOW_CLOSED', message: 'El plazo para deshacer esta importación ya terminó.' },
      { status: 409, statusText: 'Conflict' },
    );
    fixture.detectChanges();
    expect(clean(el().querySelector('[role="alert"]'))).toContain('El plazo para deshacer esta importación ya terminó.');
    expect(events).toEqual(['refused']);
  });

  it('si la vista previa falla, no deja deshacer y se puede reintentar', () => {
    open(productsRun());
    http.expectOne(`${RUN}/revert/preview`).flush({}, { status: 500, statusText: 'Error' });
    fixture.detectChanges();
    expect(part('load-error')).toContain('No pudimos calcular');
    confirmButton().click();
    http.expectNone(`${RUN}/revert`);
    expect(document.activeElement).toBe(el().querySelector('[data-testid="load-error"] button'));
    el().querySelector<HTMLButtonElement>('[data-testid="load-error"] button')!.click();
    fixture.detectChanges();
    answer({ to_revert: 2 });
    expect(confirmButton().disabled).toBeFalse();
  });

  it('dice lo que se queda por otras razones y no ofrece deshacer 0', () => {
    open(productsRun());
    answer({ to_revert: 0, already_reverted: 2, unavailable: 3, unavailable_by_module: [{ target: 'rooms', count: 3 }], unrecognised: 1 });
    expect(part('to-revert')).toBe('No hay nada que deshacer en esta selección');
    const stays = Array.from(el().querySelectorAll('[data-testid="stays"]')).map(clean).join(' | ');
    expect(stays).toContain('2 ya no existen');
    expect(stays).toContain('Habitaciones: 3 registros');
    expect(stays).toContain('1 fila queda para revisar a mano');
    expect(confirmButton().disabled).toBeTrue();
  });

  describe('contabilidad (u5-06, D17)', () => {
    /** The balance, and the stock and receivables it already included, loaded without entry. */
    const booksRun = (): ImportRunView =>
      productsRun({
        tables: [
          importTableFixture({ target: 'opening_balances' }),
          importTableFixture({ table_id: '11', target: 'inventory_adjustments' }),
          importTableFixture({ table_id: '12', target: 'receivables_opening' }),
        ],
      });
    const soft = (): HTMLInputElement | null => el().querySelector('[data-testid="soft"] input');
    const pick = (...keys: string[]): void => {
      for (const key of keys) box(key).click();
      fixture.detectChanges();
    };
    // As the server sends them: the text of the box also goes in `notices`, whatever it says.
    const OPENING_TEXT = 'Aviso del servidor sobre el balance';
    const INVERSE_TEXT = 'El balance seguirá mostrando este inventario por $120.000.000 aunque lo deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.';
    const STOCK_AND_PORTFOLIO: Partial<ImportRevertPreview> = {
      soft_dependencies: [
        { target: 'inventory_adjustments', count: 412, direction: 'opening_only', notice: OPENING_TEXT },
        { target: 'receivables_opening', count: 38, direction: 'opening_only', notice: OPENING_TEXT },
      ],
      notices: [
        OPENING_TEXT,
        'Esta reversión afecta la contabilidad de 2 tiendas.',
      ],
    };

    it('todo marcado no avisa nada', () => {
      open(booksRun());
      answer({ to_revert: 451 });
      expect(part('soft')).toBe('');
    });

    it('solo Saldos iniciales: avisa y ofrece «Deshacer también» sin marcar; no bloquea, y marcarla lo suma', () => {
      open(booksRun());
      answer({ to_revert: 451 });
      pick('inventory_adjustments', 'receivables_opening');
      expect(answer({ to_revert: 1, ...STOCK_AND_PORTFOLIO })).toEqual({ scope: 'modules', modules: ['opening_balances'] });
      expect(part('soft')).toContain(
        'El stock y la cartera de esta importación se cargaron sin asiento porque tu balance ya los incluía: si deshaces solo los saldos iniciales, quedarán sin su contrapartida contable',
      );
      expect(part('soft')).toContain('Deshacer también Stock inicial (412) y Cartera (38)');
      expect(soft()!.checked).toBeFalse();
      expect(confirmButton().disabled).toBeFalse();
      // The same warning is not said twice; the rest of the server is.
      expect(Array.from(el().querySelectorAll('[data-testid="notice"]')).map(clean)).toEqual([
        'Esta reversión afecta la contabilidad de 2 tiendas.',
      ]);

      const input = soft()!;
      input.focus();
      input.click();
      fixture.detectChanges();
      // Reading again does not take the box away from who is on it.
      expect(document.activeElement).toBe(input);
      expect(answer({ to_revert: 451, ...STOCK_AND_PORTFOLIO })).toEqual({
        scope: 'modules',
        modules: ['opening_balances'],
        include_soft: true,
      });
      expect(document.activeElement).toBe(soft()!);
      expect(soft()!.checked).toBeTrue();
      expect(part('soft')).not.toContain('contrapartida');
      expect(module('inventory_adjustments')).toContain('Se incluye con Saldos iniciales');
      expect(box('inventory_adjustments').checked && box('inventory_adjustments').disabled).toBeTrue();

      confirmButton().click();
      const start = http.expectOne(`${RUN}/revert`);
      expect(start.request.body).toEqual({ scope: 'modules', modules: ['opening_balances'], include_soft: true });
      start.flush({ data: { public_id: 'rev-1', run_public_id: 'imp_test_1' } });
    });

    it('con «Deshacer también» marcada por la cartera, quitar Stock no lo vuelve a sumar (u5-42)', () => {
      const PORTFOLIO: Partial<ImportRevertPreview> = {
        soft_dependencies: [{ target: 'receivables_opening', count: 38, direction: 'opening_only', notice: OPENING_TEXT }],
        notices: [OPENING_TEXT],
      };
      open(booksRun());
      answer({ to_revert: 451 });
      pick('receivables_opening');
      answer({ to_revert: 413, ...PORTFOLIO });
      expect(el().querySelector('[data-testid="soft"] app-icon')).not.toBeNull();
      soft()!.click();
      fixture.detectChanges();
      expect(answer({ to_revert: 451, ...PORTFOLIO })).toEqual({
        scope: 'modules',
        modules: jasmine.arrayWithExactContents(['opening_balances', 'inventory_adjustments']),
        include_soft: true,
      });
      // Accepted: nothing is left to warn about.
      expect(el().querySelector('[data-testid="soft"] app-icon')).toBeNull();

      pick('inventory_adjustments');
      expect(answer({ to_revert: 1, ...STOCK_AND_PORTFOLIO })).toEqual({ scope: 'modules', modules: ['opening_balances'] });
      expect(soft()!.checked).toBeFalse();
      expect(box('inventory_adjustments').checked || box('inventory_adjustments').disabled).toBeFalse();

      confirmButton().click();
      const start = http.expectOne(`${RUN}/revert`);
      expect(start.request.body).toEqual({ scope: 'modules', modules: ['opening_balances'] });
      start.flush({ data: { public_id: 'rev-1', run_public_id: 'imp_test_1' } });
    });

    it('existencias de la organización junto con cartera: el aviso nombra las dos (u5-25)', () => {
      open(booksRun());
      answer({ to_revert: 451 });
      pick('opening_balances');
      answer({
        to_revert: 450,
        nodes: ['org_inventory_adjustments', 'receivables_opening'],
        soft_dependencies: [
          { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['org_inventory_adjustments', 'receivables_opening'], notice: INVERSE_TEXT },
        ],
        notices: [INVERSE_TEXT],
      });
      expect(part('soft')).toContain('Tus saldos iniciales incluyen este inventario y esta cartera');
    });

    it('solo Stock inicial: aviso inverso y «Deshacer también Saldos iniciales» sin marcar, que se marca y se quita ahí mismo', () => {
      const inverse: Partial<ImportRevertPreview> = {
        to_revert: 412,
        nodes: ['inventory_adjustments'],
        soft_dependencies: [
          { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['inventory_adjustments'], notice: INVERSE_TEXT },
        ],
        notices: [INVERSE_TEXT],
      };
      open(booksRun());
      answer({ to_revert: 451 });
      pick('opening_balances', 'receivables_opening');
      expect(answer(inverse)).toEqual({ scope: 'modules', modules: ['inventory_adjustments'] });
      expect(part('soft')).toContain('Tus saldos iniciales incluyen este inventario: si lo deshaces solo, la contabilidad seguirá mostrándolo');
      expect(part('soft')).toContain('Deshacer también Saldos iniciales (1 asiento)');
      expect(part('notice')).toBe('');
      expect(soft()!.checked).toBeFalse();
      expect(confirmButton().disabled).toBeFalse();

      const input = soft()!;
      input.focus();
      input.click();
      fixture.detectChanges();
      expect(answer({ to_revert: 413, nodes: ['opening_balances', 'inventory_adjustments'] })).toEqual({
        scope: 'modules',
        modules: jasmine.arrayWithExactContents(['inventory_adjustments', 'opening_balances']),
      });
      expect(document.activeElement).toBe(input);
      expect(input.checked && box('opening_balances').checked).toBeTrue();
      expect(part('soft')).toBe('Deshacer también Saldos iniciales (1 asiento)');

      input.click();
      fixture.detectChanges();
      expect(document.activeElement).toBe(input);
      expect(answer(inverse)).toEqual({ scope: 'modules', modules: ['inventory_adjustments'] });
      expect(input.checked || box('opening_balances').checked).toBeFalse();
    });

    it('quitar Saldos iniciales desde su aviso también olvida «Deshacer también Cartera» (u5-42)', () => {
      const check = (direction: string): HTMLInputElement => el().querySelector(`[data-soft="${direction}"] input`)!;
      const click = (direction: string): void => {
        check(direction).click();
        fixture.detectChanges();
      };
      const stockOnly: Partial<ImportRevertPreview> = {
        to_revert: 412,
        nodes: ['inventory_adjustments'],
        soft_dependencies: [
          { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['inventory_adjustments'], notice: INVERSE_TEXT },
        ],
      };
      const withBalance: Partial<ImportRevertPreview> = {
        to_revert: 413,
        nodes: ['opening_balances', 'inventory_adjustments'],
        soft_dependencies: [{ target: 'receivables_opening', count: 38, direction: 'opening_only', notice: OPENING_TEXT }],
      };
      const both = {
        scope: 'modules',
        modules: jasmine.arrayWithExactContents(['inventory_adjustments', 'opening_balances']),
      };
      open(booksRun());
      answer({ to_revert: 451 });
      pick('opening_balances', 'receivables_opening');
      answer(stockOnly);
      click('subledger_only');
      expect(answer(withBalance)).toEqual(both);
      click('opening_only');
      expect(answer(withBalance)).toEqual({ ...both, include_soft: true });

      click('subledger_only');
      expect(answer(stockOnly)).toEqual({ scope: 'modules', modules: ['inventory_adjustments'] });
      click('subledger_only');
      expect(answer(withBalance)).toEqual(both);
      expect(check('opening_only').checked).toBeFalse();
      expect(box('receivables_opening').checked).toBeFalse();
    });

    it('solo Cartera: el aviso inverso habla de la cartera', () => {
      open(booksRun());
      answer({ to_revert: 451 });
      pick('opening_balances', 'inventory_adjustments');
      answer({
        to_revert: 38,
        nodes: ['receivables_opening'],
        soft_dependencies: [{ target: 'opening_balances', count: 1, direction: 'subledger_only' }],
      });
      expect(part('soft')).toContain('incluyen esta cartera: si la deshaces sola, la contabilidad seguirá mostrándola');
    });

    it('sin permiso para deshacer Saldos iniciales, la casilla del aviso va deshabilitada con su motivo', () => {
      open(booksRun());
      answer({ missing_permissions: [{ target: 'opening_balances' }] });
      answer({
        to_revert: 450,
        nodes: ['inventory_adjustments', 'receivables_opening'],
        soft_dependencies: [{ target: 'opening_balances', count: 1, direction: 'subledger_only' }],
      });
      expect(soft()!.disabled).toBeTrue();
      expect(part('soft')).toContain('Necesitas permiso para deshacer Saldos iniciales');
      expect(part('soft')).toContain('este inventario y esta cartera');
      expect(confirmButton().disabled).toBeFalse();
    });

    it('al reintentar los bloqueados no hay módulos que marcar: avisa del balance sin casilla, con el valor y la salida', () => {
      open(booksRun(), 'blocked');
      answer({
        to_revert: 3,
        nodes: ['inventory_adjustments'],
        soft_dependencies: [
          { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['inventory_adjustments'], notice: INVERSE_TEXT },
        ],
        notices: [INVERSE_TEXT],
      });
      expect(part('soft')).toBe(INVERSE_TEXT);
      expect(part('notice')).toBe('');
      expect(soft()).toBeNull();
      expect(confirmButton().disabled).toBeFalse();
    });

    it('al reintentar, si «Deshacer también» trae un módulo sin permiso, se puede desmarcar y seguir', () => {
      open(booksRun(), 'blocked');
      answer({ to_revert: 1, ...STOCK_AND_PORTFOLIO });
      soft()!.click();
      fixture.detectChanges();
      expect(answer({ to_revert: 451, ...STOCK_AND_PORTFOLIO, missing_permissions: [{ target: 'receivables_opening' }] })).toEqual({
        scope: 'all',
        retry: 'blocked',
        include_soft: true,
      });
      expect(part('soft')).toContain('Necesitas permiso para deshacer');
      expect(soft()!.checked && !soft()!.disabled).toBeTrue();
      soft()!.click();
      fixture.detectChanges();
      expect(answer({ to_revert: 1, ...STOCK_AND_PORTFOLIO })).toEqual({ scope: 'all', retry: 'blocked' });
      expect(soft()!.disabled && !soft()!.checked).toBeTrue();
      expect(confirmButton().disabled).toBeFalse();
    });

    it('si solo la cartera iba en el balance, el aviso no nombra el inventario que también se deshace', () => {
      open(booksRun());
      answer({ to_revert: 451 });
      pick('opening_balances');
      answer({
        to_revert: 450,
        nodes: ['inventory_adjustments', 'receivables_opening'],
        soft_dependencies: [{ target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['receivables_opening'] }],
      });
      expect(part('soft')).toContain('incluyen esta cartera');
      expect(part('soft')).not.toContain('inventario');
    });

    it('lo que suma «Deshacer también» dice que va con Saldos iniciales, no que usa las cuentas', () => {
      open(
        productsRun({
          tables: ['chart_of_accounts', 'opening_balances', 'receivables_opening'].map((target, index) =>
            importTableFixture({ table_id: `${index + 1}`, target: target as 'chart_of_accounts' }),
          ),
        }),
      );
      answer({ to_revert: 51 });
      const soft_dependencies: ImportRevertPreview['soft_dependencies'] = [
        { target: 'receivables_opening', count: 38, direction: 'opening_only' },
      ];
      pick('chart_of_accounts');
      answer({ to_revert: 39 });
      pick('receivables_opening');
      answer({ to_revert: 1, soft_dependencies });
      soft()!.click();
      fixture.detectChanges();
      answer({ to_revert: 39, dragged: [{ target: 'receivables_opening', count: 38 }], soft_dependencies });
      // With the accounts back, the portfolio still goes only because of that box.
      pick('chart_of_accounts');
      expect(answer({ to_revert: 51, dragged: [{ target: 'receivables_opening', count: 38 }], soft_dependencies })).toEqual({
        scope: 'modules',
        modules: ['chart_of_accounts', 'opening_balances'],
        include_soft: true,
      });
      expect(module('receivables_opening')).toContain('Se incluye con Saldos iniciales');
      expect(module('opening_balances')).toMatch(/se incluye porque usa esas cuentas/i);
    });

    it('Plan de cuentas arrastra Saldos iniciales con su motivo, y dice qué asiento se reversa', () => {
      open(
        productsRun({
          tables: [
            importTableFixture({ target: 'chart_of_accounts' }),
            importTableFixture({ table_id: '11', target: 'opening_balances' }),
          ],
        }),
      );
      answer({
        to_revert: 13,
        nodes: ['chart_of_accounts', 'opening_balances'],
        records: [
          importRevertRecordsFixture('chart_of_accounts', { reverted: 12 }),
          importRevertRecordsFixture('opening_balances', { reverted: 1 }),
        ],
        entries: { total: 1, first: [{ id: 7, number: 'AE-2026-000451' }], same_date: true },
      });
      expect(module('chart_of_accounts')).toBe('Plan de cuentas · 12');
      expect(module('opening_balances')).toBe('Saldos iniciales · 1 asiento · se incluye porque usa esas cuentas');
      expect(box('opening_balances').checked && box('opening_balances').disabled).toBeTrue();
      expect(part('to-revert')).toBe('Se desharán 12 cuentas y 1 asiento de saldos iniciales');
      expect(part('reversal')).toBe('Se creará la reversión de AE-2026-000451 con la misma fecha');
    });

    it('el saldo que ya está en una declaración retiene sus cuentas, y lo dice', () => {
      open(productsRun({ tables: [importTableFixture({ target: 'chart_of_accounts' })] }));
      answer({
        to_revert: 2,
        records: [
          importRevertRecordsFixture('chart_of_accounts', { reverted: 2, blocked: 10 }),
          importRevertRecordsFixture('opening_balances', { blocked: 1 }),
        ],
        blocked_records: [...importRevertBlockedFixture(1, 'declaration_presented'), ...importRevertBlockedFixture(10)],
      });
      expect(part('accounts-held')).toBe('Las cuentas no se pueden desactivar: el saldo inicial ya está en una declaración');
    });

    it('varios asientos, y alguno de un mes cerrado: cuántos más hay y qué fecha llevan', () => {
      const first = [{ id: 7, number: 'AE-1' }, { id: 8, number: 'AE-2' }];
      expect(IMPORT_REVERT_COPY.reversal({ total: 2, first, same_date: true })).toBe(
        'Se creará la reversión de AE-1 y AE-2 con sus mismas fechas',
      );
      expect(IMPORT_REVERT_COPY.reversal({ total: 42, first, same_date: false })).toBe(
        'Se creará la reversión de AE-1, AE-2 y 40 asientos más; la de un mes cerrado queda en el mes actual',
      );
      expect(IMPORT_REVERT_COPY.reversal({ total: 1, first: [first[0]], same_date: false })).toBe(
        'Se creará la reversión de AE-1 en el mes actual, porque el suyo está cerrado',
      );
      // The stock of other stores of the organization: counted, not named.
      expect(IMPORT_REVERT_COPY.reversal({ total: 12, first: [], same_date: true })).toBe(
        'Se creará la reversión de 12 asientos con sus mismas fechas',
      );
      open(booksRun());
      answer();
    });
  });

  it('nada se puede deshacer hasta que alguien apruebe: el botón lleva a «Solicitar…» y, ya solicitado, espera', () => {
    open(productsRun());
    const waiting = { to_revert: 0, blocked: importRevertBlockedFixture(14, 'approval_required'), blocked_total: 14 };
    answer({ ...waiting, approval: { required: 14, requested: 0, approved: 0, rejected: 0, pending: 0 } });
    confirmButton().click();
    const ask = el().querySelector<HTMLButtonElement>('[data-testid="approval-request"] button')!;
    expect(document.activeElement).toBe(ask);
    ask.click();
    http.expectOne(`${RUN}/revert/approval`).flush({ data: {} });
    fixture.detectChanges();
    answer({ ...waiting, approval: { required: 14, requested: 14, approved: 0, rejected: 0, pending: 14 } });
    expect(part('approval')).toContain('Esperando aprobación · 0 de 14');
    expect(confirmButton().disabled).toBeTrue();
  });

  it('una talla con inventario devuelto dice que quedó en 0 y qué hacer', () => {
    open(productsRun());
    const message = 'XL quedó en 0; elimínala desde el producto si ya no la necesitas';
    answer({ to_revert: 5, blocked: [{ ...importRevertBlockedFixture(1)[0], message }], blocked_total: 1 });
    press('blocked-toggle');
    expect(part('blocked')).toContain(message);
  });

  it('una orden de compra y un gasto en uso dicen dónde se gestionan, y se nombran por su nombre (u5-26)', () => {
    open(productsRun());
    const message = 'Ya se aprobó, se recibió o se pagó; gestiónala desde Compras';
    answer({ to_revert: 5, blocked: [{ ...importRevertBlockedFixture(1)[0], message }], blocked_total: 1 });
    press('blocked-toggle');
    expect(part('blocked')).toContain(message);
    expect(importRevertRecordText({ target: 'purchase_orders' }, 1)).toBe('1 orden de compra');
    expect(importRevertRecordText({ target: 'purchase_orders' }, 2)).toBe('2 órdenes de compra');
    expect(importRevertRecordText({ target: 'expenses' }, 2)).toBe('2 gastos');
  });

  it('cada motivo tiene su texto y los iconos existen', () => {
    open(productsRun());
    answer();
    for (const reason of IMPORT_REVERT_BLOCK_REASONS) expect(importRevertReasonText(reason)).toBeTruthy();
    expect(importRevertReasonText('changed_after_import', 'cost_price_change')).toBe('El costo cambió después de la carga');
    for (const icon of ['lock', 'shield-alert', 'rotate-ccw', 'check-circle', 'info', 'alert-triangle', 'alert-circle', 'refresh-cw', 'loader-2', 'landmark']) {
      expect(Object.keys(ICON_REGISTRY)).toContain(icon);
    }
  });
});

describe('«Deshacer» en una importación ya deshecha (u5-33)', () => {
  const offered = (patch: Partial<ImportRunView>): boolean => canUndoImport(productsRun({ status: 'reverted', ...patch }), () => true);

  it('solo si algo de ella volvió a contar, y dentro del plazo', () => {
    expect(offered({})).toBe(false);
    expect(offered({ counts_again: true })).toBe(true);
    expect(offered({ counts_again: true, undo_until: '2020-01-01T00:00:00.000Z' })).toBe(false);
  });
});

describe('importRevertSoft · saldos a favor de clientes (u6-09, §18.6.1)', () => {
  type SoftPreview = Parameters<typeof importRevertSoft>[0];
  const none = { stock: false, balance: null };

  it('deshacer solo el balance los nombra y los cuenta: no son stock ni cartera', () => {
    const preview = { nodes: ['opening_balances'], soft_dependencies: [{ target: 'wallets_opening', count: 3, direction: 'opening_only' }] } as unknown as SoftPreview;
    const [soft] = importRevertSoft(preview, none);
    expect(soft.notice).toContain('3 saldos a favor de clientes de esta importación se cargaron sin asiento');
    expect(soft.label).toBe('Deshacer también Saldos a favor (3)');
  });

  it('deshacer solo los saldos avisa que el balance los sigue mostrando', () => {
    const preview = {
      nodes: ['wallets_opening'],
      soft_dependencies: [{ target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['wallets_opening'] }],
    } as unknown as SoftPreview;
    expect(importRevertSoft(preview, none)[0].notice).toContain('incluyen estos saldos a favor de clientes');
  });

  it('los lotes (u6-08) son inventario: el balance los ofrece en «Deshacer también», y quitarlos se nota', () => {
    const preview = { nodes: ['opening_balances'], soft_dependencies: [{ target: 'inventory_batches', count: 2, direction: 'opening_only' }] } as unknown as SoftPreview;
    const [soft] = importRevertSoft(preview, none);
    expect(soft.targets).toEqual(['inventory_batches']);
    expect(IMPORT_REVERT_NODE_LABELS.inventory_batches).toBe('Lotes cargados');
    const modules = [{ key: 'opening', nodes: ['opening_balances'] }, { key: 'batches', nodes: ['inventory_batches'] }] as unknown as Parameters<typeof importRevertDropsIncluded>[0];
    expect(importRevertDropsIncluded(modules, new Set(['opening', 'batches']), new Set(['opening']))).toBeTrue();
  });

  it('los planes separe (u6-10) se nombran aparte, y con los saldos se suman', () => {
    const opening = (...included: [string, number][]) =>
      importRevertSoft({ nodes: ['opening_balances'], soft_dependencies: included.map(([target, count]) => ({ target, count, direction: 'opening_only' })) } as unknown as SoftPreview, none)[0];
    expect(opening(['layaway_opening', 1]).notice).toContain('1 plan separe de esta importación se cargó sin asiento');
    expect(opening(['layaway_opening', 1]).label).toBe('Deshacer también Planes separe (1)');
    const both = opening(['wallets_opening', 3], ['layaway_opening', 2]);
    expect(both.notice).toContain('3 saldos a favor de clientes y 2 planes separe de esta importación se cargaron');
    expect(both.label).toContain('Planes separe (2)');
    const alone = {
      nodes: ['layaway_opening'],
      soft_dependencies: [{ target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['layaway_opening'] }],
    } as unknown as SoftPreview;
    expect(importRevertSoft(alone, none)[0].notice).toContain('lo que tus clientes ya pagaron de estos planes separe');
  });
});

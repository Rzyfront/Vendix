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
import { importRevertReasonText } from '../../constants/copy/revert';
import { importReviewProviders, importTableFixture } from '../../pages/run/review/review.testing';
import type { ImportRevertRetry } from '../../services/revert.api';
import { importRunViewFixture } from '../../state/import-run.testing';
import { ImportRevertDialogComponent } from './import-revert-dialog.component';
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
describe('Diálogo Deshacer (u5-06a, §9.5 · §14.4)', () => {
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

  it('134 bloqueados: 20 a la vista, luego los 100 que envía el servidor y cuántos más hay; se descargan todos', async () => {
    open(productsRun());
    answer({ to_revert: 1, blocked: importRevertBlockedFixture(100), blocked_total: 134 });
    expect(part('to-revert')).toBe('Se deshará 1 registro');
    press('blocked-toggle');
    const count = (): number => el().querySelectorAll('[data-testid="blocked"] li').length;
    expect(count()).toBe(21);
    expect(part('blocked-more')).toBe('Ver 80 más');
    press('blocked-more');
    expect(count()).toBe(101);
    expect(part('blocked')).toContain('y 34 más');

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
    expect(confirmButton().disabled).toBeTrue();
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
    expect(confirmButton().disabled).toBeTrue();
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
    expect(confirmButton().disabled).toBeTrue();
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

  it('cada motivo tiene su texto y los iconos existen', () => {
    open(productsRun());
    answer();
    for (const reason of IMPORT_REVERT_BLOCK_REASONS) expect(importRevertReasonText(reason)).toBeTruthy();
    expect(importRevertReasonText('changed_after_import', 'cost_price_change')).toBe('El costo cambió después de la carga');
    for (const icon of ['lock', 'shield-alert', 'rotate-ccw', 'check-circle', 'info', 'alert-triangle', 'alert-circle', 'refresh-cw', 'loader-2']) {
      expect(Object.keys(ICON_REGISTRY)).toContain(icon);
    }
  });
});

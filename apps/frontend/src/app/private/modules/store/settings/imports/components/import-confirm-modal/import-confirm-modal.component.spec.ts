import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { environment } from '../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import type { ImportStockEntryView } from '../../../../../../../shared/constants/imports-contract';
import {
  importCountsFixture,
  importReviewFixture,
  importReviewProviders,
  importTableFixture,
  useImportChoices,
} from '../../pages/run/review/review.testing';
import type { ImportReviewView } from '../../services/review.api';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import { ImportConfirmModalComponent } from './import-confirm-modal.component';

const CONFIRM = `${environment.apiUrl}/store/imports/imp_test_1/confirm`;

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

/** 412 filas: 369 nuevas, 40 que ya existen y 3 con error. */
const file412 = (patch: Partial<ImportReviewView> = {}): ImportReviewView =>
  importReviewFixture({
    tables: [
      importTableFixture({
        counts: importCountsFixture({ total: 412, create: 369, skip: 40, error: 3 }),
        existing: { existing: 40, possible: 0, other_store: 0 },
      }),
    ],
    ...patch,
  });

/**
 * Como dueño de una tienda, en Revisar, quiero ver qué se va a crear y qué se
 * queda igual antes de cargar, para no llevarme sorpresas.
 */
describe('Confirmar (u5-04a, §14.4 · §14.9 «Entrega básica»)', () => {
  let fixture: ComponentFixture<ImportConfirmModalComponent>;
  let http: HttpTestingController;
  let events: string[];

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ImportConfirmModalComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), ...importReviewProviders()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const render = (view: ImportReviewView, mode: 'load' | 'save_only' = 'load'): void => {
    fixture = TestBed.createComponent(ImportConfirmModalComponent);
    fixture.componentRef.setInput('view', view);
    fixture.componentRef.setInput('mode', mode);
    events = [];
    const modal = fixture.componentInstance;
    modal.closed.subscribe(() => events.push('closed'));
    modal.confirmed.subscribe(() => events.push('confirmed'));
    modal.conflict.subscribe(() => events.push('conflict'));
    modal.refused.subscribe(() => events.push('refused'));
    fixture.detectChanges();
  };
  const el = (): HTMLElement => fixture.nativeElement;
  const text = (): string => el().textContent!.replace(/\s+/g, ' ');
  const line = (key: string): string =>
    el().querySelector(`[data-line="${key}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string): HTMLButtonElement =>
    Array.from(el().querySelectorAll<HTMLButtonElement>('app-button button')).find((b) => b.textContent!.includes(label))!;

  it('dice cuántos se crean, cuántos se quedan como están y cuántos no se cargan', () => {
    render(file412());
    expect(el().querySelector('h3')!.textContent!.trim()).toBe('Cargar 369 registros');
    expect(line('products')).toBe('Productos: 369 se crean');
    expect(line('existing')).toBe('40 ya existen y se dejan como están');
    expect(line('errors')).toBe('3 filas con error no se cargarán');
  });

  it('dice hasta qué día se puede deshacer; sin el deshacer encendido, que no se puede', () => {
    const scope = IMPORT_ENABLED_SCOPE as { undo: boolean };
    jasmine.clock().install().mockDate(new Date('2026-12-08T17:00:00.000Z'));
    try {
      render(file412());
      expect(text()).toContain('Podrás deshacerlo hasta el 15 dic., salvo lo que ya tenga ventas o movimientos');
      scope.undo = false;
      fixture.destroy();
      render(file412());
      expect(text()).toContain('Esta versión todavía no deshace la carga. Revisa antes de cargar: lo que ya existe no se toca');
    } finally {
      scope.undo = true;
      jasmine.clock().uninstall();
    }
  });

  it('una línea por módulo; lo que no se carga solo cuenta por fuera', () => {
    render(
      importReviewFixture({
        tables: [
          importTableFixture({ table_id: '1', counts: importCountsFixture({ total: 5, create: 5 }) }),
          importTableFixture({ table_id: '2', counts: importCountsFixture({ total: 2, create: 2 }) }),
          importTableFixture({ table_id: '3', target: 'customers', counts: importCountsFixture({ total: 1, create: 1 }) }),
          importTableFixture({ table_id: '4', unsupported_kind: 'historical_sales', counts: importCountsFixture({ total: 100 }) }),
        ],
      }),
    );
    expect(line('products')).toBe('Productos: 7 se crean');
    expect(line('customers')).toBe('Clientes: 1 se crea');
    expect(line('left_out')).toContain('100 filas quedan por fuera');
    expect(button('Cargar 8 registros')).toBeDefined();
  });

  it('con stock inicial: cambia el inventario, cuántos asientos, total y cuentas, y que todavía no se anulan en bloque', () => {
    render(file412({ stock_entry: stockEntry({ without_cost: 2 }) }));
    expect(line('stock:0')).toBe('Se cargan existencias: cambia tu inventario');
    expect(line('stock:1')).toBe(
      'Se registrarán 367 asientos, uno por producto o variante, por $4.200.000 en total: D-1 Mercancías contra C-1 Apertura. Si deshaces la carga, también se anulan',
    );
    expect(line('stock:2')).toContain('Sin costo no se registra asiento');
  });

  it('dice cuántas filas quedan sin inventario por no tener bodega; en 0 no se ve', () => {
    render(file412({ stock_entry: stockEntry({ without_location: 12 }) }));
    expect(line('stock:2')).toBe('12 filas no tienen bodega: su inventario no se cargará');
    fixture.destroy();
    render(file412({ stock_entry: stockEntry() }));
    expect(text()).not.toContain('bodega');
  });

  it('una tienda que no lleva la contabilidad del inventario no promete asientos', () => {
    render(file412({ stock_entry: stockEntry({ applies: false, entries_count: 0 }) }));
    expect(line('stock:0')).toContain('cambia tu inventario');
    expect(text()).not.toContain('asiento');
  });

  it('«Cargar» envía una sola vez la revisión que se ve', () => {
    render(file412());
    button('Cargar 369 registros').click();
    button('Cargar').click();
    const request = http.expectOne(CONFIRM);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ revision: 5, skip_invalid: true });
    request.flush({ success: true, data: { revision: 5, confirmed_revision: 5, status: 'queued', notices: [] } });
    expect(events).toEqual(['confirmed']);
  });

  it('guardar sin cargar: su propio modal, sin líneas ni advertencia de la carga', () => {
    render(file412(), 'save_only');
    expect(text()).toContain('¿Guardar el archivo?');
    expect(text()).toContain('No se crea ni se cambia ningún registro');
    expect(el().querySelector('[data-line]')).toBeNull();
    expect(text()).not.toContain('todavía no deshace');
    button('Guardar archivo').click();
    http.expectOne(CONFIRM).flush({ success: true, data: { revision: 5, confirmed_revision: 5, status: 'queued' } });
    expect(events).toEqual(['confirmed']);
  });

  it('si los datos cambiaron, vuelve a Revisar para que lo diga', () => {
    render(file412());
    button('Cargar').click();
    http
      .expectOne(CONFIRM)
      .flush({ error_code: 'IMPORT_RUN_REVISION_CONFLICT', message: 'x' }, { status: 409, statusText: 'Conflict' });
    expect(events).toEqual(['conflict']);
  });

  it('parte 2 antes que la 1: cierra y deja que Revisar lo diga con su enlace (u5-03)', () => {
    render(file412());
    button('Cargar').click();
    http
      .expectOne(CONFIRM)
      .flush({ error_code: 'IMPORT_SPLIT_ORDER', message: 'x' }, { status: 409, statusText: 'Conflict' });
    expect(events).toEqual(['closed', 'refused']);
  });

  it('un rechazo dice su motivo; una falla nuestra, qué hacer; y se puede intentar de nuevo', () => {
    render(file412());
    const notStored = 'No pudimos guardar tu archivo, así que no cargamos nada. Intenta de nuevo.';
    button('Cargar').click();
    http
      .expectOne(CONFIRM)
      .flush({ error_code: 'IMPORT_INFRA_UNAVAILABLE', message: notStored }, { status: 503, statusText: 'x' });
    fixture.detectChanges();
    expect(el().querySelector('[role="alert"]')!.textContent).toContain(notStored);
    expect(events).toEqual([]);

    button('Cargar').click();
    http
      .expectOne(CONFIRM)
      .flush({ error_code: 'IMPORT_RUN_STATE_CONFLICT', message: 'La cuenta no sirve' }, { status: 409, statusText: 'x' });
    fixture.detectChanges();
    expect(el().querySelector('[role="alert"]')!.textContent).toContain('La cuenta no sirve');
    expect(events).toEqual(['refused']);

    button('Cargar').click();
    http.expectOne(CONFIRM).flush(null, { status: 500, statusText: 'x' });
    fixture.detectChanges();
    expect(el().querySelector('[role="alert"]')!.textContent).toContain('No pudimos empezar la carga; intenta de nuevo');
  });

  it('«Volver a revisar» cierra sin enviar nada; todos los iconos existen', () => {
    render(file412({ stock_entry: stockEntry() }));
    for (const { icon } of fixture.componentInstance.lines()) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
    button('Volver a revisar').click();
    expect(events).toEqual(['closed']);
  });

  describe('con los repetidos elegidos (u6-18, §18.4.3)', () => {
    useImportChoices();
    /** 50 nuevas, 29 que ya existían (28 se actualizan, 1 se creó aparte) y 1 posible repetido sin decidir. */
    const chosen = (update: number, replace: number): ImportReviewView =>
      importReviewFixture({
        tables: [
          importTableFixture({
            counts: importCountsFixture({ total: 80, create: 51, update: update + replace, skip: 1 }),
            existing: {
              existing: 28,
              possible: 1,
              other_store: 0,
              choices: {
                existing: { update, replace, create_separate: 0, keep: 0 },
                possible: { update: 0, replace: 0, create_separate: 0, keep: 1 },
                other_store: { update: 0, replace: 0, create_separate: 0, keep: 0 },
              },
            },
          }),
        ],
      });
    const tally = (): string => el().querySelector('[data-testid="tally"]')!.textContent!.trim();
    const box = (): HTMLInputElement | null => el().querySelector('[data-testid="accept-replace"]');

    it('«Crear 51 · Actualizar 28 · Dejar 1», y sin reemplazos no pide nada más', () => {
      render(chosen(28, 0));
      expect(tally()).toBe('Crear 51 · Actualizar 28 · Dejar 1');
      expect(line('products')).toBe('Productos: 51 se crean · 28 se actualizan');
      expect(box()).toBeNull();
      button('Cargar 79 registros').click();
      http.expectOne(CONFIRM).flush({ success: true, data: { revision: 5, confirmed_revision: 5, status: 'queued' } });
      expect(events).toEqual(['confirmed']);
    });

    it('«Reemplazar» se cuenta aparte y hay que aceptarlo: sin la casilla no se envía y el foco va a ella', () => {
      render(chosen(26, 2));
      expect(tally()).toBe('Crear 51 · Actualizar 26 · Reemplazar 2 · Dejar 1');
      expect(line('products')).toBe('Productos: 51 se crean · 26 se actualizan · 2 se reemplazan');
      document.body.appendChild(el());
      button('Cargar').click();
      fixture.detectChanges();
      http.expectNone(CONFIRM);
      expect(document.activeElement).toBe(box());
      expect(box()!.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(box()!.getAttribute('aria-describedby')!)!.textContent).toContain('Marca la casilla');
      box()!.click();
      fixture.detectChanges();
      expect(box()!.getAttribute('aria-invalid')).toBeNull();
      button('Cargar').click();
      http.expectOne(CONFIRM).flush({ success: true, data: { revision: 5, confirmed_revision: 5, status: 'queued' } });
      expect(events).toEqual(['confirmed']);
    });

    it('los conteos dicen cuántos asientos, por cuánto y contra qué cuentas', () => {
      const side = { entries_count: 3, total: '90000.00', debit_account: { code: 'D-1', name: 'Mercancías' }, credit_account: { code: 'S-1', name: 'Sobrantes' } };
      render({
        ...chosen(28, 0),
        stock_entry: stockEntry({
          entries_count: 0,
          counts: { surplus: side, shrinkage: { ...side, entries_count: 0 }, without_cost: 4 },
        }),
      });
      expect(text()).toContain('En los productos que ya tienes, la cantidad queda como en tu archivo');
      expect(text()).toContain('se registrarán 3 asientos por las unidades que se suman, por $90.000: D-1 Mercancías contra S-1 Sobrantes');
      expect(text()).not.toContain('se restan');
      expect(text()).toContain('4 filas de inventario no traen costo');
    });
  });
});

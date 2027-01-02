import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { environment } from '../../../../../../../../environments/environment';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import type { ImportStockEntryView } from '../../../../../../../shared/constants/imports-contract';
import {
  importCountsFixture,
  importDecisionFixture,
  importReviewFixture,
  importReviewProviders,
  importTableFixture,
  useImportChoices,
} from '../../pages/run/review/review.testing';
import type { ImportReviewView } from '../../services/review.api';
import { importSourceFixture } from '../../state/import-run.testing';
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
    expect(el().querySelector('h3')!.textContent!.trim()).toBe('Cargar 369 productos');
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

  it('los módulos salen en el orden en que se cargan, no en el del archivo (u5-04)', () => {
    const tables = [
      importTableFixture({ table_id: '3', target: 'customers', counts: importCountsFixture({ total: 1, create: 1 }) }),
      importTableFixture({ table_id: '1', counts: importCountsFixture({ total: 5, create: 5 }) }),
    ];
    const keys = (): (string | null)[] =>
      Array.from(el().querySelectorAll('[data-line]')).map((node) => node.getAttribute('data-line')).filter((key) => key === 'products' || key === 'customers');
    render(importReviewFixture({ tables, load_modules: [{ target: 'products', state: 'waiting' }, { target: 'customers', state: 'waiting' }] }));
    expect(keys()).toEqual(['products', 'customers']);
    fixture.destroy();
    render(importReviewFixture({ tables }));
    expect(keys()).toEqual(['customers', 'products']);
  });

  it('con stock inicial: cambia el inventario, cuántos asientos, total y cuentas, y que todavía no se anulan en bloque', () => {
    render(file412({ stock_entry: stockEntry({ without_cost: 2 }) }));
    expect(line('stock:0')).toBe('Se cargan existencias: cambia tu inventario');
    expect(line('stock:1')).toBe(
      'Se registrarán 367 asientos, uno por producto o variante, por $4.200.000 en total: D-1 Mercancías contra C-1 Apertura. Si deshaces la carga, también se anulan',
    );
    expect(line('stock:2')).toContain('Sin costo no se registra asiento');
  });

  it('stock de varias tiendas (u5-25): los asientos de cada una con sus cuentas, la que no lleva contabilidad y la suma', () => {
    const north = { code: 'D-1', name: 'Mercancías' };
    const south = { code: 'D-9', name: 'Mercancías Sur' };
    const equity = { code: 'C-1', name: 'Apertura' };
    const none = { debit_account: null, credit_account: null, without_cost: 0 };
    render(
      file412({
        stock_entry: stockEntry({
          entries_count: 3, total: '13001.00', debit_account: null, credit_account: equity,
          by_store: [
            { store_id: 1, store_name: 'Tienda Norte', applies: true, entries_count: 2, total: '3000.00', debit_account: north, credit_account: equity, without_cost: 0 },
            { store_id: 2, store_name: 'Tienda Sur', applies: true, entries_count: 1, total: '10001.00', debit_account: south, credit_account: equity, without_cost: 0 },
            { store_id: null, store_name: 'Bodega central', applies: false, entries_count: 0, total: '0.00', ...none },
          ],
        }),
      }),
    );
    expect(line('stock:0')).toBe('Se cargan existencias: cambia tu inventario');
    expect(line('stock:1')).toBe('Tienda Norte: se registrarán 2 asientos, uno por producto o variante, por $3.000 en total: D-1 Mercancías contra C-1 Apertura');
    expect(line('stock:2')).toBe('Tienda Sur: se registrará 1 asiento por $10.001: D-9 Mercancías Sur contra C-1 Apertura');
    expect(line('stock:3')).toBe('Bodega central: no registra asientos de inventario: solo cambia la existencia');
    expect(line('stock:4')).toBe('En total se registrarán 3 asientos por $13.001, en la contabilidad de cada tienda. Si deshaces la carga, también se anulan');
  });

  it('la tienda cuyo balance ya incluye el inventario dice que entra sin asiento (u5-25)', () => {
    const [debit_account, credit_account] = [{ code: 'D-1', name: 'Mercancías' }, { code: 'C-1', name: 'Apertura' }];
    render(
      file412({
        stock_entry: stockEntry({
          entries_count: 1, total: '3000.00', debit_account, credit_account,
          by_store: [
            { store_id: 1, store_name: 'Tienda Norte', applies: true, entries_count: 1, total: '3000.00', debit_account, credit_account, without_cost: 0 },
            { store_id: 2, store_name: 'Tienda Sur', applies: true, entries_count: 0, total: '0.00', debit_account: null, credit_account: null, without_cost: 0 },
          ],
        }),
      }),
    );
    expect(line('stock:2')).toBe('Tienda Sur: entra sin asiento, porque dijiste que sus saldos ya incluyen este inventario');
  });

  it('si esa tienda además trae conteos, dice las dos cosas: lo que entra sin asiento y el asiento del conteo (u5-25)', () => {
    const account = { code: 'D-1', name: 'Mercancías' };
    const none = { entries_count: 0, total: '0.00', debit_account: null, credit_account: null };
    const counts = { surplus: { ...none, entries_count: 1, total: '2000.00', debit_account: account, credit_account: account }, shrinkage: none, without_cost: 0 };
    render(
      file412({
        stock_entry: stockEntry({
          ...none, counts,
          by_store: [{ store_id: 2, store_name: 'Tienda Sur', applies: true, ...none, without_cost: 0, in_balance: 2, counts }],
        }),
      }),
    );
    expect(line('stock:1')).toBe(
      'Tienda Sur: el inventario inicial de 2 productos o variantes entra sin asiento, porque dijiste que sus saldos ya lo incluyen',
    );
    expect(text()).toContain('1 asiento por $2.000');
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
    button('Cargar 369 productos').click();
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

  /**
   * Como dueño de una tienda, quiero leer antes de cargar qué cambia en mi
   * inventario, mi contabilidad y mi equipo, y qué queda aunque deshaga (u5-04).
   */
  describe('por módulo y movimiento (u5-04, §14.4)', () => {
    const table = (patch: Parameters<typeof importTableFixture>[0]) =>
      importTableFixture({ counts: importCountsFixture({ total: 12, create: 12 }), ...patch });

    it('el stock de una columna de Productos tiene su línea, con cuántos, qué columna y qué bodega', () => {
      const products = table({
        columns: [
          { column: '0', field: 'name' },
          { column: '4', field: 'stock_quantity', movement: 'initial_stock', header: 'Cantidad' },
        ],
      });
      const location = importDecisionFixture({
        kind: 'location', table_id: '10', status: 'resolved', chosen: '7', options: [{ value: '7', label: 'Bodega Principal' }],
      });
      render(importReviewFixture({ tables: [products], decisions: [location], stock_entry: stockEntry({ entries_count: 407, without_cost: 2, initial_lines: { '10': 409 } }) }));
      expect(line('products')).toBe('Productos: 12 se crean');
      expect(line('stock:0')).toBe('Stock inicial de 409 productos desde la columna «Cantidad», en Bodega Principal: cambia tu inventario');
      expect(line('stock:1')).toContain('Se registrarán 407 asientos');
      fixture.destroy();
      // Sin contabilidad del inventario también entra; con tallas, cada una cuenta.
      const sizes = table({ columns: [{ column: '1', field: 'variant_size' }, ...products.columns!] });
      render(importReviewFixture({ tables: [sizes], stock_entry: stockEntry({ applies: false, entries_count: 0, initial_lines: { '10': 5 } }) }));
      expect(line('stock:0')).toBe('Stock inicial de 5 productos o variantes desde la columna «Cantidad»: cambia tu inventario');
      expect(line('stock:1')).toBe('');
    });

    it('si ningún producto nuevo recibe la cantidad, no anuncia stock inicial; un conteo, sí cambia el inventario', () => {
      const column = { column: '4', field: 'stock_quantity', movement: 'initial_stock' as const, header: 'Cantidad' };
      const products = table({ counts: importCountsFixture({ total: 3, update: 3 }), columns: [column] });
      render(importReviewFixture({ tables: [products], stock_entry: null }));
      expect(el().querySelector('[data-line^="stock:"]')).toBeNull();
      expect(text()).not.toContain('cambia tu inventario');
      fixture.destroy();

      const none = { entries_count: 0, total: '0.00', debit_account: null, credit_account: null };
      const counts = { surplus: none, shrinkage: none, without_cost: 0 };
      render(importReviewFixture({ tables: [products], stock_entry: stockEntry({ entries_count: 0, counts, initial_lines: {} }) }));
      expect(line('stock:0')).toBe('Se cargan existencias: cambia tu inventario');
      expect(line('stock:1')).toBe('En los productos que ya tienes, la cantidad queda como en tu archivo');
      expect(text()).not.toContain('Stock inicial');
      fixture.destroy();

      // Dos hojas con la columna: solo la que carga algo, con su propia cifra.
      const other = table({ table_id: '11', columns: [{ ...column, header: 'Existencias' }] });
      render(importReviewFixture({ tables: [products, other], stock_entry: stockEntry({ initial_lines: { '11': 1 } }) }));
      expect(line('stock:0')).toBe('Stock inicial de 1 producto desde la columna «Existencias»: cambia tu inventario');
      expect(text()).not.toContain('«Cantidad»');
    });

    it('sin contabilidad del inventario, productos nuevos con stock y existentes que cambian: avisa las dos cosas y ningún asiento', () => {
      const products = table({
        counts: importCountsFixture({ total: 5, create: 3, update: 2 }),
        columns: [{ column: '4', field: 'stock_quantity', movement: 'initial_stock', header: 'Cantidad' }],
      });
      const none = { entries_count: 0, total: '0.00', debit_account: null, credit_account: null };
      const counts = { surplus: none, shrinkage: none, without_cost: 0 };
      render(
        importReviewFixture({
          tables: [products],
          stock_entry: stockEntry({ applies: false, entries_count: 0, counts, initial_lines: { '10': 3 }, location: 'Bodega Única' }),
        }),
      );
      expect(line('stock:0')).toBe('Stock inicial de 3 productos desde la columna «Cantidad», en Bodega Única: cambia tu inventario');
      expect(line('stock:1')).toBe('En los productos que ya tienes, la cantidad queda como en tu archivo');
      expect(text()).not.toContain('asiento');
    });

    it('dice las categorías y marcas que se crean de paso, sin sumarlas a los registros; sin ellas, o sin Productos, no hay línea', () => {
      render(importReviewFixture({ tables: [table({})], new_references: { categories: 18, brands: 1 } }));
      expect(line('references')).toBe('Crear 18 categorías y 1 marca');
      expect(el().querySelector('h3')!.textContent!.trim()).toBe('Cargar 12 productos');
      const keys = fixture.componentInstance.lines().map(({ key }) => key);
      expect(keys.indexOf('references')).toBe(keys.indexOf('products') + 1);
      for (const { icon } of fixture.componentInstance.lines()) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
      for (const [patch, expected] of [
        [{ new_references: { categories: 1, brands: 0 } }, 'Crear 1 categoría'],
        [{ new_references: { categories: 0, brands: 3 } }, 'Crear 3 marcas'],
        [{}, ''],
        [{ tables: [table({ target: 'customers' })], new_references: { categories: 2, brands: 0 } }, ''],
      ] as [Partial<ImportReviewView>, string][]) {
        fixture.destroy();
        render(importReviewFixture({ tables: [table({})], ...patch }));
        expect(line('references')).toBe(expected);
      }
    });

    it('una hoja de existencias dice cuántas filas, si es conteo, ajuste o stock inicial, y la bodega', () => {
      const sheet = table({ target: 'inventory_adjustments', movement: 'stock_count', counts: importCountsFixture({ total: 121, create: 120, error: 1 }) });
      const location = importDecisionFixture({
        kind: 'location', table_id: '10', status: 'resolved', chosen: '7', options: [{ value: '7', label: 'Bodega Principal' }],
      });
      render(importReviewFixture({ tables: [sheet], decisions: [location], stock_entry: null }));
      expect(line('stock:0')).toBe('Conteo de 120 filas de existencias, en Bodega Principal: cambia tu inventario');
      fixture.destroy();
      // «Crear esta bodega» is of the same kind and says no warehouse (u6-07).
      const create = importDecisionFixture({
        id: '92', kind: 'location', column: 'new', table_id: '10', status: 'resolved', chosen: 'create', options: [{ value: 'create', label: 'Crear esta bodega' }],
      });
      render(importReviewFixture({ tables: [sheet], decisions: [create, location], stock_entry: null }));
      expect(line('stock:0')).toBe('Conteo de 120 filas de existencias, en Bodega Principal: cambia tu inventario');
      fixture.destroy();
      render(importReviewFixture({ tables: [{ ...sheet, movement: 'initial_stock' }], stock_entry: stockEntry() }));
      expect(line('stock:0')).toBe('Stock inicial de 120 filas de existencias: cambia tu inventario');
      expect(line('stock:1')).toContain('Se registrarán 367 asientos');
    });

    it('una hoja de lotes dice cuántos lotes y la bodega, y cambia el inventario (u6-08)', () => {
      const sheet = table({
        target: 'inventory_batches', movement: 'initial_stock', counts: importCountsFixture({ total: 3, create: 2, error: 1 }),
        columns: [{ column: '3', field: 'quantity', movement: 'initial_stock', header: 'Cantidad' }],
      });
      const location = importDecisionFixture({
        kind: 'location', table_id: '10', status: 'resolved', chosen: '7', options: [{ value: '7', label: 'Bodega Principal' }],
      });
      render(importReviewFixture({ tables: [sheet], decisions: [location], stock_entry: null }));
      expect(line('stock:0')).toBe('Stock inicial de 2 lotes, en Bodega Principal: cambia tu inventario');
      expect(el().querySelector('[data-line="stock:1"]')).toBeNull();
    });

    it('un conteo en una columna de Productos solo se anuncia si algo puede cambiar', () => {
      const products = table({
        counts: importCountsFixture({ total: 3, update: 3 }),
        columns: [{ column: '4', field: 'stock_quantity', movement: 'stock_count', header: 'Cantidad' }],
      });
      render(importReviewFixture({ tables: [products], stock_entry: null }));
      expect(el().querySelector('[data-line^="stock:"]')).toBeNull();
      fixture.destroy();
      render(importReviewFixture({ tables: [{ ...products, counts: importCountsFixture({ total: 3, create: 1, update: 2 }) }], stock_entry: null }));
      expect(line('stock:0')).toBe('Conteo desde la columna «Cantidad»: cambia tu inventario');
    });

    it('lo que cambia el inventario o la contabilidad va en color de advertencia; lo demás, no', () => {
      const css = (key: string) => fixture.componentInstance.lines().find((entry) => entry.key === key)!.css;
      const accounting = ['journal_entries', 'chart_of_accounts', 'opening_balances', 'receivables_opening', 'payables_opening', 'wallets_opening', 'layaway_opening', 'inventory_adjustments', 'inventory_batches'] as const;
      const targets = [...accounting, 'products', 'customers'] as const;
      render(importReviewFixture({ tables: targets.map((target, i) => table({ table_id: `${i + 1}`, target })) }));
      for (const target of accounting) expect(css(target)).withContext(target).toBe('text-warning');
      for (const target of ['products', 'customers']) expect(css(target)).withContext(target).toBe('text-text-secondary');
    });

    it('la factura de compra es una orden en borrador, no sus líneas', () => {
      render(importReviewFixture({ tables: [table({ target: 'purchase_orders', movement: 'purchase' })] }));
      expect(line('purchase_orders')).toBe(
        '1 orden de compra en borrador: no mueve tu inventario ni tu contabilidad hasta recibirla',
      );
      fixture.destroy();
      render(
        importReviewFixture({
          tables: [table({ target: 'purchase_orders' }), table({ table_id: '11', source_id: 2, target: 'purchase_orders' })],
        }),
      );
      expect(line('purchase_orders')).toBe(
        '2 órdenes de compra en borrador: no mueven tu inventario ni tu contabilidad hasta recibirlas',
      );
      fixture.destroy();
      // Un PDF con dos tablas puede traer una factura o dos: no se dice cuántas.
      render(
        importReviewFixture({ tables: [table({ target: 'purchase_orders' }), table({ table_id: '11', target: 'purchase_orders' })] }),
      );
      expect(line('purchase_orders')).toBe(
        'Las órdenes de compra quedan en borrador: no mueven tu inventario ni tu contabilidad hasta recibirlas',
      );
    });

    it('empleados: cuántos accesos y que cada persona crea su contraseña por correo; sin accesos no se dice', () => {
      render(importReviewFixture({ tables: [table({ target: 'employees', new_accesses: 12 })] }));
      expect(line('accesses')).toBe('Se crearán 12 accesos a Vendix: cada persona recibirá un correo para crear su contraseña');
      fixture.destroy();
      render(importReviewFixture({ tables: [table({ target: 'employees' })] }));
      expect(line('accesses')).toBe('');
    });

    it('reservas: antes de cargar dice qué mensajes reciben los clientes y qué anticipos van aparte (u6-11)', () => {
      const quiet = 'Hoy tus clientes no reciben ningún mensaje por esta carga. Desde mañana sí salen los recordatorios normales.';
      const paid = 'Una cita trae un anticipo por $50.000.';
      const notices = [quiet, paid].map((message) => ({ key: 'imports.notice.bookings', params: { message } }));
      const bookings = (patch = {}) => table({ target: 'bookings_opening', counts: importCountsFixture({ total: 2, create: 2 }), notices, ...patch });
      // The same notice of two sheets is said once.
      render(importReviewFixture({ tables: [bookings(), bookings({ table_id: '11' })] }));
      expect(line('bookings:0')).toBe(quiet);
      expect(line('bookings:1')).toBe(paid);
      expect(line('bookings:2')).toBe('');
      for (const { icon } of fixture.componentInstance.lines()) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
      fixture.destroy();
      render(importReviewFixture({ tables: [table({ target: 'employees' })] }));
      expect(line('bookings:0')).toBe('');
    });

    it('saldos iniciales con su fecha, el periodo que se crea y el PUC que se siembra; nada de Mapeo de cuentas', () => {
      const day = (description: string) => [{ value: '2026-12-31', label: 'Al 31/12/2026', description }];
      const period = importDecisionFixture({
        kind: 'period', table_id: '10', status: 'resolved', chosen: '2026-12-31', options: day('Con otra redacción.'),
        details: { suggested_date: '2026-12-31', new_periods: { '2026-12-31': 'Diciembre 2026' } },
      });
      const puc = importDecisionFixture({ id: '2', kind: 'puc_seed', table_id: null, status: 'resolved', chosen: 'seed', options: [] });
      const tables = [table({ target: 'opening_balances', movement: 'opening_balance', counts: importCountsFixture({ total: 38, create: 38 }) })];
      render(importReviewFixture({ tables, decisions: [period, puc] }));
      expect(line('opening_balances')).toBe('Saldos iniciales al 31/12/2026: 38 cuentas, cuadra');
      expect(line('periods')).toBe('Se creará el periodo Diciembre 2026 (queda aunque deshagas)');
      expect(line('puc_seed')).toBe('Se sembrará el PUC colombiano (queda aunque deshagas)');
      expect(text().toLowerCase()).not.toContain('mapeo');
      for (const { icon } of fixture.componentInstance.lines()) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
      fixture.destroy();
      const plug = importDecisionFixture({ id: '3', kind: 'opening_plug', table_id: '10', status: 'resolved', chosen: 'x', options: [] });
      render(importReviewFixture({ tables, decisions: [{ ...period, details: { suggested_date: '2026-12-31', new_periods: { '2026-11-30': 'Noviembre 2026' } } }, plug] }));
      expect(line('opening_balances')).toBe('Saldos iniciales al 31/12/2026: 38 cuentas y una línea de cuadre');
      expect(line('periods')).toBe('');
    });

    it('los asientos dicen los periodos que crean, solo si se aceptó crearlos', () => {
      const card = (chosen: string) =>
        importDecisionFixture({ kind: 'period', table_id: '10', status: 'resolved', chosen, options: [], details: { periods: ['Enero 2026', 'Febrero 2026'] } });
      const tables = [table({ target: 'journal_entries' })];
      render(importReviewFixture({ tables, decisions: [card('create')] }));
      expect(line('periods')).toBe('Se crearán los periodos Enero 2026 y Febrero 2026 (quedan aunque deshagas)');
      fixture.destroy();
      render(importReviewFixture({ tables, decisions: [card('exclude')] }));
      expect(line('periods')).toBe('');
    });

    it('dice que cargar no usa IA; al abrir, el foco va al título y Esc vuelve a Revisar', async () => {
      render(file412());
      document.body.appendChild(el());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(text()).toContain('Cargar no usa IA.');
      expect(document.activeElement).toBe(el().querySelector('h3'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(events).toEqual(['closed']);
      el().remove();
    });
  });

  /** Como dueño de una tienda, quiero que me pidan revisar lo que leyó la IA, sin un botón que no responda (u5-04, D7). */
  describe('con tablas leídas por IA (u5-04)', () => {
    const ai = (): ImportReviewView => importReviewFixture({ tables: [importTableFixture({ extracted_by: 'ai' })] });
    const ack = (): HTMLInputElement | null => el().querySelector('app-ai-review-ack input');

    it('«Cargar» está habilitado; sin la casilla la enfoca y no llama al servidor; con ella, la envía', () => {
      render(ai());
      document.body.appendChild(el());
      expect(el().querySelector('app-ai-review-ack')!.textContent).toContain('Revisé las tablas leídas por IA');
      expect(button('Cargar').disabled).toBeFalse();
      button('Cargar').click();
      fixture.detectChanges();
      http.expectNone(CONFIRM);
      expect(document.activeElement).toBe(ack());
      ack()!.click();
      fixture.detectChanges();
      button('Cargar').click();
      const request = http.expectOne(CONFIRM);
      expect(request.request.body).toEqual({ revision: 5, skip_invalid: false, ai_review_ack: true });
      request.flush({ success: true, data: { revision: 5, confirmed_revision: 5, status: 'queued' } });
      expect(events).toEqual(['confirmed']);
      el().remove();
    });

    it('sin tablas leídas por IA, o si quedaron por fuera, no la pide', () => {
      render(file412());
      expect(ack()).toBeNull();
      fixture.destroy();
      render(importReviewFixture({ tables: [importTableFixture(), importTableFixture({ table_id: '11', extracted_by: 'ai', left_out: true })] }));
      expect(ack()).toBeNull();
    });

    it('si el servidor la pide (422), aparece enfocada y se puede cargar', async () => {
      render(file412());
      document.body.appendChild(el());
      await new Promise((resolve) => setTimeout(resolve, 0));
      button('Cargar').click();
      http
        .expectOne(CONFIRM)
        .flush({ error_code: 'IMPORT_RUN_AI_REVIEW_REQUIRED', message: 'x' }, { status: 422, statusText: 'x' });
      fixture.detectChanges();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.activeElement).toBe(ack());
      expect(el().textContent).not.toContain('No pudimos empezar la carga');
      ack()!.click();
      fixture.detectChanges();
      button('Cargar').click();
      expect(http.expectOne(CONFIRM).request.body.ai_review_ack).toBeTrue();
      el().remove();
    });
  });

  it('un reintento sin copia del original lo avisa ANTES de cargar; un archivo nuevo, no (u5-04)', () => {
    const notice = (): string => el().querySelector('[data-testid="retry-original"]')?.textContent?.trim() ?? '';
    const retry_of = { public_id: 'imp_0', number: 120, rows: 3, text: '3 reintentadas de la importación #120' };
    render(file412({ retry_of, sources: [importSourceFixture({ original: 'deleted' })] }));
    expect(notice()).toBe('El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia');
    expect(button('Cargar').disabled).toBeFalse();
    for (const [patch, expected] of [
      [{ retry_of, sources: [importSourceFixture({ original: 'none' })] }, 'La importación de origen no guardó su archivo original'],
      [{ retry_of, sources: [importSourceFixture({ original: 'kept' })] }, ''],
      [{ sources: [importSourceFixture({ original: 'none' })] }, ''],
    ] as [Partial<ImportReviewView>, string][]) {
      fixture.destroy();
      render(file412(patch));
      if (expected) expect(notice()).toContain(expected);
      else expect(notice()).toBe('');
    }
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
      button('Cargar 79 productos').click();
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

import { NO_ERRORS_SCHEMA, Pipe, PipeTransform, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { ItemPickerStepComponent, serialsUnknown } from './item-picker-step.component';
import { DispatchNoteWizardService, WizardItem } from '../../services/dispatch-note-wizard.service';
import { PosProductService, Product } from '../../../pos/services/pos-product.service';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import { AlertBannerComponent, ButtonComponent, IconComponent, ToastService } from '../../../../../../shared/components';
import {
  DOCUMENT_LINES_COPY,
  DocumentLinesApi,
  ImportDocumentLine,
  ImportDocumentLines,
} from '../../../settings/imports/services/document-lines.api';

const PUBLIC_ID = '3f2b8c1e-9a4d-4c2e-8f1a-0b6d7e5c4a21';
const HANDOFF = { public_id: PUBLIC_ID, table_id: '42' };

/** 30 rows of the Importador: 28 matched (one with variant), 2 without product. */
function importView(): ImportDocumentLines {
  const lines: ImportDocumentLine[] = Array.from({ length: 28 }, (_, i) => ({
    product_id: 100 + i,
    ...(i === 0 ? { product_variant_id: 900 } : {}),
    sku: `SKU-${i + 1}`,
    name: `Producto ${i + 1}`,
    quantity: i + 1,
    ...(i < 27 ? { unit_cost: 1000 + i } : {}),
  }));
  return {
    lines,
    unmatched: [
      { row_ref: 'S1!A30', label: 'Tornillo sin catálogo' },
      { row_ref: 'S1!A31', label: 'REF-999' },
    ],
  };
}

/** The template's `currency` pipe needs the tenant; the notice does not. */
@Pipe({ name: 'currency', standalone: true })
class PlainCurrencyPipe implements PipeTransform {
  transform(value: unknown): string {
    return String(value ?? '');
  }
}

let wizard: DispatchNoteWizardService;
let api: { lines: jasmine.Spy; handedOff: jasmine.Spy };
let router: { navigate: jasmine.Spy };
let toast: { success: jasmine.Spy; warning: jasmine.Spy; error: jasmine.Spy };
let products: { searchProducts: jasmine.Spy };
let queryParams: Params;

/**
 * Real wizard state, API simulated. `render: false` runs the step without its
 * template; `render: true` mounts the real template with its child
 * components ignored (only the icon, the shared banner and button, and a
 * plain `currency` pipe).
 */
function setup(render: boolean): void {
  api = {
    lines: jasmine.createSpy('lines').and.returnValue(of(importView())),
    handedOff: jasmine.createSpy('handedOff').and.returnValue(of({ status: 'completed' })),
  };
  router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
  toast = {
    success: jasmine.createSpy('success'),
    warning: jasmine.createSpy('warning'),
    error: jasmine.createSpy('error'),
  };
  products = { searchProducts: jasmine.createSpy('searchProducts').and.returnValue(of({ products: [] })) };
  queryParams = { import_run: PUBLIC_ID, table: '42' };

  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      DispatchNoteWizardService,
      { provide: PosProductService, useValue: products },
      { provide: DispatchNotesService, useValue: { resumeReceiptScan: () => null } },
      { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
      { provide: BulkUploadLogService, useValue: {} },
      { provide: ToastService, useValue: toast },
      { provide: Router, useValue: router },
      {
        provide: ActivatedRoute,
        useValue: {
          get snapshot() {
            return { queryParams };
          },
        },
      },
      { provide: DocumentLinesApi, useValue: api },
    ],
  });
  TestBed.overrideComponent(
    ItemPickerStepComponent,
    render
      ? {
          set: {
            imports: [IconComponent, AlertBannerComponent, ButtonComponent, PlainCurrencyPipe],
            schemas: [NO_ERRORS_SCHEMA],
          },
        }
      : { set: { template: '', imports: [] } },
  );
  wizard = TestBed.inject(DispatchNoteWizardService);
  wizard.setDirection('inbound');
  wizard.setSubtype('purchase_receipt');
}

/**
 * u5-20 — the step «Ítems y bodega» of a new dispatch note loads the lines
 * of «Llevar a la remisión» (`?import_run&table`, API simulated).
 */
describe('ItemPickerStepComponent — líneas del Importador (u5-20)', () => {
  function create(): ItemPickerStepComponent {
    return TestBed.createComponent(ItemPickerStepComponent).componentInstance;
  }

  beforeEach(() => setup(false));

  describe('con ?import_run&table', () => {
    it('carga las 28 líneas emparejadas como ítems con su producto, cantidad y costo', () => {
      create();

      expect(api.lines).toHaveBeenCalledOnceWith(HANDOFF);
      const items = wizard.items();
      expect(items.length).toBe(28);
      expect(items[0]).toEqual(
        jasmine.objectContaining<WizardItem>({
          product_id: 100,
          product_variant_id: 900,
          product_name: 'Producto 1',
          product_sku: 'SKU-1',
          dispatched_quantity: 1,
          ordered_quantity: 1,
          unit_price: 1000,
        }),
      );
      // Without cost it looks up the catalog product, like the Excel load; a
      // product the catalog does not return leaves it at 0. The lines with cost
      // are asked after, for their serial mark and image.
      const searched = products.searchProducts.calls.allArgs();
      expect(searched[0]).toEqual([jasmine.objectContaining({ search: 'SKU-28' }), 1, 8]);
      expect(searched.length).toBe(28);
      expect(items[27]).toEqual(jasmine.objectContaining<WizardItem>({ product_id: 127, unit_price: 0 }));
      expect(toast.success).toHaveBeenCalledWith('28 líneas de la importación cargadas');
    });

    it('sin costo, un traslado toma el precio del catálogo del mismo producto, como la carga de Excel de hoy', () => {
      wizard.setDirection('outbound');
      wizard.setSubtype('transfer_out');
      products.searchProducts.and.returnValue(
        of({
          products: [
            { id: 999, sku: 'SKU-28', name: 'Otro', final_price: 1 },
            { id: 127, sku: 'SKU-28', name: 'Producto 28', final_price: 4500, price: 4000 },
          ],
        }),
      );
      create();

      expect(wizard.items()[27]).toEqual(jasmine.objectContaining<WizardItem>({ product_id: 127, unit_price: 4500 }));
      // The lines with cost keep theirs.
      expect(wizard.items()[1].unit_price).toBe(1001);
    });

    it('sin costo, una recepción de compra toma el costo del catálogo, nunca el precio de venta ni el costo base en una variante', () => {
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 1, sku: 'A', name: 'Con costo', quantity: 1 },
            { product_id: 2, product_variant_id: 20, sku: 'B-M', name: 'Variante', quantity: 1 },
            { product_id: 3, sku: 'C', name: 'Sin costo', quantity: 1 },
          ],
          unmatched: [],
        }),
      );
      products.searchProducts.and.callFake(({ search }: { search: string }) => {
        const catalog: Record<string, unknown> = {
          A: { id: 1, final_price: 4500, cost: 3000, requires_serial_numbers: true },
          // The search never brings `product_variants`: 5000 is the base cost.
          'B-M': { id: 2, final_price: 9000, cost: 5000, requires_serial_numbers: true },
          C: { id: 3, final_price: 700 },
        };
        return of({ products: [catalog[search]] });
      });
      const step = create();

      expect(wizard.items().map((i) => [i.unit_price, i.requires_serial_numbers])).toEqual([
        [3000, true],
        [0, true],
        [0, false],
      ]);
      expect(step.importLinesNotices()).toEqual([
        {
          kind: 'unpriced',
          title: '2 líneas sin costo',
          hint: DOCUMENT_LINES_COPY.unpricedReceiptHint,
          labels: ['Variante (B-M)', 'Sin costo'],
          keys: ['2:20', '3:'],
        },
      ]);
    });

    it('un costo con más decimales de los que acepta el servidor entra en centavos (=4000/1,19)', () => {
      const pending = new Subject<ImportDocumentLines>();
      api.lines.and.returnValue(pending);
      const step = create();
      step.addProduct({ id: '7', name: 'Tornillo', price: 900, product_variants: [] } as unknown as Product);
      pending.next({
        lines: [
          { product_id: 5, sku: 'CAB', name: 'Cable', quantity: 2, unit_cost: 3361.34453781513 },
          { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 1, unit_cost: 840.336134453782 },
        ],
        unmatched: [],
      });
      pending.complete();

      expect(wizard.items().map((i) => [i.product_id, i.unit_price])).toEqual([
        [7, 840.34],
        [5, 3361.34],
      ]);
      expect(step.importLinesNotices()).toEqual([]);
    });

    it('un costo 0 en el archivo no toma el precio del catálogo ni borra el de un ítem', () => {
      const pending = new Subject<ImportDocumentLines>();
      api.lines.and.returnValue(pending);
      const step = create();
      step.addProduct({ id: '7', name: 'Tornillo', price: 900, product_variants: [] } as unknown as Product);
      products.searchProducts.and.returnValue(of({ products: [{ id: 8, final_price: 700, cost: 500 }] }));
      pending.next({
        lines: [
          { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 1, unit_cost: 0 },
          { product_id: 8, sku: 'T-8', name: 'Obsequio', quantity: 1, unit_cost: 0 },
        ],
        unmatched: [],
      });
      pending.complete();

      expect(wizard.items().map((i) => i.unit_price)).toEqual([900, 0]);
      expect(step.importLinesNotices()[0].labels).toEqual(['Obsequio']);
    });

    it('en una devolución, una variante sin costo no toma el precio del producto base: queda en 0 y lo dice', () => {
      wizard.setSubtype('customer_return');
      api.lines.and.returnValue(
        of({
          lines: [{ product_id: 2, product_variant_id: 20, sku: 'CAM-XL', name: 'Camisa', quantity: 1 }],
          unmatched: [],
        }),
      );
      products.searchProducts.and.returnValue(of({ products: [{ id: 2, final_price: 45000, cost: 20000 }] }));
      const step = create();

      expect(wizard.items()[0].unit_price).toBe(0);
      expect(step.importLinesNotices()[0]).toEqual(
        jasmine.objectContaining({ kind: 'unpriced', labels: ['Camisa (CAM-XL)'] }),
      );
    });

    it('si el catálogo no responde, lo dice: no es lo mismo que un producto sin costo', () => {
      products.searchProducts.and.returnValue(throwError(() => new HttpErrorResponse({ status: 429 })));
      create();

      expect(wizard.items().length).toBe(28);
      expect(toast.warning.calls.allArgs().flat().sort()).toEqual(
        [DOCUMENT_LINES_COPY.lookupError(1), serialsUnknown(28)].sort(),
      );
      // The value, then one try for the marks: a throttled catalog is not insisted on.
      expect(products.searchProducts).toHaveBeenCalledTimes(2);
    });

    it('las marcas llegan sin frenar las líneas, y también si la persona ya pasó de paso (u5-28)', () => {
      const search = new Subject<{ products: unknown[] }>();
      products.searchProducts.and.returnValue(search);
      api.lines.and.returnValue(
        of({ lines: [{ product_id: 1, sku: 'CEL', name: 'Celular', quantity: 1, unit_cost: 700 }], unmatched: [] }),
      );
      const fixture = TestBed.createComponent(ItemPickerStepComponent);
      expect(wizard.items().length).toBe(1);
      expect(fixture.componentInstance.importLinesLoading()).toBeFalse();

      fixture.destroy();
      search.next({ products: [{ id: 1, requires_serial_numbers: true }] });
      expect(wizard.items()[0].requires_serial_numbers).toBeTrue();
    });

    it('una importación enorme no agota las consultas del panel: pregunta por 150 productos y lo dice (u5-28)', () => {
      api.lines.and.returnValue(
        of({
          lines: Array.from({ length: 200 }, (_, i) => ({
            product_id: i + 1,
            sku: `S-${i}`,
            name: null,
            quantity: 1,
            unit_cost: 10,
          })),
          unmatched: [],
        }),
      );
      create();

      expect(wizard.items().length).toBe(200);
      expect(products.searchProducts).toHaveBeenCalledTimes(150);
      expect(toast.warning).toHaveBeenCalledOnceWith(serialsUnknown(200));
    });

    describe('productos sin su marca de seriales (u5-26)', () => {
      const line = (product_id: number, sku: string | null, name: string | null): ImportDocumentLine => ({
        product_id, sku, name, quantity: 1, unit_cost: 10,
      });
      /** Answers with the product whose code is the id in the search («S-7», «Cable 7»). */
      const answers = ({ search }: { search: string }) =>
        of({ products: [{ id: Number(search.replace(/\D/g, '')), requires_serial_numbers: true }] });
      const searched = () => products.searchProducts.calls.allArgs().map(([q]) => (q as { search: string }).search);

      it('una línea sin SKU cuyo producto no viene en la búsqueda cuenta en el aviso', () => {
        api.lines.and.returnValue(of({ lines: [line(1, 'S-1', 'Celular'), line(2, null, 'Cable')], unmatched: [] }));
        products.searchProducts.and.callFake((q: { search: string }) =>
          q.search === 'Cable' ? of({ products: [{ id: 999 }] }) : answers(q),
        );
        create();

        expect(wizard.items().map((i) => i.requires_serial_numbers)).toEqual([true, false]);
        expect(toast.warning).toHaveBeenCalledOnceWith(serialsUnknown(1));
      });

      it('si falla la primera petición, al volver al paso se piden las que faltan', () => {
        api.lines.and.returnValue(of({ lines: [line(1, 'S-1', null), line(2, 'S-2', null)], unmatched: [] }));
        products.searchProducts.and.callFake((q: { search: string }) =>
          q.search === 'S-1' ? answers(q) : throwError(() => new HttpErrorResponse({ status: 429 })),
        );
        create();
        expect(toast.warning).toHaveBeenCalledOnceWith(serialsUnknown(1));

        toast.warning.calls.reset();
        products.searchProducts.calls.reset();
        products.searchProducts.and.callFake(answers);
        create();
        expect(searched()).toEqual(['S-2']);
        expect(wizard.items().map((i) => i.requires_serial_numbers)).toEqual([true, true]);
        expect(toast.warning).not.toHaveBeenCalled();
        products.searchProducts.calls.reset();
        create();
        expect(searched()).toEqual([]);
      });

      it('con más de 150 productos, al volver se piden los otros 50, sin repetir los ya marcados', () => {
        api.lines.and.returnValue(
          of({ lines: Array.from({ length: 200 }, (_, i) => line(i + 1, `S-${i + 1}`, null)), unmatched: [] }),
        );
        products.searchProducts.and.callFake(answers);
        create();
        expect(toast.warning).toHaveBeenCalledOnceWith(serialsUnknown(50));

        products.searchProducts.calls.reset();
        create();
        expect(searched()).toEqual(Array.from({ length: 50 }, (_, i) => `S-${i + 151}`));
        expect(wizard.items().every((i) => i.requires_serial_numbers)).toBeTrue();
        expect(toast.warning).toHaveBeenCalledTimes(1);
      });

      it('la consulta de una importación que se dejó no frena la de la siguiente', () => {
        const slow = new Subject<{ products: unknown[] }>();
        products.searchProducts.and.returnValue(slow);
        api.lines.and.returnValue(of({ lines: [line(1, 'S-1', null)], unmatched: [] }));
        create();
        wizard.reset();
        wizard.setDirection('inbound');
        wizard.setSubtype('purchase_receipt');
        products.searchProducts.calls.reset();
        products.searchProducts.and.callFake(answers);
        api.lines.and.returnValue(of({ lines: [line(2, 'S-2', null)], unmatched: [] }));
        queryParams = { import_run: PUBLIC_ID, table: '43' };
        create();
        expect(searched()).toEqual(['S-2']);
        expect(wizard.items().map((i) => i.requires_serial_numbers)).toEqual([true]);
        slow.next({ products: [{ id: 1, requires_serial_numbers: true }] });
        expect(wizard.items().map((i) => i.product_id)).toEqual([2]);
      });

      it('volver al paso mientras se consultan no las pide dos veces', () => {
        const search = new Subject<{ products: unknown[] }>();
        products.searchProducts.and.returnValue(search);
        api.lines.and.returnValue(of({ lines: [line(1, 'S-1', null)], unmatched: [] }));
        create();
        create();
        expect(products.searchProducts).toHaveBeenCalledTimes(1);
      });
    });

    it('una línea sin precio ni SKU en un traslado queda en 0 y lo dice, hablando de precio (u5-50)', () => {
      wizard.setDirection('outbound');
      wizard.setSubtype('transfer_out');
      api.lines.and.returnValue(
        of({ lines: [{ product_id: 3, sku: null, name: 'Sin código', quantity: 1 }], unmatched: [] }),
      );
      const step = create();

      // Its value is not looked up without a code; only its «S/N» mark, by name.
      expect(products.searchProducts).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledOnceWith(serialsUnknown(1));
      expect(step.importLinesNotices()).toEqual([
        {
          kind: 'unpriced',
          title: '1 línea sin precio',
          hint: 'El archivo no trae su precio, o lo trae en 0: la remisión queda sin el valor de estas líneas.',
          labels: ['Sin código'],
          keys: ['3:'],
        },
      ]);
      step.removeItem(0);
      expect(step.importLinesNotices()).toEqual([]);
    });

    it('busca los productos sin costo de a pocos, no todos a la vez', () => {
      const searches: Subject<{ products: never[] }>[] = [];
      products.searchProducts.and.callFake(() => {
        const search = new Subject<{ products: never[] }>();
        searches.push(search);
        return search;
      });
      api.lines.and.returnValue(
        of({
          lines: Array.from({ length: 20 }, (_, i) => ({ product_id: i + 1, sku: `S-${i}`, name: null, quantity: 1 })),
          unmatched: [],
        }),
      );
      create();
      expect(searches.length).toBe(6);

      for (let i = 0; i < 20; i++) {
        searches[i].next({ products: [] });
        searches[i].complete();
      }
      expect(wizard.items().length).toBe(20);
    });

    it('un ítem agregado a mano mientras cargaban se suma a la línea del mismo producto', () => {
      const pending = new Subject<ImportDocumentLines>();
      api.lines.and.returnValue(pending);
      const step = create();
      step.addProduct({ id: '7', name: 'Tornillo', price: 900, product_variants: [] } as unknown as Product);
      step.addProduct({ id: '8', name: 'Tuerca', price: 50, product_variants: [] } as unknown as Product);
      pending.next({
        lines: [
          { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 10, unit_cost: 1000 },
          { product_id: 8, sku: null, name: 'Tuerca', quantity: 4 },
        ],
        unmatched: [],
      });
      pending.complete();

      expect(wizard.items().map((i) => [i.product_id, i.dispatched_quantity, i.unit_price])).toEqual([
        [7, 11, 1000],
        [8, 5, 50],
      ]);
      expect(toast.success).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.loaded(2, 2));
    });

    it('salir antes de que carguen no las pierde: al volver entran junto a los ítems a mano', () => {
      const pending = new Subject<ImportDocumentLines>();
      api.lines.and.returnValue(pending);
      const fixture = TestBed.createComponent(ItemPickerStepComponent);
      fixture.componentInstance.addProduct({ id: '7', name: 'A mano', price: 1, product_variants: [] } as unknown as Product);
      fixture.destroy();
      expect(api.handedOff).not.toHaveBeenCalled();

      api.lines.and.returnValue(of(importView()));
      create();
      expect(wizard.items().length).toBe(29);
      expect(api.handedOff).toHaveBeenCalledTimes(1);
    });

    it('avisa de las cantidades decimales hasta que la persona las ajusta', () => {
      api.lines.and.returnValue(
        of({ lines: [{ product_id: 5, sku: 'CAB', name: 'Cable', quantity: 2.5, unit_cost: 900 }], unmatched: [] }),
      );
      const step = create();
      expect(step.importLinesNotices()).toEqual([
        {
          kind: 'fraction',
          title: '1 línea con cantidad decimal',
          hint: DOCUMENT_LINES_COPY.fractionHint,
          labels: ['Cable: 2,5'],
          keys: ['5:'],
        },
      ]);

      step.onQtyChange(0, 3);
      expect(step.importLinesNotices()).toEqual([]);
      expect(create().importLinesNotices()).toEqual([]);
    });

    it('las líneas repetidas del mismo producto se suman en un ítem, al costo ponderado', () => {
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 7, product_variant_id: 70, sku: 'T-7', name: 'Tornillo', quantity: 2, unit_cost: 1000 },
            { product_id: 8, sku: 'T-8', name: 'Tuerca', quantity: 1, unit_cost: 50 },
            { product_id: 7, product_variant_id: 70, sku: 'T-7', name: 'Tornillo', quantity: 1, unit_cost: 1300 },
          ],
          unmatched: [],
        }),
      );
      create();

      expect(wizard.items().map((i) => [i.product_id, i.product_variant_id, i.dispatched_quantity, i.unit_price])).toEqual([
        [7, 70, 3, 1100],
        [8, undefined, 1, 50],
      ]);
      expect(toast.success).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.loaded(3, 1));
      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);
    });

    const shown = (step: ItemPickerStepComponent): [string, string[]][] =>
      step.importLinesNotices().map((n) => [n.title, n.labels]);

    describe('repetidas con y sin costo (u5-28)', () => {
      const MIXED: ImportDocumentLine[] = [
        { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 1, unit_cost: 1000 },
        { product_id: 7, sku: 'T-7', name: 'Tornillo', quantity: 99 },
      ];
      const NOTICE: [string, string[]] = [
        '1 producto con unidades sin costo',
        ['Tornillo: 99 unidades venían sin costo'],
      ];

      it('1 a $1.000 y 99 sin costo: dice el producto y las 99, también al volver al paso', () => {
        api.lines.and.returnValue(of({ lines: MIXED, unmatched: [] }));
        const step = create();

        expect(wizard.items().map((i) => [i.dispatched_quantity, i.unit_price])).toEqual([[100, 1000]]);
        expect(shown(step)).toEqual([NOTICE]);
        const again = create();
        expect(shown(again)).toEqual([NOTICE]);
        again.dismissImportLinesNotice(again.importLinesNotices()[0]);
        expect(shown(create())).toEqual([]);
      });

      it('quitar el ítem se lleva su aviso: agregarlo a mano con el mismo valor no avisa (u5-26)', () => {
        api.lines.and.returnValue(of({ lines: MIXED, unmatched: [] }));
        const step = create();
        expect(shown(step)).toEqual([NOTICE]);
        const [item] = wizard.items();

        step.removeItem(0);
        wizard.addItem(item);
        expect(shown(step)).toEqual([]);
      });

      it('en una remisión de salida habla del valor, no del costo (u5-26)', () => {
        wizard.setDirection('outbound');
        wizard.setSubtype('transfer_out');
        api.lines.and.returnValue(of({ lines: MIXED, unmatched: [] }));
        const step = create();

        expect(shown(step)).toEqual([
          ['1 producto con unidades sin valor', ['Tornillo: 99 unidades venían sin valor']],
        ]);
        expect(step.importLinesNotices()[0].hint).toContain('El valor que ves');
        expect(step.importLinesNotices()[0].hint).not.toContain('costo');
      });

      it('todas sin costo: como antes, con el costo del catálogo y sin aviso', () => {
        api.lines.and.returnValue(
          of({ lines: MIXED.map(({ unit_cost, ...line }) => line), unmatched: [] }),
        );
        products.searchProducts.and.returnValue(of({ products: [{ id: 7, cost: 800 }] }));
        const step = create();

        expect(wizard.items().map((i) => [i.dispatched_quantity, i.unit_price])).toEqual([[100, 800]]);
        expect(shown(step)).toEqual([]);
      });

      it('una línea sin costo que se suma a un ítem agregado a mano con valor también lo dice', () => {
        const pending = new Subject<ImportDocumentLines>();
        api.lines.and.returnValue(pending);
        const step = create();
        step.addProduct({ id: '8', name: 'Tuerca', price: 50, product_variants: [] } as unknown as Product);
        pending.next({ lines: [{ product_id: 8, sku: null, name: 'Tuerca', quantity: 4 }], unmatched: [] });
        pending.complete();

        expect(shown(step)).toEqual([
          ['1 producto con unidades sin costo', ['Tuerca: 4 unidades venían sin costo']],
        ]);
      });
    });

    it('una línea con costo conserva la marca de seriales y la imagen del producto, y su costo (u5-28)', () => {
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 1, sku: 'CEL', name: 'Celular', quantity: 1, unit_cost: 700 },
            { product_id: 2, product_variant_id: 20, sku: 'TAB-M', name: 'Tableta', quantity: 1, unit_cost: 0 },
            { product_id: 3, sku: null, name: 'Cable', quantity: 1, unit_cost: 5 },
          ],
          unmatched: [],
        }),
      );
      products.searchProducts.and.callFake(({ search }: { search: string }) => {
        const catalog: Record<string, unknown> = {
          CEL: { id: 1, cost: 9, final_price: 9, requires_serial_numbers: true, image_url: 'cel.webp' },
          'TAB-M': { id: 2, cost: 9, final_price: 9, requires_serial_numbers: true, image: 'tab.webp' },
          Cable: { id: 3, cost: 9, final_price: 9, requires_serial_numbers: false },
        };
        return of({ products: [catalog[search]] });
      });
      create();

      expect(
        wizard.items().map((i) => [i.unit_price, i.requires_serial_numbers, i.product_image_url || null]),
      ).toEqual([
        [700, true, 'cel.webp'],
        [0, true, 'tab.webp'],
        [5, false, null],
      ]);
    });

    it('cerrar un aviso no oculta el de una línea que llega después (u5-28)', () => {
      api.lines.and.returnValue(
        of({
          lines: [
            { product_id: 5, sku: 'CAB', name: 'Cable', quantity: 2.5, unit_cost: 900 },
            { product_id: 6, sku: 'TUB', name: 'Tubo', quantity: 1, unit_cost: 900 },
          ],
          unmatched: [],
        }),
      );
      const step = create();
      step.dismissImportLinesNotice(step.importLinesNotices()[0]);
      expect(shown(step)).toEqual([]);

      step.onQtyChange(1, 1.5);
      expect(shown(step)).toEqual([['1 línea con cantidad decimal', ['Tubo: 1,5']]]);
    });

    it('otra importación en la misma remisión vuelve a avisar, aunque se haya cerrado el aviso (u5-28)', () => {
      const step = create();
      for (const notice of step.importLinesNotices()) step.dismissImportLinesNotice(notice);
      expect(shown(step)).toEqual([]);

      queryParams = { import_run: PUBLIC_ID, table: '43' };
      api.lines.and.returnValue(of({ lines: [], unmatched: [{ row_ref: 'S1!A30', label: 'REF-1' }] }));
      expect(shown(create())).toEqual([['1 línea sin producto', ['REF-1']]]);
    });

    it('muestra «2 líneas sin producto» con su etiqueta', () => {
      const step = create();

      const [notice] = step.importLinesNotices();
      expect(notice?.title).toBe('2 líneas sin producto');
      expect(notice?.labels).toEqual(['Tornillo sin catálogo', 'REF-999']);
      expect(step.importLinesLoading()).toBeFalse();
      // Not «por vincular»: the server gives no quantity for them.
      expect(step.pendingLinks()).toEqual([]);
    });

    it('al tomarlas cierra la importación (handed-off) sin marcar los ítems como de IA', () => {
      create();

      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);
      expect(wizard.aiPrefilled()).toBeFalse();
      expect(wizard.excelUploads()).toEqual([]);
      // The dispatch-notes list owns the URL; the step leaves it while it works.
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('volver al paso con los ítems ya cargados no los repite: el aviso y el cierre otra vez', () => {
      products.searchProducts.and.returnValue(of({ products: importView().lines.map((l) => ({ id: l.product_id })) }));
      create();
      api.handedOff.calls.reset();
      products.searchProducts.calls.reset();
      const again = create();

      expect(api.lines).toHaveBeenCalledTimes(2);
      expect(wizard.items().length).toBe(28);
      expect(again.importLinesNotices()[0]?.title).toBe('2 líneas sin producto');
      expect(products.searchProducts).not.toHaveBeenCalled();
      // Idempotent on the server: retries a close that failed the first time.
      expect(api.handedOff).toHaveBeenCalledOnceWith(HANDOFF);
    });

    it('volver al paso no repite un aviso que la persona ya cerró', () => {
      const step = create();
      step.dismissImportLinesNotice(step.importLinesNotices()[0]);
      const again = create();

      expect(again.importLinesNotices().map((n) => n.kind)).toEqual(['unpriced']);
      // Another type loads them again, with all its notices.
      wizard.setSubtype('customer_return');
      expect(create().importLinesNotices().map((n) => n.kind)).toEqual(['unmatched', 'unpriced']);
    });

    for (const status of [0, 503]) {
      it(`un fallo pasajero al leer (${status}) conserva la URL: volver al paso las trae`, () => {
        api.lines.and.returnValue(throwError(() => new HttpErrorResponse({ status })));
        const step = create();
        expect(toast.error).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.readRetryStep);
        expect(router.navigate).not.toHaveBeenCalled();
        expect(step.importLinesLoading()).toBeFalse();

        api.lines.and.returnValue(of(importView()));
        create();
        expect(wizard.items().length).toBe(28);
      });
    }

    it('cambiar el tipo vacía los ítems y las vuelve a traer', () => {
      create();
      wizard.setSubtype('customer_return');
      expect(wizard.items()).toEqual([]);
      create();

      expect(wizard.items().length).toBe(28);
    });

    it('funciona en un traslado (todo tipo con «Ítems y bodega»)', () => {
      wizard.setDirection('outbound');
      wizard.setSubtype('transfer_out');
      create();

      expect(wizard.items().length).toBe(28);
    });

    it('si el servidor no entrega las líneas: error con su mensaje, quita los parámetros y no cierra', () => {
      api.lines.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 404, error: { message: 'No encontramos esta importación.' } })),
      );
      const step = create();

      expect(toast.error).toHaveBeenCalledWith('No encontramos esta importación.');
      expect(wizard.items()).toEqual([]);
      expect(api.handedOff).not.toHaveBeenCalled();
      expect(step.importLinesLoading()).toBeFalse();
      expect(router.navigate).toHaveBeenCalledOnceWith([], jasmine.objectContaining({
        queryParams: { import_run: null, table: null },
      }));
    });

    it('si el cierre falla, los ítems quedan y avisa', async () => {
      api.handedOff.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 409, error: { message: 'Todavía se está leyendo esta tabla.' } })),
      );
      create();
      await Promise.resolve();

      expect(wizard.items().length).toBe(28);
      expect(toast.warning).toHaveBeenCalledWith(
        `${DOCUMENT_LINES_COPY.handOffError} Todavía se está leyendo esta tabla.`,
      );
    });

    it('una importación sin líneas avisa y no la cierra', () => {
      api.lines.and.returnValue(of({ lines: [], unmatched: [] }));
      create();

      expect(toast.warning).toHaveBeenCalledWith(DOCUMENT_LINES_COPY.empty);
      expect(api.handedOff).not.toHaveBeenCalled();
    });
  });

  describe('sin ?import_run (igual que hoy, D4)', () => {
    it('no pide líneas ni toca los ítems', () => {
      queryParams = {};
      const step = create();

      expect(api.lines).not.toHaveBeenCalled();
      expect(api.handedOff).not.toHaveBeenCalled();
      expect(wizard.items()).toEqual([]);
      expect(step.importLinesNotices()).toEqual([]);
      expect(step.importLinesLoading()).toBeFalse();
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('parámetros mal formados se ignoran', () => {
      queryParams = { import_run: PUBLIC_ID, table: '' };
      create();

      expect(api.lines).not.toHaveBeenCalled();
    });
  });
});

describe('ItemPickerStepComponent — aviso en pantalla (u5-20)', () => {
  beforeEach(() => setup(true));

  function render() {
    const fixture = TestBed.createComponent(ItemPickerStepComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('muestra «2 líneas sin producto» con sus etiquetas junto a los 28 ítems; «Cerrar aviso» lo quita', async () => {
    const fixture = render();
    const host: HTMLElement = fixture.nativeElement;

    expect(host.textContent).toContain('2 líneas sin producto');
    expect(host.textContent).toContain(DOCUMENT_LINES_COPY.unmatchedHint);
    const labels = Array.from(host.querySelectorAll('app-alert-banner [role="alert"] li')).map((li) =>
      li.textContent?.trim(),
    );
    // The two notices: without product, and the line that entered at 0.
    expect(labels).toEqual(['Tornillo sin catálogo', 'REF-999', 'Producto 28']);
    expect(host.textContent).toContain('Producto 28');

    const dismiss = Array.from(host.querySelectorAll<HTMLButtonElement>('app-alert-banner button')).find(
      (button) => button.textContent?.trim() === DOCUMENT_LINES_COPY.dismiss,
    );
    dismiss!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.textContent).not.toContain('2 líneas sin producto');
    expect(host.textContent).toContain('Producto 28');
  });

  it('sin ?import_run no hay aviso ni carga', () => {
    queryParams = {};
    const fixture = render();
    const host: HTMLElement = fixture.nativeElement;

    expect(host.textContent).not.toContain('sin producto');
    expect(host.textContent).not.toContain(DOCUMENT_LINES_COPY.loading);
    expect(api.lines).not.toHaveBeenCalled();
  });
});

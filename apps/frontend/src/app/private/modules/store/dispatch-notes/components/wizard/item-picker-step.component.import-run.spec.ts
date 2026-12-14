import { NO_ERRORS_SCHEMA, Pipe, PipeTransform, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { of, throwError } from 'rxjs';

import { ItemPickerStepComponent } from './item-picker-step.component';
import { DispatchNoteWizardService, WizardItem } from '../../services/dispatch-note-wizard.service';
import { PosProductService } from '../../../pos/services/pos-product.service';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import { IconComponent, ToastService } from '../../../../../../shared/components';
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
 * components ignored (only `app-icon` and a plain `currency` pipe).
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
      ? { set: { imports: [IconComponent, PlainCurrencyPipe], schemas: [NO_ERRORS_SCHEMA] } }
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
      // Without cost the line enters at 0, as an unpriced scan line does today.
      expect(items[27]).toEqual(jasmine.objectContaining<WizardItem>({ product_id: 127, unit_price: 0 }));
      expect(products.searchProducts).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith('28 líneas de la importación cargadas');
    });

    it('muestra «2 líneas sin producto» con su etiqueta', () => {
      const step = create();

      const notice = step.importLinesNotice();
      expect(notice.length).toBe(1);
      expect(notice[0].title).toBe('2 líneas sin producto');
      expect(notice[0].labels).toEqual(['Tornillo sin catálogo', 'REF-999']);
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

    it('volver al paso con los ítems ya cargados no los repite: solo el aviso', () => {
      create();
      api.handedOff.calls.reset();
      create();

      expect(api.lines).toHaveBeenCalledTimes(2);
      expect(wizard.items().length).toBe(28);
      expect(api.handedOff).not.toHaveBeenCalled();
    });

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
      expect(step.importLinesNotice()).toEqual([]);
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
    const labels = Array.from(host.querySelectorAll('[role="status"] li')).map((li) => li.textContent?.trim());
    expect(labels).toEqual(['Tornillo sin catálogo', 'REF-999']);
    expect(host.textContent).toContain('Producto 28');

    host.querySelector<HTMLButtonElement>('button[aria-label="Cerrar aviso"]')!.click();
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

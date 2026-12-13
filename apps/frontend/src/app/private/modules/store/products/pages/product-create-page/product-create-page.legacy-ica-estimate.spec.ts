import { signal } from '@angular/core';
import { FormControl, FormGroup } from '@angular/forms';

import {
  ProductCreatePageComponent,
  computeHiddenTaxAssignments,
  legacyTaxChipLabel,
} from './product-create-page.component';

/**
 * H18 · C3 (D6) — ICA legada en el estimador de precio.
 *
 * Como dueño de tienda en Productos → Editar producto, quiero que un producto que ya tenía
 * una ICA asignada (hoy «ICA (ya no se ofrece; se sigue cobrando hasta que lo quites)») muestre el mismo precio final que se cobra,
 * para que el precio que veo coincida con el del POS y la factura.
 *
 * El backend (`TaxesService.calculateProductTaxes`) suma todas las tarifas de todas las
 * categorías asignadas, ICA legada incluida; el estimador debe sumarla igual aunque el
 * listado de impuestos de venta ya no la traiga.
 */
describe('ProductCreatePageComponent · ICA legada en el estimador (C3)', () => {
  type Page = {
    priceWithTax: number;
    patchLegacyTaxCategories(assignments: unknown[]): void;
  };

  const build = (taxIds: number[], basePrice: number) => {
    const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
    Object.assign(page, {
      productForm: new FormGroup({
        base_price: new FormControl(basePrice),
        tax_category_ids: new FormControl(taxIds),
      }),
      allTaxCategories: [
        { id: 1, name: 'IVA 19%', tax_type: 'iva', tax_rates: [{ rate: 19 }] },
      ],
      legacyTaxCategories: signal({}),
      taxInclusiveMap: signal<Record<number, boolean>>({}),
      ivaTaxCategoryIdSet: () => new Set<number>(),
      isVatBlocked: () => false,
    });
    return page as unknown as Page;
  };

  const legacyIcaAssignment = {
    tax_category_id: 5,
    is_inclusive: false,
    tax_categories: {
      name: 'ICA Bogotá',
      tax_type: 'ica',
      tax_rates: [{ rate: '0.0100' }],
    },
  };

  it('suma la tarifa de la ICA legada asignada, igual que el backend', () => {
    const page = build([1, 5], 1000);
    page.patchLegacyTaxCategories([
      { tax_category_id: 1, tax_categories: { name: 'IVA 19%', tax_type: 'iva' } },
      legacyIcaAssignment,
    ]);

    // 1000 + 19 % + 1 % (ambos agregados) = 1200
    expect(page.priceWithTax).toBeCloseTo(1200, 6);
  });

  it('una ICA quitada del producto ya no suma', () => {
    const page = build([1], 1000);
    page.patchLegacyTaxCategories([legacyIcaAssignment]);

    expect(page.priceWithTax).toBeCloseTo(1190, 6);
  });

  // The page template renders `hiddenTaxAssignments()[i].label` (data-testid
  // "hidden-tax-chip") and that label is exactly `legacyTaxChipLabel(...)`.
  // A full TestBed render is not reasonable here: the component injects ~26
  // services and its template pulls the whole product form, so the chip text is
  // asserted through the public label function the chip is built from.
  it('H11/H19: el chip de la ICA legada avisa que se sigue cobrando hasta que se quite', () => {
    expect(legacyTaxChipLabel({ name: 'ICA Bogotá', tax_type: 'ica' })).toBe(
      'ICA (ya no se ofrece; se sigue cobrando hasta que lo quites)',
    );
    expect(legacyTaxChipLabel({ name: 'Otro', tax_type: 'other' })).toBe(
      'Otro (ya no se ofrece; se sigue cobrando hasta que lo quites)',
    );
  });

  describe('computeHiddenTaxAssignments (H12: categorías no cargaron)', () => {
    const meta = {
      7: { name: 'ICA Bogotá', tax_type: 'ica' },
      1: { name: 'IVA 19%', tax_type: 'vat' },
    };

    it('cargadas: muestra solo lo asignado que el listado no trae', () => {
      expect(
        computeHiddenTaxAssignments([1, 7], new Set([1]), meta, 'loaded'),
      ).toEqual([{ id: 7, label: legacyTaxChipLabel(meta[7]) }]);
    });

    it('falló la carga: el chip de ICA legada sale de la asignación propia del producto', () => {
      expect(
        computeHiddenTaxAssignments([1, 7], new Set(), meta, 'failed'),
      ).toEqual([{ id: 7, label: legacyTaxChipLabel(meta[7]) }]);
    });

    it('pendiente: no muestra nada', () => {
      expect(computeHiddenTaxAssignments([7], new Set(), meta, 'pending')).toEqual([]);
    });
  });
});

import { signal } from '@angular/core';

import { ProductCreatePageComponent } from './product-create-page.component';
import { ComboItemRow } from '../../components/combo-items-editor/combo-items-editor.component';

/**
 * QUI-432 — Como dueño de una tienda en Editar producto, quiero armar los
 * productos de un combo en el formulario fuera de restaurante, y que en
 * restaurante un combo sin receta se siga guardando como antes (sus productos
 * se arman en Recetas).
 *
 * Se prueba la regla real de la página sin montar el componente.
 */
interface ComboRules {
  usesComboEditor(formValue: { is_combo?: boolean; is_ingredient?: boolean }): boolean;
  comboItemsPayload(formValue: { is_combo?: boolean; is_ingredient?: boolean }): {
    combo_items?: Array<{ product_id: number; quantity: number }>;
  };
  isUntouchedLegacyCombo(): boolean;
  syncComboInventoryTracking(isCombo: boolean): void;
}

describe('ProductCreatePageComponent · combos (QUI-432)', () => {
  const build = (opts: {
    restaurant: boolean;
    rows?: ComboItemRow[];
    comboDirty?: boolean;
  }): ComboRules => {
    const page = Object.create(ProductCreatePageComponent.prototype) as object;
    Object.assign(page, {
      isRestaurant: () => opts.restaurant,
      hasVariants: false,
      isEditMode: signal(true),
      comboItems: signal(opts.rows ?? []),
      comboItemsSnapshot: '[]',
      productForm: { get: () => ({ dirty: !!opts.comboDirty }) },
    });
    return page as unknown as ComboRules;
  };

  it('restaurant: a combo without recipe saves as before (no editor, no combo_items)', () => {
    const page = build({ restaurant: true });
    expect(page.usesComboEditor({ is_combo: true })).toBe(false);
    expect(page.comboItemsPayload({ is_combo: true })).toEqual({});
  });

  it('other industries: the editor applies and the changed components travel with the product', () => {
    const page = build({ restaurant: false, rows: [{ product_id: 201, quantity: 2 }] });
    expect(page.usesComboEditor({ is_combo: true })).toBe(true);
    expect(page.comboItemsPayload({ is_combo: true })).toEqual({
      combo_items: [{ product_id: 201, quantity: 2 }],
    });
  });

  it('an ingredient is never a combo', () => {
    expect(build({ restaurant: false }).usesComboEditor({ is_combo: true, is_ingredient: true })).toBe(false);
  });

  it('a combo stored without products saves another field as before until the user touches the combo', () => {
    expect(build({ restaurant: false }).isUntouchedLegacyCombo()).toBe(true);
    // Activated by the user in this session: products are required.
    expect(build({ restaurant: false, comboDirty: true }).isUntouchedLegacyCombo()).toBe(false);
    // Rows edited in this session: the usual combo rules apply.
    expect(
      build({ restaurant: false, rows: [{ product_id: null, quantity: 1 }] }).isUntouchedLegacyCombo(),
    ).toBe(false);
  });

  it('unchecking «combo» gives back the «Controlar inventario» it had (P3-3)', () => {
    let track = true;
    const page = Object.create(ProductCreatePageComponent.prototype) as ComboRules;
    Object.assign(page, {
      isRestaurant: () => false,
      trackInventoryBeforeCombo: null,
      productForm: {
        get: (name: string) =>
          name === 'is_combo'
            ? { dirty: true }
            : { get value() { return track; }, setValue: (v: boolean) => (track = v) },
      },
    });

    page.syncComboInventoryTracking(true);
    expect(track).toBe(false);
    page.syncComboInventoryTracking(false);
    expect(track).toBe(true);
  });
});

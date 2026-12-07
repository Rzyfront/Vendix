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
}

describe('ProductCreatePageComponent · combos (QUI-432)', () => {
  const build = (opts: { restaurant: boolean; rows?: ComboItemRow[] }): ComboRules => {
    const page = Object.create(ProductCreatePageComponent.prototype) as object;
    Object.assign(page, {
      isRestaurant: () => opts.restaurant,
      hasVariants: false,
      isEditMode: signal(true),
      comboItems: signal(opts.rows ?? []),
      comboItemsSnapshot: '[]',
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
});

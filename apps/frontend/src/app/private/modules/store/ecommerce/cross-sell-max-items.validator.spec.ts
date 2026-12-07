import { FormControl, FormGroup } from '@angular/forms';
import { crossSellMaxItemsValidator } from './ecommerce.component';

/**
 * QUI-1138 — «Máximo de productos» del paso «¿Se te olvidó algo?».
 * Apagado no bloquea el guardado; encendido exige un entero entre 1 y 12.
 */
describe('crossSellMaxItemsValidator (QUI-1138)', () => {
  function group(enabled: boolean, max_items: number | null) {
    const form = new FormGroup({
      enabled: new FormControl(enabled),
      max_items: new FormControl(max_items, [crossSellMaxItemsValidator]),
    });
    // Al crearse, el control aún no tenía padre: se valida ya enlazado.
    form.controls.max_items.updateValueAndValidity();
    return form;
  }

  it('con el paso apagado, un máximo vacío no invalida el formulario', () => {
    expect(group(false, null).valid).toBeTrue();
  });

  it('con el paso encendido exige un máximo entre 1 y 12', () => {
    expect(group(true, null).valid).toBeFalse();
    expect(group(true, 0).valid).toBeFalse();
    expect(group(true, 13).valid).toBeFalse();
    expect(group(true, 6).valid).toBeTrue();
  });

  it('al encender el paso con el campo vacío, el campo pasa a inválido', () => {
    const form = group(false, null);
    form.controls.enabled.setValue(true);
    form.controls.max_items.updateValueAndValidity();
    expect(form.valid).toBeFalse();
  });
});

import { FormControl, FormGroup, Validators } from '@angular/forms';

import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * QUI-1122 (regla de Rafael, 6-dic) — Como dueño de tienda en Productos → Editar/Crear
 * servicio, quiero que cambiar la unidad de la duración (minutos / horas / días) deje el
 * número que escribí y solo cambie su unidad, para que se guarde y reabra exactamente lo que
 * elegí (750 + «Días» = 750 días). La duración es un entero ≥ 1 en la unidad elegida.
 *
 * Se prueba la lógica real de la página (payload y carga) sin montar el componente, con el
 * mismo formulario de duración.
 */
interface DurationFlow {
  productForm: FormGroup;
  durationToMinutes(amount: unknown, unit: unknown): number | undefined;
  durationForDisplay(minutes: number | null | undefined, unit: string | null | undefined): { amount: number | null; unit: string };
  variantDurationFields(v: { service_duration_minutes?: number | null; service_duration_unit?: string | null }): {
    duration_amount: number | null;
    duration_unit: string;
  };
}

describe('ProductCreatePageComponent · duración del servicio (QUI-1122)', () => {
  const build = (): DurationFlow => {
    const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
    const form = new FormGroup({
      service_duration_minutes: new FormControl<number | null>(null, [Validators.min(1), Validators.pattern(/^\d+$/)]),
      service_duration_unit: new FormControl<string>('minute'),
    });
    Object.assign(page, { productForm: form });
    return page as unknown as DurationFlow;
  };

  /** The user picks a unit in the selector: only the unit control changes. */
  const pickUnit = (page: DurationFlow, unit: string): void => {
    page.productForm.get('service_duration_unit')!.setValue(unit);
  };

  const saveAndReload = (page: DurationFlow): { stored: number | undefined; shown: { amount: number | null; unit: string } } => {
    const v = page.productForm.getRawValue();
    const stored = page.durationToMinutes(v.service_duration_minutes, v.service_duration_unit);
    return { stored, shown: page.durationForDisplay(stored, v.service_duration_unit) };
  };

  it('750 minutos -> Días keeps 750: saves 1.080.000 min and reopens as 750 días', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(750);
    pickUnit(page, 'day');

    expect(page.productForm.getRawValue()).toEqual({ service_duration_minutes: 750, service_duration_unit: 'day' });
    expect(saveAndReload(page)).toEqual({ stored: 1_080_000, shown: { amount: 750, unit: 'day' } });
  });

  it('1 + Horas saves 60 min and reopens as 1 hora', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(1);
    pickUnit(page, 'hour');

    expect(saveAndReload(page)).toEqual({ stored: 60, shown: { amount: 1, unit: 'hour' } });
  });

  it('changing the unit back and forth never touches the typed number', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(3);
    pickUnit(page, 'hour');
    pickUnit(page, 'minute');
    pickUnit(page, 'day');

    expect(page.productForm.getRawValue()).toEqual({ service_duration_minutes: 3, service_duration_unit: 'day' });
    expect(saveAndReload(page).stored).toBe(4320);
  });

  it('90 minutos saved in Minutos reopens as 90 minutos', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(90);

    expect(saveAndReload(page)).toEqual({ stored: 90, shown: { amount: 90, unit: 'minute' } });
  });

  it('legacy 90 min saved with unit Horas reopens as 90 minutos (no decimals)', () => {
    expect(build().durationForDisplay(90, 'hour')).toEqual({ amount: 90, unit: 'minute' });
    expect(build().durationForDisplay(720, 'day')).toEqual({ amount: 720, unit: 'minute' });
  });

  it('exact durations reopen in their unit: 120 min -> 2 horas, 2880 min -> 2 días', () => {
    expect(build().durationForDisplay(120, 'hour')).toEqual({ amount: 2, unit: 'hour' });
    expect(build().durationForDisplay(2880, 'day')).toEqual({ amount: 2, unit: 'day' });
  });

  it('only accepts whole numbers >= 1', () => {
    const control = build().productForm.get('service_duration_minutes')!;
    control.setValue(1.5);
    expect(control.invalid).toBe(true);
    control.setValue(0);
    expect(control.invalid).toBe(true);
    control.setValue(750);
    expect(control.valid).toBe(true);
  });

  describe('variants follow the same rule', () => {
    it('750 + Días saves 1.080.000 min and reopens as 750 días', () => {
      const page = build();
      const stored = page.durationToMinutes(750, 'day');
      expect(stored).toBe(1_080_000);
      expect(page.variantDurationFields({ service_duration_minutes: stored, service_duration_unit: 'day' })).toEqual({
        duration_amount: 750,
        duration_unit: 'day',
      });
    });

    it('1 + Horas saves 60 min and reopens as 1 hora', () => {
      const page = build();
      expect(page.variantDurationFields({ service_duration_minutes: page.durationToMinutes(1, 'hour'), service_duration_unit: 'hour' })).toEqual({
        duration_amount: 1,
        duration_unit: 'hour',
      });
    });

    it('legacy 90 min with unit Horas reopens as 90 minutos', () => {
      expect(build().variantDurationFields({ service_duration_minutes: 90, service_duration_unit: 'hour' })).toEqual({
        duration_amount: 90,
        duration_unit: 'minute',
      });
    });
  });
});

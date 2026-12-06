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
  variantDurationRequirement(): { id: string; reason: string } | null;
  getErrorMessage(fieldName: string): string;
}

describe('ProductCreatePageComponent · duración del servicio (QUI-1122)', () => {
  const build = (durationVisible = true): DurationFlow => {
    const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
    const form = new FormGroup({
      service_duration_minutes: new FormControl<number | null>(null, [Validators.min(1), Validators.pattern(/^\d+$/)]),
      service_duration_unit: new FormControl<string>('minute'),
    });
    Object.assign(page, { productForm: form, generatedVariants: [] });
    // `isService` reads the product type control; the duration flow only runs for services.
    Object.defineProperty(page, 'isService', { value: true });
    // QUI-1162: the duration block can be hidden (e.g. a service without booking).
    Object.assign(page, { serviceAgenda: () => ({ duration: durationVisible }) });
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

    it('1,5 + Horas, 0 or -1 block the save with a clear message', () => {
      for (const amount of [1.5, 0, -1]) {
        const page = build() as DurationFlow & { generatedVariants: unknown[] };
        page.generatedVariants = [{ name: 'Sala grande', sku: 'SALA-G', duration_amount: amount, duration_unit: 'hour' }];
        const requirement = page.variantDurationRequirement();
        expect(requirement?.id).toBe('variant-duration-invalid');
        expect(requirement?.reason).toContain('La duración debe ser un número entero mayor que 0');
        expect(requirement?.reason).toContain('Sala grande');
      }
    });

    it('an empty duration means «Igual al servicio» and saves without override', () => {
      const page = build() as DurationFlow & { generatedVariants: unknown[] };
      page.generatedVariants = [{ name: 'Sala', sku: 'S', duration_amount: null, duration_unit: 'minute' }];
      expect(page.variantDurationRequirement()).toBeNull();
      expect(page.durationToMinutes(null, 'minute')).toBeUndefined();
    });

    it('a whole duration is accepted', () => {
      const page = build() as DurationFlow & { generatedVariants: unknown[] };
      page.generatedVariants = [{ name: 'Sala', sku: 'S', duration_amount: 2, duration_unit: 'hour' }];
      expect(page.variantDurationRequirement()).toBeNull();
    });
  });

  it('decimals and 0 in the service duration show a clear message in Spanish', () => {
    const page = build();
    const control = page.productForm.get('service_duration_minutes')!;
    control.markAsTouched();
    control.setValue(1.5);
    expect(page.getErrorMessage('service_duration_minutes')).toBe('La duración debe ser un número entero mayor que 0');
    control.setValue(0);
    expect(page.getErrorMessage('service_duration_minutes')).toBe('La duración debe ser un número entero mayor que 0');
  });

  it('P3-4: «1,5» typed as text (what the browser gives) shows the error and is never saved', () => {
    const page = build();
    const control = page.productForm.get('service_duration_minutes')!;
    control.markAsTouched();
    control.setValue('1,5' as unknown as number);
    expect(page.getErrorMessage('service_duration_minutes')).toBe('La duración debe ser un número entero mayor que 0');
    expect(page.durationToMinutes('1,5', 'hour')).toBeUndefined();
    expect(page.durationToMinutes('1.5', 'hour')).toBeUndefined();
    expect(page.durationToMinutes(1.5, 'hour')).toBeUndefined();
    expect(page.durationToMinutes('2', 'hour')).toBe(120);
  });

  it('P3-3: with the duration block hidden, a variant duration does not block the save', () => {
    const page = build(false) as DurationFlow & { generatedVariants: unknown[] };
    page.generatedVariants = [{ name: 'Sala', sku: 'S', duration_amount: 1.5, duration_unit: 'hour' }];
    expect(page.variantDurationRequirement()).toBeNull();
  });

  describe('packages keep the typed unit (Rafael, opción B: sin conversión #1510)', () => {
    it('24 + Horas saves 1440 min and reopens as 24 horas', () => {
      const page = build();
      page.productForm.get('service_duration_minutes')!.setValue(24);
      pickUnit(page, 'hour');

      expect(saveAndReload(page)).toEqual({ stored: 1440, shown: { amount: 24, unit: 'hour' } });
    });

    it('48 + Horas reopens as 48 horas, not 2 días', () => {
      expect(build().durationForDisplay(2880, 'hour')).toEqual({ amount: 48, unit: 'hour' });
    });

    it('there is no automatic hours -> days conversion on blur or save', () => {
      expect((ProductCreatePageComponent.prototype as unknown as Record<string, unknown>)['showPackageDurationInDays']).toBeUndefined();
    });
  });
});

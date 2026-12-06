import { FormControl, FormGroup } from '@angular/forms';

import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * Hotfix 6-dic — Como dueño de tienda en Editar producto (servicio), quiero guardar la
 * duración en horas y que al recargar siga en horas, para que la agenda bloquee el
 * tiempo real del servicio. Antes: escribía «1», elegía «Horas» y se guardaba 1 minuto.
 *
 * Se prueba la lógica real de la página (cambio de unidad, payload y carga) sin montar
 * el componente, con el mismo formulario de duración.
 */
interface DurationFlow {
  productForm: FormGroup;
  onServiceDurationUnitPicked(): void;
  durationToMinutes(amount: unknown, unit: unknown): number | undefined;
  durationForDisplay(minutes: number | null | undefined, unit: string | null | undefined): { amount: number | null; unit: string };
}

describe('ProductCreatePageComponent · duración del servicio (hotfix 6-dic)', () => {
  const build = (): DurationFlow => {
    const page = Object.create(ProductCreatePageComponent.prototype) as Record<string, unknown>;
    const form = new FormGroup({
      service_duration_minutes: new FormControl<number | null>(null),
      service_duration_unit: new FormControl<string>('minute'),
    });
    Object.assign(page, { productForm: form, currentDurationUnit: 'minute', previousDurationUnit: 'minute' });
    // Same tracking the constructor wires: the previous unit is what the typed number is in.
    form.get('service_duration_unit')!.valueChanges.subscribe((unit) => {
      page['previousDurationUnit'] = page['currentDurationUnit'];
      page['currentDurationUnit'] = unit ?? 'minute';
    });
    return page as unknown as DurationFlow;
  };

  /** The user picks a unit in the selector: control update, then the selector output. */
  const pickUnit = (page: DurationFlow, unit: string): void => {
    page.productForm.get('service_duration_unit')!.setValue(unit);
    page.onServiceDurationUnitPicked();
  };

  const saveAndReload = (page: DurationFlow): { stored: number | undefined; shown: { amount: number | null; unit: string } } => {
    const v = page.productForm.getRawValue();
    const stored = page.durationToMinutes(v.service_duration_minutes, v.service_duration_unit);
    return { stored, shown: page.durationForDisplay(stored, v.service_duration_unit) };
  };

  it('types 1, picks Horas, saves and reloads: it shows 1 hora (60 min stored)', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(1);
    pickUnit(page, 'hour');

    expect(page.productForm.getRawValue()).toEqual({ service_duration_minutes: 1, service_duration_unit: 'hour' });
    expect(saveAndReload(page)).toEqual({ stored: 60, shown: { amount: 1, unit: 'hour' } });
  });

  it('90 minutos in Minutos stays 90 minutos after reloading', () => {
    const page = build();
    page.productForm.get('service_duration_minutes')!.setValue(90);

    expect(saveAndReload(page)).toEqual({ stored: 90, shown: { amount: 90, unit: 'minute' } });
  });

  it('keeps converting an exact value when the unit changes: 3 horas -> 180 minutos', () => {
    const page = build();
    pickUnit(page, 'hour');
    page.productForm.get('service_duration_minutes')!.setValue(3);
    pickUnit(page, 'minute');

    expect(page.productForm.getRawValue()).toEqual({ service_duration_minutes: 180, service_duration_unit: 'minute' });
    expect(saveAndReload(page).stored).toBe(180);
  });

  it('a service already stored as 120 min in hours still loads as 2 horas', () => {
    expect(build().durationForDisplay(120, 'hour')).toEqual({ amount: 2, unit: 'hour' });
  });
});

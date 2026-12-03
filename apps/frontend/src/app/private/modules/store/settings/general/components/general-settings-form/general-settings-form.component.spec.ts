import { TestBed } from '@angular/core/testing';

import { CurrencyService } from '../../../../../../../services/currency.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import {
  GeneralSettings,
  GeneralSettingsForm,
} from './general-settings-form.component';

/**
 * QUI-1003 — el slug se edita desde Configuración → General de la tienda.
 * El formulario lo muestra sólo donde el padre lo pide (`showSlug`), valida el
 * mismo formato que al crear la tienda y lo envía en `settingsChange`.
 */
describe('GeneralSettingsForm · slug (QUI-1003)', () => {
  const settings: GeneralSettings = {
    timezone: 'America/Bogota',
    currency: 'COP',
    language: 'es',
    tax_included: false,
    name: 'Tienda Vieja',
    slug: 'tienda-vieja',
    store_type: 'physical',
    industries: ['retail'],
  };

  function build(showSlug: boolean) {
    TestBed.configureTestingModule({
      imports: [GeneralSettingsForm],
      providers: [
        {
          provide: CurrencyService,
          useValue: { getActiveCurrencies: () => Promise.resolve([]) },
        },
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
      ],
    });
    const fixture = TestBed.createComponent(GeneralSettingsForm);
    fixture.componentRef.setInput('settings', settings);
    fixture.componentRef.setInput('showSlug', showSlug);
    const emitted: GeneralSettings[] = [];
    const slugValidity: boolean[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.componentInstance.slugValidityChange.subscribe((v) =>
      slugValidity.push(v),
    );
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, emitted, slugValidity, component: fixture.componentInstance };
  }

  function slugInput(el: HTMLElement): HTMLInputElement | null {
    return el.querySelector('input[placeholder="tienda-central"]');
  }

  it('muestra el campo slug con el slug actual de la tienda', () => {
    const { el } = build(true);

    const input = slugInput(el);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('tienda-vieja');
    expect(el.textContent).toContain('Slug (URL)');
  });

  it('envía el slug editado en settingsChange al cambiarlo', () => {
    const { component, emitted } = build(true);

    component.slugControl.setValue('tienda-nueva');
    component.onFieldChange();

    expect(emitted.at(-1)?.slug).toBe('tienda-nueva');
  });

  it('valida el formato: un slug inválido deja el formulario inválido y no se envía', () => {
    const { component, emitted, slugValidity } = build(true);

    for (const bad of ['Tienda Nueva', 'tienda_nueva', '-tienda', 'tienda-', 'a']) {
      component.slugControl.setValue(bad);
      component.onFieldChange();
      expect(component.slugControl.invalid).withContext(bad).toBeTrue();
    }

    expect(emitted.length).toBe(0);
    expect(slugValidity.at(-1)).toBeFalse();

    component.slugControl.setValue('tienda-nueva-2');
    component.onFieldChange();
    expect(component.slugControl.valid).toBeTrue();
    expect(slugValidity.at(-1)).toBeTrue();
    expect(emitted.at(-1)?.slug).toBe('tienda-nueva-2');
  });

  it('sin showSlug (modal de la organización) no muestra ni envía el slug', () => {
    const { el, component, emitted } = build(false);

    expect(slugInput(el)).toBeNull();
    component.nameControl.setValue('Otra');
    component.onFieldChange();

    expect(emitted.at(-1)).toBeDefined();
    expect('slug' in emitted.at(-1)!).toBeFalse();
  });
});

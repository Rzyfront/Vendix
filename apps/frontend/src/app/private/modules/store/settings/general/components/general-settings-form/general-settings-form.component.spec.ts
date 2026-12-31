import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { CurrencyService } from '../../../../../../../services/currency.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import {
  StoreSlugAvailability,
  StoreSlugStatus,
} from '../../../../../../../shared/utils/store-slug-availability.validator';
import { StoreSettingsService } from '../../services/store-settings.service';
import { AccessGateService } from '../../../../../../../core/services/access-gate.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  GeneralSettings,
  GeneralSettingsForm,
} from './general-settings-form.component';

/**
 * QUI-1003 — el slug se edita desde Configuración → General de la tienda.
 * El formulario lo muestra sólo donde el padre lo pide (`showSlug`), valida el
 * formato y, en la ronda 2 (decisión de Rafael, 3-dic), verifica contra el
 * backend que esté disponible antes de publicarlo. Un slug sin cambios no se
 * verifica ni bloquea, aunque sea viejo y esté fuera de formato.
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

  // App zoneless: sin fakeAsync. El debounce del validador (`timer`) se
  // controla con el reloj simulado de jasmine.
  const tick = (ms: number) => jasmine.clock().tick(ms);
  let checkSlugAvailability: jasmine.Spy;

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 3));
    checkSlugAvailability = jasmine
      .createSpy('checkSlugAvailability')
      .and.returnValue(of<StoreSlugAvailability>({ available: true }));
  });

  afterEach(() => jasmine.clock().uninstall());

  function build(
    showSlug: boolean,
    overrides: Partial<GeneralSettings> = {},
    roles: string[] = ['owner'],
    slugResetRequest = 0,
    originalSlug?: string,
  ) {
    TestBed.configureTestingModule({
      imports: [GeneralSettingsForm],
      providers: [
        {
          provide: CurrencyService,
          useValue: { getActiveCurrencies: () => Promise.resolve([]) },
        },
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
        { provide: StoreSettingsService, useValue: { checkSlugAvailability } },
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => roles.includes('owner'),
            isAdmin: () => roles.includes('admin'),
            hasAnyRole: (wanted: string[]) =>
              wanted.some((role) => roles.includes(role)),
          },
        },
      ],
    });
    const current = { ...settings, ...overrides };
    const fixture = TestBed.createComponent(GeneralSettingsForm);
    fixture.componentRef.setInput('settings', current);
    fixture.componentRef.setInput('showSlug', showSlug);
    fixture.componentRef.setInput('originalSlug', originalSlug ?? current.slug);
    fixture.componentRef.setInput('slugResetRequest', slugResetRequest);
    const emitted: GeneralSettings[] = [];
    const slugStatus: StoreSlugStatus[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.componentInstance.slugStatusChange.subscribe((v) =>
      slugStatus.push(v),
    );
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, emitted, slugStatus, component: fixture.componentInstance };
  }

  function slugInput(el: HTMLElement): HTMLInputElement | null {
    return el.querySelector('input[placeholder="tienda-central"]');
  }

  it('muestra el campo slug con el slug actual, sin verificarlo', () => {
    const { el, slugStatus } = build(true);

    const input = slugInput(el);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('tienda-vieja');
    expect(el.textContent).toContain('Slug (URL)');
    expect(slugStatus.at(-1)).toBe('valid');
    expect(checkSlugAvailability).not.toHaveBeenCalled();
  });

  it('slug nuevo: queda «verificando» sin publicarse y se publica al confirmarse disponible', () => {
    const { fixture, el, component, emitted, slugStatus } = build(true);

    component.slugControl.setValue('tienda-nueva');
    component.onFieldChange();
    fixture.detectChanges();

    expect(slugStatus.at(-1)).toBe('pending');
    expect(emitted.length).toBe(0); // sin verificar no viaja al guardado
    expect(el.textContent).toContain('Verificando disponibilidad');

    tick(400);
    fixture.detectChanges();

    expect(checkSlugAvailability).toHaveBeenCalledOnceWith('tienda-nueva');
    expect(slugStatus.at(-1)).toBe('valid');
    expect(emitted.at(-1)?.slug).toBe('tienda-nueva');
    expect(el.textContent).toContain('Disponible');
  });

  it('slug ocupado: «No disponible», estado inválido y no se publica', () => {
    checkSlugAvailability.and.returnValue(
      of<StoreSlugAvailability>({ available: false, reason: 'taken' }),
    );
    const { fixture, el, component, emitted, slugStatus } = build(true);

    component.slugControl.setValue('tienda-sur');
    component.onFieldChange();
    tick(400);
    fixture.detectChanges();

    expect(slugStatus.at(-1)).toBe('invalid');
    expect(emitted.length).toBe(0);
    expect(el.textContent).toContain('No disponible');
  });

  it('valida el formato sin consultar al backend', () => {
    const { component, emitted, slugStatus } = build(true);

    for (const bad of ['Tienda Nueva', 'tienda_nueva', '-tienda', 'tienda-', 'a']) {
      component.slugControl.setValue(bad);
      component.onFieldChange();
      tick(1000);
      expect(component.slugControl.invalid).withContext(bad).toBeTrue();
    }

    expect(emitted.length).toBe(0);
    expect(slugStatus.at(-1)).toBe('invalid');
    expect(checkSlugAvailability).not.toHaveBeenCalled();
  });

  it('slug viejo fuera de formato y sin cambios: no bloquea el guardado del resto', () => {
    const { component, emitted, slugStatus } = build(true, {
      slug: 'Tienda_Vieja',
    });

    component.nameControl.setValue('Tienda Renombrada');
    component.onFieldChange();
    tick(1000);

    expect(component.slugControl.valid).toBeTrue();
    expect(slugStatus.at(-1)).toBe('valid');
    expect(checkSlugAvailability).not.toHaveBeenCalled();
    expect(emitted.at(-1)?.name).toBe('Tienda Renombrada');
  });

  it('un gerente (manager) ve el slug de solo lectura y no lo envía', () => {
    const { fixture, el, component, emitted, slugStatus } = build(true, {}, [
      'manager',
    ]);

    const input = slugInput(el);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('tienda-vieja');
    expect(input!.disabled).toBeTrue();
    expect(el.textContent).toContain(
      'Solo el propietario o un administrador de la tienda pueden cambiarlo',
    );

    component.nameControl.setValue('Tienda Renombrada');
    component.onFieldChange();
    fixture.detectChanges();

    expect(emitted.at(-1)?.name).toBe('Tienda Renombrada');
    expect('slug' in emitted.at(-1)!).toBeFalse();
    expect(slugStatus.at(-1)).toBe('valid');
    expect(checkSlugAvailability).not.toHaveBeenCalled();
  });

  it('un administrador (admin) sí puede editar el slug', () => {
    const { el } = build(true, {}, ['admin']);

    expect(slugInput(el)!.disabled).toBeFalse();
  });

  it('sin showSlug (modal de la organización) no muestra ni envía el slug', () => {
    const { el, component, emitted } = build(false);

    expect(slugInput(el)).toBeNull();
    component.nameControl.setValue('Otra');
    component.onFieldChange();

    expect(emitted.at(-1)).toBeDefined();
    expect('slug' in emitted.at(-1)!).toBeFalse();
  });

  // QUI-1149 — «Cancelar» en la confirmación del cambio de slug devuelve el
  // campo al slug guardado (el padre incrementa `slugResetRequest`).
  it('al pedirlo el padre, el campo vuelve al slug guardado y queda válido', () => {
    const { fixture, el, component, slugStatus } = build(true);

    component.slugControl.setValue('tienda-nueva');
    component.onFieldChange();
    tick(400);
    fixture.detectChanges();
    expect(slugInput(el)!.value).toBe('tienda-nueva');

    fixture.componentRef.setInput('slugResetRequest', 1);
    fixture.detectChanges();

    expect(component.slugControl.value).toBe('tienda-vieja');
    expect(slugInput(el)!.value).toBe('tienda-vieja');
    expect(slugStatus.at(-1)).toBe('valid');
    expect(checkSlugAvailability).toHaveBeenCalledTimes(1); // sólo el nuevo
  });

  it('un pedido de reinicio que ya existía al montar no pisa el borrador', () => {
    // Se canceló un cambio antes (contador 3), luego se escribió otro slug en
    // el borrador y el formulario se vuelve a montar al cambiar de pestaña: el
    // pedido viejo no debe reiniciar el borrador al slug guardado.
    const { el, component } = build(
      true,
      { slug: 'tienda-nueva' },
      ['owner'],
      3,
      'tienda-vieja',
    );

    expect(component.slugControl.value).toBe('tienda-nueva');
    expect(slugInput(el)!.value).toBe('tienda-nueva');
  });
});

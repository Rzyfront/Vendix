import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { LegalDataFormComponent, LegalDataValue } from './legal-data-form.component';
import { CountryService } from '../../../../services/country.service';
import {
  FiscalResponsibilitiesCatalog,
  FiscalResponsibilityCatalogEntry,
} from '../../../../private/modules/fiscal-operations/interfaces/fiscal-operations.interface';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';

/**
 * Contrato DIAN-extendido del `LegalDataFormComponent`.
 *
 * Cubre los 4 invariantes que el step "Identidad" del wizard de activación
 * necesita cumplir para que el resolver estricto de `resolveTenantFiscalIdentity`
 * acepte el payload:
 *
 *  1. `municipality_code` se reporta como faltante cuando
 *     `requireMunicipalityCode=true` y el campo está vacío.
 *  2. Toggling O-48 hace visible el selector de periodicidad de IVA;
 *     apagarlo lo oculta.
 *  3. Los toggles de `is_withholding_agent` e `is_self_withholder`
 *     viajan ida y vuelta vía `getValue()`.
 *  4. `tax_responsibilities[]` deduplica al activar y persiste al desactivar.
 */
describe('LegalDataFormComponent — DIAN strict resolver contract', () => {
  const buildCountryServiceStub = () =>
    ({
      getCountries: () => [{ code: 'CO', name: 'Colombia' }],
      getDepartments: () =>
        Promise.resolve([{ id: 1, name: 'Bogotá D.C.' }]),
      getCitiesByDepartment: () =>
        Promise.resolve([{ id: 1, name: 'Bogotá' }]),
    }) as unknown as CountryService;

  let fixture: ComponentFixture<LegalDataFormComponent>;
  let component: LegalDataFormComponent;

  const CATALOG: FiscalResponsibilitiesCatalog = {
    version: 1,
    responsibilities: [
      {
        code: 'O-48',
        label: 'Responsable de IVA',
        description: 'Liquidación bimestral/cuatrimestral',
        effects: ['activa declaración de IVA'],
      },
      {
        code: 'O-49',
        label: 'No responsable de IVA',
        description: 'Excluyente con O-48',
        effects: [],
      },
      {
        code: 'R-99-PN',
        label: 'No aplica - Persona natural',
        description: '',
        effects: [],
      },
    ] satisfies FiscalResponsibilityCatalogEntry[],
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [LegalDataFormComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CountryService, useValue: buildCountryServiceStub() },
        // El árbol de imports del componente arrastra CurrencyFormatService,
        // que a su vez pide TenantFacade. Stub minimal para no requerir
        // NgRx en el spec.
        {
          provide: TenantFacade,
          useValue: {
            tenant: () => null,
            tenant$: { subscribe: () => ({ closed: true }) },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(LegalDataFormComponent);
    component = fixture.componentInstance;
  });

  it('monta y emite un form inicial con vat_periodicity="" y toggles en false', () => {
    fixture.detectChanges();
    const value = component.getValue();
    expect(value.vat_periodicity).toBe('');
    expect(value.is_withholding_agent).toBe(false);
    expect(value.is_self_withholder).toBe(false);
    expect(value.tax_responsibilities).toEqual([]);
  });

  it('describeProblems reporta municipality_code cuando requireMunicipalityCode=true', () => {
    fixture.componentRef.setInput('requireMunicipalityCode', true);
    fixture.detectChanges();

    const problems = component.describeProblems();
    expect(problems).toContain('Código DANE del municipio');
  });

  it('describeProblems NO reporta municipality_code cuando requireMunicipalityCode=false', () => {
    fixture.componentRef.setInput('requireMunicipalityCode', false);
    fixture.detectChanges();

    const problems = component.describeProblems();
    expect(problems).not.toContain('Código DANE del municipio');
  });

  it('toggle de O-48 refleja en tax_responsibilities y limpia vat_periodicity al apagar', () => {
    fixture.detectChanges();

    component.onResponsibilityToggle('O-48', true);
    component.onResponsibilityToggle('R-99-PN', true);
    expect(component.getValue().tax_responsibilities).toEqual(['O-48', 'R-99-PN']);

    // Encender O-48 dos veces no duplica (dedup por Set).
    component.onResponsibilityToggle('O-48', true);
    expect(component.getValue().tax_responsibilities).toEqual(['O-48', 'R-99-PN']);

    // Apagar O-48 limpia vat_periodicity si estaba seteado.
    component.form.controls.vat_periodicity.setValue('bimonthly');
    expect(component.getValue().vat_periodicity).toBe('bimonthly');

    component.onResponsibilityToggle('O-48', false);
    expect(component.getValue().tax_responsibilities).toEqual(['R-99-PN']);
    expect(component.getValue().vat_periodicity).toBe('');
  });

  it('toggle de O-49 sincroniza tax_regime a SIMPLIFICADO y remueve O-48', () => {
    fixture.detectChanges();

    component.onResponsibilityToggle('O-48', true);
    expect(component.getValue().tax_regime).toBe('COMUN');
    expect(component.getValue().tax_responsibilities).toContain('O-48');

    component.onResponsibilityToggle('O-49', true);
    expect(component.getValue().tax_regime).toBe('SIMPLIFICADO');
    expect(component.getValue().tax_responsibilities).toContain('O-49');
    expect(component.getValue().tax_responsibilities).not.toContain('O-48');
  });

  it('toggles de is_withholding_agent / is_self_withholder round-trip vía getValue()', () => {
    fixture.detectChanges();

    component.onWithholdingAgentToggle(true);
    expect(component.getValue().is_withholding_agent).toBe(true);
    expect(component.isWithholdingAgentChecked()).toBe(true);

    component.onSelfWithholderToggle(true);
    expect(component.getValue().is_self_withholder).toBe(true);
    expect(component.isSelfWithholderChecked()).toBe(true);

    component.onWithholdingAgentToggle(false);
    expect(component.getValue().is_withholding_agent).toBe(false);
  });

  it('Normaliza vat_periodicity: cualquier valor fuera del set se serializa como ""', () => {
    fixture.detectChanges();
    // Forzamos un valor inválido (algo que el backend nunca debería mandar
    // pero que queremos blindar contra typos).
    (
      component.form.controls.vat_periodicity as unknown as {
        setValue: (v: unknown) => void;
      }
    ).setValue('weekly');
    expect(component.getValue().vat_periodicity).toBe('');

    component.form.controls.vat_periodicity.setValue('four_monthly');
    expect(component.getValue().vat_periodicity).toBe('four_monthly');
  });

  it('una periodicidad «mensual» guardada no se envía: queda vacía y se avisa que hay que elegir otra (RQ4.1)', () => {
    fixture.componentRef.setInput('initialValue', {
      tax_responsibilities: ['O-48'],
      vat_periodicity: 'monthly',
      // «mensual» is a legacy stored value outside FiscalVatPeriodicity.
    } as unknown as Partial<LegalDataValue>);
    fixture.detectChanges();

    expect(component.getValue().vat_periodicity).toBe('');
    expect(component.vatPeriodicityOptions.map((o) => o.value)).toEqual([
      'bimonthly',
      'four_monthly',
    ]);
    expect(component.showLegacyMonthlyNotice()).toBe(true);
    const notice = (fixture.nativeElement as HTMLElement).querySelector(
      '.legacy-monthly-notice',
    );
    expect(notice?.textContent?.trim()).toBe(
      'Tu periodicidad era mensual; elige bimestral o cuatrimestral.',
    );

    component.form.controls.vat_periodicity.setValue('bimonthly');
    fixture.detectChanges();
    expect(component.getValue().vat_periodicity).toBe('bimonthly');
    expect(component.showLegacyMonthlyNotice()).toBe(false);
  });

  it('responsibilityEntries cae al respaldo cuando catalog es null', () => {
    fixture.detectChanges();
    const codes = component.responsibilityEntries().map((e) => e.code);
    // Respaldo incluye los códigos del RUT canónicos para el wizard.
    expect(codes).toContain('O-48');
    expect(codes).toContain('O-49');
    expect(codes).toContain('R-99-PN');
  });

  it('responsibilityEntries usa el catálogo inyectado cuando se pasa como input', () => {
    fixture.componentRef.setInput('catalog', CATALOG);
    fixture.detectChanges();
    const codes = component.responsibilityEntries().map((e) => e.code);
    expect(codes).toEqual(['O-48', 'O-49', 'R-99-PN']);
    // Y la descripción llega del catálogo, no del respaldo.
    expect(
      component.responsibilityEntries().find((e) => e.code === 'O-48')
        ?.description,
    ).toContain('bimestral');
  });

  it('vatConflict es true cuando O-48 y O-49 están ambos marcados', () => {
    fixture.detectChanges();

    component.form.controls.tax_responsibilities.setValue(['O-48', 'O-49']);
    expect(component.vatConflict()).toBe(true);

    component.onResponsibilityToggle('O-49', false);
    expect(component.vatConflict()).toBe(false);
  });

  describe('tax_responsibilities required post-F4', () => {
    it('el form es inválido cuando tax_responsibilities está vacío', () => {
      fixture.detectChanges();
      expect(component.form.controls.tax_responsibilities.valid).toBe(false);
    });

    it('el form es válido cuando tax_responsibilities tiene al menos un código', () => {
      fixture.detectChanges();
      component.form.controls.tax_responsibilities.setValue(['O-48']);
      expect(component.form.controls.tax_responsibilities.valid).toBe(true);
    });

    it('el form acepta un código O-49 sin O-48 para tenants no responsables', () => {
      fixture.detectChanges();
      component.form.controls.tax_responsibilities.setValue(['O-49']);
      expect(component.form.controls.tax_responsibilities.valid).toBe(true);
    });
  });

  it('selectores de referencia reflejan y escriben en los controles department/city (par A)', async () => {
    fixture.detectChanges();
    await fixture.whenStable();

    // El par A es la fuente de verdad: al setear department, el mirror de
    // referencia debe reflejarlo y la cascada carga las ciudades.
    component.form.controls.department.setValue('Bogotá D.C.');
    fixture.detectChanges();
    expect(component.referenceDepartment()).toBe('Bogotá D.C.');

    await fixture.whenStable();
    component.form.controls.city.setValue('Bogotá');
    fixture.detectChanges();
    expect(component.referenceCity()).toBe('Bogotá');

    // Dirección inversa: lo que el usuario elige en el selector de referencia
    // escribe en el mismo control del formulario (y resetea la ciudad).
    component.onReferenceDepartmentChange('Antioquia');
    expect(component.form.controls.department.value).toBe('Antioquia');
    expect(component.referenceCity()).toBe('');

    component.onReferenceCityChange('Medellín');
    expect(component.form.controls.city.value).toBe('Medellín');

    // Seleccionar el mismo valor no dispara un set redundante (ciclo corto).
    component.onReferenceDepartmentChange('Antioquia');
    expect(component.form.controls.department.value).toBe('Antioquia');
  });

  it('cambio de país limpia los mirrors de referencia y el control de ciudad', () => {
    fixture.detectChanges();
    component.form.controls.department.setValue('Bogotá D.C.');
    component.form.controls.city.setValue('Bogotá');
    fixture.detectChanges();

    component.form.controls.country.setValue('MX');
    fixture.detectChanges();

    expect(component.form.controls.department.value).toBe('');
    expect(component.form.controls.city.value).toBe('');
    expect(component.referenceDepartment()).toBe('');
    expect(component.referenceCity()).toBe('');
  });

  describe('C.1 — Dos niveles de responsabilidades (ADR-02)', () => {
    it('frequentResponsibilityEntries contiene exactamente las 8 responsabilidades frecuentes', () => {
      fixture.detectChanges();
      const frequentCodes = component
        .frequentResponsibilityEntries()
        .map((e) => e.code);
      expect(frequentCodes).toEqual([
        'O-05',
        'O-47',
        'O-48',
        'O-49',
        'O-13',
        'O-15',
        'O-23',
        'O-52',
      ]);
    });

    it('permite agregar y remover responsabilidades secundarias vía selector y chips', () => {
      fixture.detectChanges();
      // Agregar responsabilidad secundaria '14' (informante de exógena)
      component.onSecondarySelect('14');
      expect(component.getValue().tax_responsibilities).toContain('O-14');
      expect(component.selectedSecondaryCodes()).toContain('O-14');

      // Agregar otra secundaria '55'
      component.onSecondarySelect('O-55');
      expect(component.getValue().tax_responsibilities).toContain('O-55');
      expect(component.selectedSecondaryCodes()).toContain('O-55');

      // Remover 'O-14'
      component.removeSecondaryResponsibility('O-14');
      expect(component.getValue().tax_responsibilities).not.toContain('O-14');
      expect(component.selectedSecondaryCodes()).not.toContain('O-14');
      expect(component.getValue().tax_responsibilities).toContain('O-55');
    });

    it('normaliza códigos al alternar toggles directos (ej: "48" -> "O-48")', () => {
      fixture.detectChanges();
      component.onResponsibilityToggle('48', true);
      expect(component.getValue().tax_responsibilities).toContain('O-48');
      expect(component.isResponsibilityChecked('48')).toBe(true);
      expect(component.isResponsibilityChecked('O-48')).toBe(true);
    });
  });
  describe('responsabilidades guardadas al abrir (causa raíz: prefill sin evento)', () => {
    const SAVED = ['O-48', '13', 'O-14', 'R-99-PJ', 'o-42'];

    it('marca las principales y muestra las «Otras responsabilidades» como chips, sin ofrecerlas en el buscador', () => {
      fixture.componentRef.setInput('initialValue', {
        tax_responsibilities: SAVED,
        vat_periodicity: 'bimonthly',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();

      // Toggles of the frequent list.
      expect(component.isResponsibilityChecked('O-48')).toBe(true);
      expect(component.isResponsibilityChecked('O-13')).toBe(true);
      expect(component.isResponsibilityChecked('O-15')).toBe(false);

      // «Otras responsabilidades»: chips, normalized, without touching anything.
      expect(component.selectedSecondaryCodes()).toEqual(['O-14', 'R-99-PN', 'O-42']);
      const offered = component.availableSecondaryOptions().map((o) => o.value);
      expect(offered).not.toContain('O-14');
      expect(offered).not.toContain('R-99-PN');
      expect(offered).not.toContain('O-42');

      const chips = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll(
          '[data-testid="secondary-responsibility-chip"]',
        ),
      ).map((chip) => chip.textContent?.replace(/\s+/g, ' ').trim() ?? '');
      expect(chips.length).toBe(3);
      expect(chips[0]).toContain('O-14');
      expect(chips[1]).toContain('R-99-PN');
      expect(chips[2]).toContain('O-42');

      // What gets saved back is the normalized list; the periodicity survives.
      expect(component.getValue().tax_responsibilities).toEqual([
        'O-48', 'O-13', 'O-14', 'R-99-PN', 'O-42',
      ]);
      expect(component.getValue().vat_periodicity).toBe('bimonthly');
      expect(component.vatConflict()).toBe(false);
    });

    it('al recargar otra identidad (guardar → recargar) los chips siguen a lo nuevo', () => {
      fixture.componentRef.setInput('initialValue', { tax_responsibilities: ['O-14'] } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.selectedSecondaryCodes()).toEqual(['O-14']);

      fixture.componentRef.setInput('initialValue', {
        tax_responsibilities: ['O-48', 'O-49', 'O-42'],
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.selectedSecondaryCodes()).toEqual(['O-42']);
      expect(component.vatConflict()).toBe(true);
    });
  });

  it('«Otras responsabilidades» muestra la descripción de cada código a la vista (sin tooltip)', () => {
    fixture.componentRef.setInput('catalog', {
      version: 1,
      responsibilities: [
        {
          code: 'O-14',
          label: 'Informante de exógena',
          description: 'Reporta información exógena a la DIAN',
          effects: [],
        },
      ],
    } satisfies FiscalResponsibilitiesCatalog);
    fixture.componentRef.setInput('initialValue', { tax_responsibilities: ['O-14'] } satisfies Partial<LegalDataValue>);
    fixture.detectChanges();

    const chip = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="secondary-responsibility-chip"]',
    )!;
    expect(chip.hasAttribute('title')).toBe(false);
    const description = chip.querySelector('[data-testid="secondary-responsibility-description"]');
    expect(description?.textContent?.trim()).toBe('Reporta información exógena a la DIAN');
    expect(chip.querySelector('button')!.getAttribute('aria-label')).toBe('Quitar O-14');
  });

  it('una descripción larga se lee completa en un celular angosto (sin recorte ni tooltip)', () => {
    // Same length as the real catalog's longest texts (O-47, ~170 chars).
    const longDescription =
      'Estás en el régimen SIMPLE: unificas varios impuestos (renta, ICA consolidado y otros) en anticipos bimestrales y una declaración anual, con tarifas según tu actividad.';
    fixture.componentRef.setInput('catalog', {
      version: 1,
      responsibilities: [
        { code: 'O-14', label: 'Informante de exógena', description: longDescription, effects: [] },
      ],
    } satisfies FiscalResponsibilitiesCatalog);
    fixture.componentRef.setInput('initialValue', { tax_responsibilities: ['O-14'] } satisfies Partial<LegalDataValue>);
    const host = fixture.nativeElement as HTMLElement;
    host.style.display = 'block';
    host.style.width = '320px';
    fixture.detectChanges();

    const description = host.querySelector(
      '[data-testid="secondary-responsibility-description"]',
    ) as HTMLElement;
    expect(description.textContent?.trim()).toBe(longDescription);
    // Nothing is clipped: the rendered box holds the whole text.
    expect(description.scrollHeight).toBeLessThanOrEqual(description.clientHeight + 1);
  });

  it('el botón «Quitar» de cada responsabilidad tiene área táctil de al menos 24 × 24 px (WCAG 2.5.8)', () => {
    fixture.componentRef.setInput('initialValue', { tax_responsibilities: ['O-14'] } satisfies Partial<LegalDataValue>);
    fixture.detectChanges();
    const button = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="secondary-responsibility-chip"] button',
    ) as HTMLElement;
    const { width, height } = button.getBoundingClientRect();
    expect(width).toBeGreaterThanOrEqual(24);
    expect(height).toBeGreaterThanOrEqual(24);
  });

  describe('Código CIIU en modo por secciones (Identidad fiscal)', () => {
    const ciiuInputs = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('app-input'),
      ).filter((el) => /CIIU/.test(el.textContent ?? ''));

    it('muestra un solo campo «Código CIIU», en «Actividad económica»', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.detectChanges();
      const inputs = ciiuInputs();
      expect(inputs.length).toBe(1);
      expect(inputs[0].getAttribute('formcontrolname')).toBe('ciiu');
    });

    it('el campo se llama «Código CIIU» (sin repetir el título de la sección) y su ejemplo es solo el código', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.detectChanges();
      const field = ciiuInputs()[0];
      expect(field.querySelector('label')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Código CIIU');
      expect(field.querySelector('input')!.getAttribute('placeholder')).toBe('Ej: 4711');
    });

    it('el ejemplo 4711 sale una sola vez: en el marcador, no repetido en la ayuda', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.detectChanges();
      const field = ciiuInputs()[0];
      const visibleText = (field.textContent ?? '').replace(/\s+/g, ' ').trim();
      expect(visibleText).toContain('4 dígitos; con él se calcula la tarifa de ICA.');
      expect(visibleText).not.toContain('4711');
    });

    it('prellena con el CIIU dedicado (ciiu_code) y guarda el mismo valor en ciiu y ciiu_code', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.componentRef.setInput('initialValue', {
        ciiu: '4711',
        ciiu_code: '4719',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.form.controls.ciiu.value).toBe('4719');
      expect(component.getValue().ciiu_code).toBe('4719');

      component.form.controls.ciiu.setValue('5611');
      expect(component.getValue().ciiu).toBe('5611');
      expect(component.getValue().ciiu_code).toBe('5611');
    });

    it('si el CIIU del RUT y el del ICA difieren, lo avisa junto al campo; si coinciden, no', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.componentRef.setInput('initialValue', {
        ciiu: '4711',
        ciiu_code: '4719',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      const notice = () =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="ciiu-conflict-notice"]',
        );
      expect(component.ciiuConflict()).toEqual({ rut: '4711', ica: '4719' });
      expect(notice()?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'Tu RUT tenía el CIIU 4711 y el ICA usaba 4719. Al guardar, los dos quedarán con el código de este campo.',
      );

      fixture.componentRef.setInput('initialValue', {
        ciiu: '4719',
        ciiu_code: '4719',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.ciiuConflict()).toBeNull();
      expect(notice()).toBeNull();
    });

    it('si solo hay ciiu guardado, no se pierde: también viaja como ciiu_code', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.componentRef.setInput('initialValue', { ciiu: '4711' } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.form.controls.ciiu.value).toBe('4711');
      expect(component.getValue().ciiu_code).toBe('4711');
    });

    it('un CIIU del RUT de más de 10 caracteres ya guardado se marca en el campo en vez de fallar al guardar', () => {
      fixture.componentRef.setInput('sectioned', true);
      fixture.componentRef.setInput('initialValue', {
        ciiu: '47111234567890',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      const control = component.form.controls.ciiu;
      expect(control.hasError('maxlength')).toBe(true);
      expect(component.valid()).toBe(false);
      expect(component.describeProblems()).toContain('Código CIIU (máximo 10 caracteres)');
      const field = ciiuInputs()[0];
      expect(field.textContent).toContain('No puede superar 10 caracteres.');

      control.setValue('4711');
      expect(control.valid).toBe(true);
      expect(component.describeProblems()).not.toContain('Código CIIU (máximo 10 caracteres)');
    });

    it('el asistente no limita el CIIU del RUT (su columna admite hasta 16)', () => {
      fixture.componentRef.setInput('initialValue', {
        ciiu: '47111234567890',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.form.controls.ciiu.valid).toBe(true);
    });

    it('«Ubicación DIAN» usa una sola columna con su único campo; el asistente conserva las dos', () => {
      const grid = () =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="dian-location-grid"]',
        )!;
      fixture.detectChanges();
      expect(grid().classList).toContain('md:grid-cols-2');
      expect(grid().querySelectorAll('app-input').length).toBe(2);

      fixture.componentRef.setInput('sectioned', true);
      fixture.detectChanges();
      expect(grid().classList).not.toContain('md:grid-cols-2');
      expect(grid().querySelectorAll('app-input').length).toBe(1);
    });

    it('el asistente (modo compacto) conserva sus dos campos', () => {
      fixture.detectChanges();
      expect(ciiuInputs().length).toBe(2);
      fixture.componentRef.setInput('initialValue', {
        ciiu: '4711',
        ciiu_code: '4719',
      } satisfies Partial<LegalDataValue>);
      fixture.detectChanges();
      expect(component.getValue().ciiu).toBe('4711');
      expect(component.getValue().ciiu_code).toBe('4719');
    });
  });
});

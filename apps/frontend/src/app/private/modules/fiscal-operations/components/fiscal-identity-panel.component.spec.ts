import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { By } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { NEVER, of, throwError } from 'rxjs';

import { FiscalIdentityPanelComponent } from './fiscal-identity-panel.component';
import {
  LegalDataFormComponent,
  LegalDataValue,
} from '../../../../shared/components/forms/legal-data-form/legal-data-form.component';
import { StoreRntCardComponent } from './store-rnt-card.component';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { FiscalOperationsHeaderActionsService } from '../services/fiscal-operations-header-actions.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CountryService } from '../../../../services/country.service';
import { RutScannerService } from '../../../../shared/components/fiscal-activation-wizard/services/rut-scanner.service';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { computeNitDv } from '../../../../shared/utils/nit.util';
import { FiscalCalendarChangePreview } from '../interfaces/fiscal-operations.interface';
import { RutScanResult } from '../../../../shared/components/fiscal-activation-wizard/interfaces/rut-scan-result.interface';

const PREVIEW_WITH_PENDING: FiscalCalendarChangePreview = {
  current_periodicity: 'bimonthly',
  next_periodicity: 'four_monthly',
  changed: true,
  pending_reminders: 6,
  pending_obligations: 3,
};

const CALENDAR_SUMMARY = {
  status: 'generated',
  periodicity: 'four_monthly',
  obligations: 2,
  reminders_created: 4,
  reminders_scheduled: 0,
  pending_confirmation: 0,
  replaced: { obligations_cancelled: 3, reminders_removed: 6 },
  message:
    'Se retiraron 6 recordatorios del calendario anterior. Se agregaron 4 recordatorios a la bitácora con tus próximos vencimientos.',
};

/**
 * Cambio de periodicidad de IVA al guardar los datos legales (F3) y el resumen
 * del calendario tributario que vuelve con el guardado (F1).
 */
describe('FiscalIdentityPanelComponent — periodicidad de IVA y calendario', () => {
  let previewSpy: jasmine.Spy;
  let patchSpy: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let previewResponse: FiscalCalendarChangePreview;

  function configure(fiscalPeriodicity: string | null = 'bimonthly') {
    previewSpy = jasmine.createSpy('preview').and.callFake(() => of({
      success: true,
      data: previewResponse,
    }));
    patchSpy = jasmine.createSpy('patch').and.returnValue(
      of({ fiscal_data: {}, fiscal_calendar: CALENDAR_SUMMARY }),
    );
    toastSuccess = jasmine.createSpy('success');

    const service = {
      getResponsibilitiesCatalog: () => of({ success: true, data: { version: 1, responsibilities: [] } }),
      getFiscalDataSettings: () =>
        of({
          fiscal_data: {
            nit: '900123459',
            nit_dv: '1',
            legal_name: 'Comercio de prueba',
            vat_periodicity: fiscalPeriodicity,
          },
        }),
      getStoreRnt: () => of({ success: true, data: { rnt_number: '', is_tourism: false } }),
      getFiscalCalendarChangePreview: previewSpy,
      patchFiscalDataSettings: patchSpy,
    };

    TestBed.configureTestingModule({
      imports: [FiscalIdentityPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: {
            pathFromRoot: [
              { snapshot: { data: { fiscalApiScope: 'store' } } },
            ],
          },
        },
        { provide: FiscalOperationsService, useValue: service },
        // El modal de re-escaneo del RUT vive en el template: sin su servicio
        // (que arrastra AuthFacade → NgRx Store) el spec no monta.
        {
          provide: RutScannerService,
          useValue: { scanRut: () => of({ status: 'unsupported' }) },
        },
        {
          provide: FiscalOperationsHeaderActionsService,
          useValue: { register: () => undefined, unregister: () => undefined },
        },
        {
          provide: ToastService,
          useValue: {
            success: toastSuccess,
            error: jasmine.createSpy('error'),
          },
        },
        {
          provide: CountryService,
          useValue: {
            getCountries: () => [{ code: 'CO', name: 'Colombia' }],
            getDepartments: () => Promise.resolve([{ id: 1, name: 'Bogotá D.C.' }]),
            getCitiesByDepartment: () => Promise.resolve([{ id: 1, name: 'Bogotá' }]),
          },
        },
        {
          provide: TenantFacade,
          useValue: {
            tenant: () => null,
            tenant$: { subscribe: () => ({ closed: true }) },
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
          },
        },
      ],
    });
  }

  async function mount(periodicity: string | null = 'bimonthly') {
    configure(periodicity);
    const fixture = TestBed.createComponent(FiscalIdentityPanelComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const panel = fixture.componentInstance;
    const form = fixture.debugElement.query(By.directive(LegalDataFormComponent))
      .componentInstance as LegalDataFormComponent;
    // Datos legales mínimos para que el formulario esté válido: aquí probamos
    // la decisión de periodicidad, no la validación (que tiene su propio spec).
    form.form.patchValue({
      nit: '900123459',
      nit_dv: computeNitDv('900123459') ?? '',
      legal_name: 'Comercio de prueba',
      fiscal_address: 'Calle 1 # 2-3',
      country: 'CO',
      department: 'Bogotá D.C.',
      city: 'Bogotá',
      municipality_code: '11001',
      tax_responsibilities: ['O-48'],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    // El catálogo de ciudades llega async y deja `city` vacío: se repone y se
    // deja el formulario válido (aquí probamos la decisión, no la validación).
    form.form.controls.city.setValue('Bogotá');
    form.form.controls.department.setValue('Bogotá D.C.');
    fixture.detectChanges();
    panel.legalValid.set(form.form.valid);
    return { fixture, panel, form };
  }

  function choosePeriodicity(
    form: LegalDataFormComponent,
    value: LegalDataValue['vat_periodicity'],
  ): void {
    form.form.controls.vat_periodicity.setValue(value);
  }

  afterEach(() => TestBed.resetTestingModule());

  it('al cambiar la periodicidad pregunta antes de guardar cuánto se reemplazaría', async () => {
    previewResponse = PREVIEW_WITH_PENDING;
    const { panel, form } = await mount('bimonthly');

    choosePeriodicity(form, 'four_monthly');
    panel.save();

    expect(previewSpy).toHaveBeenCalledWith('store', 'four_monthly');
    expect(panel.calendarDialogOpen()).toBe(true);
    expect(panel.calendarPreview()).toEqual(PREVIEW_WITH_PENDING);
    // Nada se guardó todavía: la persona decide primero.
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it('«reemplazar» guarda la nueva periodicidad con la decisión y cuenta lo que pasó en la bitácora', async () => {
    previewResponse = PREVIEW_WITH_PENDING;
    const { fixture, panel, form } = await mount('bimonthly');

    choosePeriodicity(form, 'four_monthly');
    panel.save();
    fixture.detectChanges();

    panel.onCalendarDecision('replace');
    fixture.detectChanges();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    const body = patchSpy.calls.mostRecent().args[1] as Record<string, unknown>;
    expect(body['vat_calendar_change']).toBe('replace');
    expect(body['vat_periodicity']).toBe('four_monthly');
    expect(toastSuccess).toHaveBeenCalledWith(CALENDAR_SUMMARY.message);
  });

  it('«conservar» guarda la nueva periodicidad conservando los avisos anteriores', async () => {
    previewResponse = PREVIEW_WITH_PENDING;
    const { fixture, panel, form } = await mount('bimonthly');

    choosePeriodicity(form, 'four_monthly');
    panel.save();
    fixture.detectChanges();

    panel.onCalendarDecision('keep');
    fixture.detectChanges();

    const body = patchSpy.calls.mostRecent().args[1] as Record<string, unknown>;
    expect(body['vat_calendar_change']).toBe('keep');
  });

  it('sin avisos pendientes no pregunta: guarda de una vez y sin decisión', async () => {
    previewResponse = { ...PREVIEW_WITH_PENDING, pending_reminders: 0, pending_obligations: 0 };
    const { panel, form } = await mount('bimonthly');

    choosePeriodicity(form, 'four_monthly');
    panel.save();

    expect(panel.calendarDialogOpen()).toBe(false);
    const body = patchSpy.calls.mostRecent().args[1] as Record<string, unknown>;
    expect(body['vat_calendar_change']).toBeUndefined();
  });

  it('sin cambio de periodicidad no consulta el calendario', async () => {
    previewResponse = PREVIEW_WITH_PENDING;
    const { panel } = await mount('bimonthly');

    panel.save();

    expect(previewSpy).not.toHaveBeenCalled();
    expect(patchSpy).toHaveBeenCalledTimes(1);
  });

  it('la primera configuración (sin periodicidad previa) no pregunta nada', async () => {
    previewResponse = PREVIEW_WITH_PENDING;
    const { panel, form } = await mount(null);

    choosePeriodicity(form, 'bimonthly');
    panel.save();

    expect(previewSpy).not.toHaveBeenCalled();
    expect(patchSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * fiscal-ux-panel S5/S6 — lo guardado se ve al abrir, guardar → recargar se
 * ve igual, y los estados vacío / error / descartar.
 */
describe('FiscalIdentityPanelComponent — abrir, guardar y recargar', () => {
  const SAVED = {
    nit: '900123459',
    nit_dv: computeNitDv('900123459') ?? '',
    nit_type: 'NIT',
    legal_name: 'Comercio de prueba S.A.S.',
    person_type: 'JURIDICA',
    tax_regime: 'COMUN',
    fiscal_address: 'Calle 1 # 2-3',
    country: 'CO',
    department: 'Bogotá D.C.',
    city: 'Bogotá',
    municipality_code: '11001',
    tax_responsibilities: ['O-48', 'O-14', 'R-99-PN'],
    vat_periodicity: 'bimonthly',
  };

  let getSpy: jasmine.Spy;
  let rntSpy: jasmine.Spy;
  let patchSpy: jasmine.Spy;
  let toastWarningSpy: jasmine.Spy;

  function configure(scope: 'store' | 'organization', getImpl: () => unknown) {
    toastWarningSpy = jasmine.createSpy('warning');
    rntSpy = jasmine
      .createSpy('saveRnt')
      .and.callFake((rnt_number: string) => of({ success: true, data: { rnt_number } }));
    getSpy = jasmine.createSpy('get').and.callFake(getImpl);
    patchSpy = jasmine.createSpy('patch').and.returnValue(of({ fiscal_data: {} }));
    TestBed.configureTestingModule({
      imports: [FiscalIdentityPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: { pathFromRoot: [{ snapshot: { data: { fiscalApiScope: scope } } }] },
        },
        {
          provide: FiscalOperationsService,
          useValue: {
            getResponsibilitiesCatalog: () =>
              of({ success: true, data: { version: 1, responsibilities: [] } }),
            getStoreRnt: () => of({ success: true, data: { rnt_number: '', is_tourism: false } }),
            getFiscalDataSettings: getSpy,
            saveStoreRnt: rntSpy,
            getFiscalCalendarChangePreview: () => of({ data: null }),
            patchFiscalDataSettings: patchSpy,
          },
        },
        { provide: RutScannerService, useValue: { scanRut: () => of({ status: 'unsupported' }) } },
        {
          provide: FiscalOperationsHeaderActionsService,
          useValue: { register: () => undefined, unregister: () => undefined },
        },
        {
          provide: ToastService,
          useValue: { success: jasmine.createSpy('success'), error: jasmine.createSpy('error'), warning: toastWarningSpy },
        },
        {
          provide: CountryService,
          useValue: {
            getCountries: () => [{ code: 'CO', name: 'Colombia' }],
            getDepartments: () => Promise.resolve([{ id: 1, name: 'Bogotá D.C.' }]),
            getCitiesByDepartment: () => Promise.resolve([{ id: 1, name: 'Bogotá' }]),
          },
        },
        {
          provide: TenantFacade,
          useValue: { tenant: () => null, tenant$: { subscribe: () => ({ closed: true }) } },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
          },
        },
      ],
    });
  }

  async function mount() {
    const fixture = TestBed.createComponent(FiscalIdentityPanelComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const formDebug = fixture.debugElement.query(By.directive(LegalDataFormComponent));
    const form = formDebug?.componentInstance as LegalDataFormComponent | undefined;
    return { fixture, panel: fixture.componentInstance, el, form };
  }

  const chipCodes = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('[data-testid="secondary-responsibility-chip"]')).map(
      (c) => c.getAttribute('data-code'),
    );

  afterEach(() => TestBed.resetTestingModule());

  it('al abrir muestra lo guardado: resumen, secciones, responsabilidades marcadas y «Otras» como chips', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: SAVED } }));
    const { el, form } = await mount();

    expect(el.querySelector('[data-testid="fiscal-identity-name"]')!.textContent!.trim()).toBe(
      'Comercio de prueba S.A.S.',
    );
    expect(el.querySelector('[data-testid="fiscal-identity-doc"]')!.textContent!.trim()).toBe(
      `NIT 900123459-${SAVED.nit_dv}`,
    );
    const summary = el.querySelector('[data-testid="fiscal-identity-summary"]')!.textContent!;
    expect(summary).toContain('Persona jurídica');
    expect(summary).toContain('3 responsabilidades');
    expect(summary).toContain('Volver a escanear RUT');
    for (const id of [
      'legal-section-identification',
      'legal-section-activity',
      'legal-section-location',
      'legal-section-responsibilities',
      'legal-section-withholding',
    ]) {
      expect(el.querySelector(`[data-testid="${id}"]`)).withContext(id).not.toBeNull();
    }
    expect(form!.isResponsibilityChecked('O-48')).toBe(true);
    expect(chipCodes(el)).toEqual(['O-14', 'R-99-PN']);
    expect(el.querySelector('[data-testid="responsibilities-count"]')!.textContent!.trim()).toBe(
      '3 marcadas',
    );
    expect(el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent).toContain(
      'Todo está guardado',
    );
  });

  it('QUI-1441 · un RNT sin guardar cuenta en la barra: se guarda o se descarta desde ahí', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: SAVED } }));
    const { fixture, panel, el } = await mount();
    const rnt = fixture.debugElement.query(By.directive(StoreRntCardComponent))
      .componentInstance as StoreRntCardComponent;
    const state = () => el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent;
    expect(state()).toContain('Todo está guardado');

    rnt.control.setValue('555');
    await fixture.whenStable();
    expect(state()).toContain('Tienes cambios sin guardar');
    panel.discardAll();
    await fixture.whenStable();
    expect(rnt.control.value).toBe('');
    expect(state()).toContain('Todo está guardado');

    rnt.control.setValue('67890');
    await panel.saveAll();
    await fixture.whenStable();
    expect(rntSpy).toHaveBeenCalledOnceWith('67890');
    // Los datos legales no cambiaron: no se vuelven a enviar.
    expect(patchSpy).not.toHaveBeenCalled();
    expect(state()).toContain('Todo está guardado');
  });

  it('guardar → se vuelve a leer del servidor y la pantalla muestra lo guardado', async () => {
    let stored: Record<string, unknown> = { ...SAVED };
    configure('store', () => of({ success: true, data: { fiscal_data: { ...stored } } }));
    patchSpy.and.callFake((_scope: string, body: Record<string, unknown>) => {
      stored = { ...stored, ...body };
      return of({ success: true, data: { fiscal_data: stored } });
    });
    const { fixture, panel, el, form } = await mount();
    form!.form.controls.city.setValue('Bogotá');
    form!.onSecondarySelect('O-42');
    fixture.detectChanges();
    expect(panel.dirty()).toBe(true);
    expect(el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent).toContain(
      'Tienes cambios sin guardar',
    );

    expect(panel.legalValid()).withContext(form!.describeProblems().join(' | ')).toBe(true);
    panel.save();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect((patchSpy.calls.mostRecent().args[1] as { tax_responsibilities: string[] }).tax_responsibilities).toEqual(
      ['O-48', 'O-14', 'R-99-PN', 'O-42'],
    );
    // Initial load + re-read after saving.
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(chipCodes(el)).toEqual(['O-14', 'R-99-PN', 'O-42']);
    expect(panel.dirty()).toBe(false);
  });

  it('C7: si el guardado devuelve warnings (NIT cambiado con DIAN activa) los muestra como aviso no bloqueante', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: { ...SAVED } } }));
    const message = 'Cambiaste el NIT con la DIAN activa: el certificado es del NIT anterior.';
    patchSpy.and.returnValue(
      of({
        success: true,
        data: { fiscal_data: { ...SAVED } },
        warnings: [{ code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN', message }],
      }),
    );
    const { fixture, panel, form } = await mount();
    form!.form.controls.city.setValue('Bogotá');
    form!.onSecondarySelect('O-42');
    fixture.detectChanges();
    panel.save();
    await fixture.whenStable();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(toastWarningSpy).toHaveBeenCalledOnceWith(message);
  });

  it('C7: sin warnings en la respuesta no muestra ningún aviso', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: { ...SAVED } } }));
    const { fixture, panel, form } = await mount();
    form!.form.controls.city.setValue('Bogotá');
    form!.onSecondarySelect('O-42');
    fixture.detectChanges();
    panel.save();
    await fixture.whenStable();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(toastWarningSpy).not.toHaveBeenCalled();
  });

  it('«Descartar» vuelve a lo guardado, incluido lo escrito después de abrir', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: SAVED } }));
    const { fixture, panel, el, form } = await mount();
    form!.form.controls.legal_name.setValue('Otro nombre');
    form!.form.controls.ciiu.setValue('9999');
    fixture.detectChanges();
    expect(panel.dirty()).toBe(true);

    panel.discard();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(form!.getValue().legal_name).toBe(SAVED.legal_name);
    expect(form!.getValue().ciiu).toBe('');
    expect(chipCodes(el)).toEqual(['O-14', 'R-99-PN']);
    expect(panel.dirty()).toBe(false);
  });

  it('muestra un solo «Código CIIU» con lo guardado y al guardar lo envía en ciiu y ciiu_code', async () => {
    configure('store', () =>
      of({ success: true, data: { fiscal_data: { ...SAVED, ciiu: '4711', ciiu_code: '4719' } } }),
    );
    const { fixture, panel, el, form } = await mount();
    const ciiuInputs = Array.from(el.querySelectorAll('app-input')).filter((i) =>
      /CIIU/.test(i.textContent ?? ''),
    );
    expect(ciiuInputs.length).toBe(1);
    expect(form!.form.controls.ciiu.value).toBe('4719');

    form!.form.controls.ciiu.setValue('5611');
    fixture.detectChanges();
    expect(panel.legalValid()).withContext(form!.describeProblems().join(' | ')).toBe(true);
    panel.save();
    await fixture.whenStable();

    const body = patchSpy.calls.mostRecent().args[1] as { ciiu: string; ciiu_code: string };
    expect(body.ciiu).toBe('5611');
    expect(body.ciiu_code).toBe('5611');
  });

  it('si el CIIU del RUT y el del ICA difieren, lo avisa y cuenta como cambio sin guardar hasta unificarlos', async () => {
    let stored: Record<string, unknown> = { ...SAVED, ciiu: '4711', ciiu_code: '4719' };
    configure('store', () => of({ success: true, data: { fiscal_data: { ...stored } } }));
    patchSpy.and.callFake((_scope: string, body: Record<string, unknown>) => {
      stored = { ...stored, ...body };
      return of({ success: true, data: { fiscal_data: stored } });
    });
    const { fixture, panel, el, form } = await mount();
    const saveState = () =>
      el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent;
    expect(el.querySelector('[data-testid="ciiu-conflict-notice"]')).not.toBeNull();
    expect(panel.dirty()).toBe(true);
    expect(saveState()).toContain('Guarda para unificar el CIIU');

    expect(panel.legalValid()).withContext(form!.describeProblems().join(' | ')).toBe(true);
    panel.save();
    await fixture.whenStable();
    fixture.detectChanges();

    const body = patchSpy.calls.mostRecent().args[1] as { ciiu: string; ciiu_code: string };
    expect(body.ciiu).toBe('4719');
    expect(body.ciiu_code).toBe('4719');
    expect(el.querySelector('[data-testid="ciiu-conflict-notice"]')).toBeNull();
    expect(panel.dirty()).toBe(false);
    expect(saveState()).toContain('Todo está guardado');
  });

  it('con los CIIU en conflicto y sin ediciones, «Descartar» está deshabilitado y «Guardar» habilitado', async () => {
    configure('store', () =>
      of({ success: true, data: { fiscal_data: { ...SAVED, ciiu: '4711', ciiu_code: '4719' } } }),
    );
    const { fixture, el, form } = await mount();
    const button = (label: string) =>
      Array.from(el.querySelectorAll('[data-testid="fiscal-identity-savebar"] button')).find((b) =>
        (b.textContent ?? '').includes(label),
      ) as HTMLButtonElement;
    const saveState = () =>
      el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent!.trim();

    expect(button('Descartar').disabled).toBe(true);
    expect(button('Guardar cambios').disabled).toBe(false);
    expect(saveState()).toBe('Guarda para unificar el CIIU');

    // A real edit can be discarded; afterwards only the CIIU unification remains.
    form!.form.controls.legal_name.setValue('Otro nombre');
    fixture.detectChanges();
    expect(button('Descartar').disabled).toBe(false);
    expect(saveState()).toBe('Tienes cambios sin guardar');

    button('Descartar').click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(form!.getValue().legal_name).toBe(SAVED.legal_name);
    expect(button('Descartar').disabled).toBe(true);
    expect(button('Guardar cambios').disabled).toBe(false);
    expect(saveState()).toBe('Guarda para unificar el CIIU');
  });

  it('escanear el RUT llena el CIIU en los dos campos (ciiu y ciiu_code), en el formulario y al guardar', async () => {
    configure('store', () =>
      of({ success: true, data: { fiscal_data: { ...SAVED, ciiu: '4711', ciiu_code: '4719' } } }),
    );
    const { fixture, panel, form } = await mount();
    const scan: RutScanResult = {
      nit: SAVED.nit,
      nit_dv: SAVED.nit_dv,
      nit_type: 'NIT',
      legal_name: SAVED.legal_name,
      person_type: 'JURIDICA',
      tax_regime: 'COMUN',
      ciiu: '5611',
      fiscal_address: SAVED.fiscal_address,
      country: '',
      department: '',
      city: '',
      tax_responsibilities: [],
      tax_scheme: '',
      confidence: 0.9,
    };

    panel.onScanConfirmed(scan);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(form!.form.controls.ciiu.value).toBe('5611');
    expect(form!.form.controls.ciiu_code.value).toBe('5611');
    expect(panel.legalValid()).withContext(form!.describeProblems().join(' | ')).toBe(true);
    panel.save();
    await fixture.whenStable();

    const body = patchSpy.calls.mostRecent().args[1] as { ciiu: string; ciiu_code: string };
    expect(body.ciiu).toBe('5611');
    expect(body.ciiu_code).toBe('5611');
  });

  it('escanear un RUT con el mismo CIIU del ICA no esconde el conflicto guardado: el aviso y «Guardar» siguen', async () => {
    configure('store', () =>
      of({ success: true, data: { fiscal_data: { ...SAVED, ciiu: '4711', ciiu_code: '4719' } } }),
    );
    const { fixture, panel, el, form } = await mount();
    const button = (label: string) =>
      Array.from(el.querySelectorAll('[data-testid="fiscal-identity-savebar"] button')).find((b) =>
        (b.textContent ?? '').includes(label),
      ) as HTMLButtonElement;
    expect(el.querySelector('[data-testid="ciiu-conflict-notice"]')).not.toBeNull();

    // The scanned RUT brings the same CIIU the ICA already uses: nothing is saved yet.
    panel.onScanConfirmed({
      nit: SAVED.nit,
      nit_dv: SAVED.nit_dv,
      nit_type: 'NIT',
      legal_name: SAVED.legal_name,
      person_type: 'JURIDICA',
      tax_regime: 'COMUN',
      ciiu: '4719',
      fiscal_address: SAVED.fiscal_address,
      country: '',
      department: '',
      city: '',
      tax_responsibilities: [],
      tax_scheme: '',
      confidence: 0.9,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(form!.form.controls.ciiu.value).toBe('4719');
    expect(el.querySelector('[data-testid="ciiu-conflict-notice"]')).not.toBeNull();
    expect(panel.dirty()).toBe(true);
    expect(button('Guardar cambios').disabled).toBe(false);
    expect(el.querySelector('[data-testid="fiscal-identity-save-state"]')!.textContent).not.toContain(
      'Todo está guardado',
    );
  });

  it('mientras carga, el lector de pantalla oye «Cargando»', async () => {
    configure('store', () => NEVER);
    const fixture = TestBed.createComponent(FiscalIdentityPanelComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="fiscal-identity-loading"]')).not.toBeNull();
    const status = el.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.closest('[aria-hidden="true"]')).toBeNull();
    expect(status!.textContent).toContain('Cargando');
  });

  it('sin identidad guardada muestra el estado vacío con «Escanear RUT»', async () => {
    configure('store', () => of({ success: true, data: { fiscal_data: null } }));
    const { el } = await mount();
    expect(el.querySelector('[data-testid="fiscal-identity-empty"]')).not.toBeNull();
    expect(el.textContent).toContain('Escanear RUT');
    expect(el.textContent).not.toContain('Volver a escanear RUT');
    // Hotfix iconos: el ícono va por el slot del botón, no dentro del texto.
    const scan = Array.from(el.querySelectorAll('app-button')).find((b) =>
      b.textContent?.includes('Escanear RUT'),
    )!;
    expect(scan.querySelector('.btn-icon app-icon')).not.toBeNull();
    expect(scan.querySelector('.btn-text app-icon')).toBeNull();
    expect(scan.querySelector('.btn-text')!.textContent!.trim()).toBe('Escanear RUT');
  });

  it('si la carga falla muestra el error con «Reintentar» y reintenta', async () => {
    let fail = true;
    configure('store', () =>
      fail
        ? throwError(() => ({ status: 500, error: { message: 'Servidor caído' } }))
        : of({ success: true, data: { fiscal_data: SAVED } }),
    );
    const { fixture, panel, el } = await mount();
    expect(el.querySelector('[data-testid="fiscal-identity-error"]')).not.toBeNull();
    const retry = Array.from(el.querySelectorAll('app-button')).find((b) =>
      b.textContent?.includes('Reintentar'),
    )!;
    expect(retry.querySelector('.btn-icon app-icon')).not.toBeNull();
    expect(retry.querySelector('.btn-text app-icon')).toBeNull();

    fail = false;
    panel.load();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="fiscal-identity-error"]')).toBeNull();
    expect(el.querySelector('[data-testid="fiscal-identity-name"]')!.textContent!.trim()).toBe(
      SAVED.legal_name,
    );
  });

  it('en modo fiscal organizacional lee y muestra lo guardado (respuesta plana)', async () => {
    configure('organization', () => of({ fiscal_data: SAVED }));
    const { el } = await mount();
    expect(getSpy).toHaveBeenCalledWith('organization');
    expect(chipCodes(el)).toEqual(['O-14', 'R-99-PN']);
    expect(el.querySelector('[data-testid="fiscal-identity-name"]')!.textContent!.trim()).toBe(
      SAVED.legal_name,
    );
  });
});

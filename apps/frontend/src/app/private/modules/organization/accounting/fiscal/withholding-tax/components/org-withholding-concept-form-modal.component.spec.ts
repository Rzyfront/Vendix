import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';
import { TenantFacade } from '../../../../../../../core/store/tenant/tenant.facade';
import { SelectorComponent } from '../../../../../../../shared/components/index';
import { AccountCodeSelectComponent } from '../../../../../store/products/components/account-code-select.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { invalidateAccountMappingCache } from '../../../../../../../shared/utils/account-mapping-cache';
import { OrgAccountingService } from '../../../services/org-accounting.service';

import { OrgWithholdingConceptFormModalComponent } from './org-withholding-concept-form-modal.component';
import { OrgWithholdingConcept } from '../interfaces/org-withholding.interface';

/**
 * r8 H13 — Como contador de la organización, quiero elegir la cuenta del
 * concepto de retención con el selector del PUC (solo la rama de su tipo) y
 * poder quitarla, para que vuelva a la cuenta por defecto del mapeo.
 */
describe('OrgWithholdingConceptFormModalComponent · cuenta del concepto (r8 H13)', () => {
  const concept: OrgWithholdingConcept = {
    id: 9,
    code: 'RF-01',
    name: 'Honorarios',
    rate: 0.1,
    min_uvt_threshold: 0,
    applies_to: 'service',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
    account_code: '236515',
    is_active: true,
    created_at: '2026-01-01',
  };

  const getAccountMappings = jasmine.createSpy('getAccountMappings');

  function setup(value: OrgWithholdingConcept | null, storeId: string | null = null, status?: string) {
    getAccountMappings.calls.reset();
    invalidateAccountMappingCache();
    getAccountMappings.and.returnValue(
      of({
        data: [
          { mapping_key: 'withholding.practiced.retefuente_payable', account_code: '236540', effective_account_code: '236540', effective_account_name: 'Compras', account_status: status },
          { mapping_key: 'withholding.practiced.reteiva_payable', account_code: '236705', effective_account_code: '236705', effective_account_name: 'Retención de IVA' },
        ],
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: OrgAccountingService, useValue: { getAccountMappings } },
        { provide: AuthFacade, useValue: { userOrganization: () => ({ id: 1 }) } },
        {
          provide: TenantFacade,
          useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrgWithholdingConceptFormModalComponent);
    fixture.componentRef.setInput('storeId', storeId);
    fixture.componentRef.setInput('concept', value);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    const emitted: unknown[] = [];
    fixture.componentInstance.save.subscribe((dto) => emitted.push(dto));
    return { component: fixture.componentInstance, emitted, fixture };
  }

  it('al vaciar la cuenta de un concepto existente envía null', () => {
    const { component, emitted } = setup(concept);
    expect(component.form.controls['account_code'].value).toBe('236515');
    component.form.controls['account_code'].setValue(null);
    component.onSubmit();
    expect((emitted[0] as { account_code?: string | null }).account_code).toBeNull();
  });

  it('al crear sin cuenta no la envía', () => {
    const { component, emitted } = setup(null);
    component.form.patchValue({ code: 'RF-02', name: 'Compras', rate_pct: 2.5, applies_to: 'purchase' });
    component.onSubmit();
    expect('account_code' in (emitted[0] as object)).toBeFalse();
  });

  it('QUI-1417: «Aplica a» es una lista en español, se debe elegir y envía el valor que acepta el servidor', () => {
    const { component, emitted, fixture } = setup(null);
    const labels = fixture.debugElement
      .queryAll(By.directive(SelectorComponent))
      .map((s) => (s.componentInstance as SelectorComponent).label());
    expect(labels).toEqual(['Tipo de Retención *', 'Tipo de tercero al que aplica', 'Aplica a *']);
    expect(component.appliesToOptions.map((o) => o.label)).toEqual([
      'Compras', 'Servicios', 'Arrendamientos', 'Honorarios', 'Otros',
    ]);

    component.form.patchValue({ code: 'SAL', name: 'Salarios y pagos laborales', rate_pct: 0 });
    component.onSubmit();
    expect(emitted).toEqual([]);

    const otros = component.appliesToOptions.find((o) => o.label === 'Otros')!;
    component.form.controls['applies_to'].setValue(String(otros.value));
    component.onSubmit();
    expect(emitted[0]).toEqual(
      jasmine.objectContaining({ applies_to: 'other', withholding_type: 'retefuente' }),
    );
  });

  it('el selector solo ofrece la rama del tipo y cambiar el tipo quita una cuenta ajena', () => {
    const { component } = setup(concept);
    expect(component.withholdingAccountPrefixes()).toEqual(['2365']);
    component.form.controls['withholding_type'].setValue('reteiva');
    expect(component.withholdingAccountPrefixes()).toEqual(['2367']);
    expect(component.form.controls['account_code'].value).toBeNull();
  });

  /** L52 + L48 — plantilla real: el selector recibe `storeId`, prefijos y el mapeo por defecto. */
  function accountSelect(fixture: ReturnType<typeof setup>['fixture']): AccountCodeSelectComponent {
    return fixture.debugElement.query(By.directive(AccountCodeSelectComponent))
      .componentInstance as AccountCodeSelectComponent;
  }

  it('L48: el storeId del padre llega al selector y los mapeos se piden de esa tienda', () => {
    const { fixture } = setup(null, '7');
    const select = accountSelect(fixture);
    expect(select.storeId()).toBe(7);
    expect(select.scope()).toBe('organization');
    expect(getAccountMappings).toHaveBeenCalledWith({ store_id: 7 });
  });

  it('QUI-1238: volver a abrir el formulario no repite la petición de Mapeos', () => {
    setup(null, '7');
    const again = TestBed.createComponent(OrgWithholdingConceptFormModalComponent);
    again.componentRef.setInput('storeId', '7');
    again.detectChanges();
    expect(getAccountMappings).toHaveBeenCalledTimes(1);
    expect(again.componentInstance.defaultAccount()?.code).toBe('236540');
  });

  it('L48: sin tienda activa el selector no recibe storeId', () => {
    const { fixture } = setup(null, null);
    expect(accountSelect(fixture).storeId()).toBeNull();
    expect(getAccountMappings).toHaveBeenCalledWith(undefined);
  });

  it('L46/L52: lee «Por defecto» con la cuenta del mapeo según el tipo y los prefijos de su rama', () => {
    const { component, fixture } = setup(null);
    expect(accountSelect(fixture).allowedPrefixes()).toEqual(['2365']);
    expect(accountSelect(fixture).inheritedAccount()).toEqual({ code: '236540', name: 'Compras' });
    component.form.controls['withholding_type'].setValue('reteiva');
    fixture.detectChanges();
    expect(accountSelect(fixture).allowedPrefixes()).toEqual(['2367']);
    expect(accountSelect(fixture).inheritedAccount()).toEqual({ code: '236705', name: 'Retención de IVA' });
  });

  it('R4: con la cuenta del mapeo bloqueada no la ofrece como default y avisa en rojo', () => {
    const { component, fixture } = setup(null, null, 'not_postable');
    expect(component.defaultAccount()).toBeNull();
    expect(accountSelect(fixture).inheritedAccount()).toBeNull();
    const alert = (fixture.nativeElement as HTMLElement).querySelector('p.text-error[role="alert"]');
    expect(alert?.textContent?.trim()).toBe(
      'La cuenta por defecto no sirve: los asientos irán a Partidas por clasificar. Corrígela en Mapeos.',
    );
  });

  it('L49: la ayuda de la cuenta es una sola frase de hasta 250 caracteres', () => {
    const { fixture } = setup(null);
    const help = (fixture.nativeElement as HTMLElement).querySelector('app-account-code-select')?.textContent ?? '';
    const text = help.replace(/\s+/g, ' ');
    const sentence = text.match(/Subcuenta de retenciones[^]*?Mapeos\./)?.[0] ?? '';
    expect(sentence.length).toBeGreaterThan(0);
    expect(sentence.length).toBeLessThanOrEqual(250);
    expect(sentence.slice(0, -1)).not.toMatch(/\. /);
  });
});

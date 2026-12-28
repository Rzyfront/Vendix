import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { ChangeFiscalScopeWizardComponent } from './change-fiscal-scope-wizard.component';
import {
  FiscalScopePreview,
  FiscalScopeTransferSummary,
  FiscalScopeWizardService,
  OperatingScopeValue,
} from '../services/fiscal-scope.service';
import { OperatingScopeWizardService } from '../../operating-scope/services/operating-scope.service';

/**
 * QUI-1451 · Como dueño, en Configuración › Modo fiscal, quiero ver qué cambia,
 * qué se conserva y qué falta antes de facturar como una sola empresa.
 */
describe('ChangeFiscalScopeWizardComponent (QUI-1451)', () => {
  let fixture: ComponentFixture<ChangeFiscalScopeWizardComponent>;
  let wizard: ChangeFiscalScopeWizardComponent;
  let service: { preview: jasmine.Spy; apply: jasmine.Spy; schedule: jasmine.Spy };
  let operating: { preview: jasmine.Spy; apply: jasmine.Spy };

  const transfer: FiscalScopeTransferSummary = {
    nit: '900111222',
    nit_options: [
      { nit: '800333444', label: 'El de la organización' },
      { nit: '900111222', label: 'El de la tienda «Norte»' },
    ],
    principal_store_id: 1,
    principal_options: [
      { store_id: 1, store_name: 'Norte', enabled_documents: ['facturación electrónica'], certificate_expiry: null },
      { store_id: 2, store_name: 'Sur', enabled_documents: ['facturación electrónica'], certificate_expiry: null },
    ],
    changes: ['Todas las tiendas facturan como una sola empresa.'],
    conserved: ['La numeración de cada tienda.'],
    missing: [{ message: 'Asignar una numeración a «Sur».', link: '/admin/invoicing/resolutions' }],
    numberings: [{ store_name: 'Norte', document: 'Factura', prefix: 'NOR', last_number: 37 }],
    certificate_expiry: null,
  };
  const preview = (...codes: string[]): FiscalScopePreview => ({
    organization_id: 7,
    current_fiscal_scope: 'STORE',
    target_fiscal_scope: 'ORGANIZATION',
    current_operating_scope: 'ORGANIZATION',
    direction: 'UP',
    can_apply: codes.length === 0,
    warnings: [],
    blockers: codes.map((code) => ({
      code: `FISCAL_SCOPE_${code}`,
      message: `Mensaje ${code}`,
      details: { remediation_link: '/admin/stores' },
    })),
    transfer,
    schedulable_for: null,
  });
  const result = {
    organization_id: 7,
    previous_fiscal_scope: 'STORE',
    new_fiscal_scope: 'ORGANIZATION',
    audit_log_id: 1,
    applied_at: '2027-02-01T12:00:00Z',
    forced: false,
  };
  const text = () => document.body.textContent ?? '';
  const find = (id: string) => document.querySelector(`[data-testid="${id}"]`);

  function open(first: FiscalScopePreview, operating_scope: OperatingScopeValue = 'ORGANIZATION') {
    service.preview.and.returnValue(of(first));
    fixture = TestBed.createComponent(ChangeFiscalScopeWizardComponent);
    wizard = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('currentScope', 'STORE');
    fixture.componentRef.setInput('targetScope', 'ORGANIZATION');
    fixture.componentRef.setInput('operatingScope', operating_scope);
    fixture.detectChanges();
    wizard.goToPreview();
    fixture.detectChanges();
  }

  beforeEach(() => {
    service = {
      preview: jasmine.createSpy('preview'),
      apply: jasmine.createSpy('apply').and.returnValue(of(result)),
      schedule: jasmine.createSpy('schedule'),
    };
    operating = {
      preview: jasmine
        .createSpy('operatingPreview')
        .and.returnValue(of({ can_apply: true, blockers: [], warnings: [] })),
      apply: jasmine.createSpy('operatingApply').and.returnValue(of({})),
    };
    TestBed.configureTestingModule({
      imports: [ChangeFiscalScopeWizardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: FiscalScopeWizardService, useValue: service },
        { provide: OperatingScopeWizardService, useValue: operating },
      ],
    });
  });

  afterEach(() => fixture.destroy());

  it('muestra qué cambia, qué se conserva con su número y qué falta', () => {
    open(preview());
    expect(find('what-changes')?.textContent).toContain('una sola empresa');
    expect(find('what-stays')?.textContent).toContain('NOR37');
    expect(find('what-is-missing')?.textContent).toContain('Asignar una numeración');
    expect(wizard.canApply()).toBeTrue();
  });

  it('pide la tienda principal y vuelve a revisar con la elegida', () => {
    open(preview('PRINCIPAL_STORE_REQUIRED'));
    expect(find('principal-choice')?.textContent).toContain('Sur');
    expect(find('blockers')).toBeNull();
    expect(wizard.canApply()).toBeFalse();

    service.preview.and.returnValue(of(preview()));
    wizard.choosePrincipal(2);
    expect(service.preview.calls.mostRecent().args[2]).toEqual({ principal_store_id: 2 });
    wizard.applyChange();
    expect(service.apply).toHaveBeenCalledOnceWith('ORGANIZATION', '', false, {
      principal_store_id: 2,
    });
  });

  it('pide confirmar el NIT; al cambiarlo olvida la tienda elegida antes', () => {
    open(preview('NIT_CONFIRMATION_REQUIRED'));
    expect(find('nit-choice')?.textContent).toContain('800333444');
    wizard.choosePrincipal(1);
    wizard.chooseNit('900111222');
    expect(service.preview.calls.mostRecent().args[2]).toEqual({ nit: '900111222' });
  });

  it('cada bloqueo dice qué hacer y lleva al lugar, sin códigos', () => {
    open(preview('DIFFERENT_NIT_STORES', 'ALGO_NUEVO'));
    expect(find('blockers')?.textContent).toContain('Hay una tienda con otro NIT');
    expect(find('blockers')?.querySelector('a')?.getAttribute('href')).toBe('/admin/stores');
    expect(text()).not.toContain('FISCAL_SCOPE_');
  });

  it('si este mes ya se facturó, ofrece programarlo', () => {
    open({ ...preview('NOT_PERIOD_START'), schedulable_for: '2027-02-01' });
    expect(find('schedule-offer')?.textContent).toContain('1 de febrero de 2027');
    expect(find('blockers')).toBeNull();

    const change = { id: 1, scheduled_for: '2027-02-01', status: 'pending', pending: [] };
    service.schedule.and.returnValue(of(change));
    wizard.scheduleChange();
    fixture.detectChanges();
    expect(service.apply).not.toHaveBeenCalled();
    expect(text()).toContain('Quedó listo para el 1 de febrero de 2027');
  });

  it('cambia primero la forma de trabajar y después revisa la de facturar', () => {
    open(preview('INVALID_COMBINATION'), 'STORE');
    expect(find('operating-first')?.textContent).toContain('se aplica de una vez');
    const done = jasmine.createSpy('operatingApplied');
    wizard.operatingApplied.subscribe(done);

    service.preview.and.returnValue(of(preview()));
    wizard.changeOperatingScope();
    fixture.detectChanges();
    expect(operating.apply).toHaveBeenCalledOnceWith('ORGANIZATION', '');
    expect(done).toHaveBeenCalledTimes(1);
    expect(find('operating-first')).toBeNull();
    expect(service.apply).not.toHaveBeenCalled();
    expect(wizard.canApply()).toBeTrue();
  });

  it('si algo aparece al confirmar, no cambia nada y lo muestra', () => {
    open(preview());
    const { blockers } = preview('PENDING_PAYROLL_RUNS');
    service.apply.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { details: { blockers } } })),
    );
    wizard.applyChange();
    fixture.detectChanges();
    expect(find('blockers')?.textContent).toContain('Nóminas sin terminar');
    expect(wizard.applyError()).toContain('No se cambió nada');
  });

  it('sin respuesta del servidor pide revisar el modo real', () => {
    open(preview());
    const unconfirmed = jasmine.createSpy('outcomeUnconfirmed');
    wizard.outcomeUnconfirmed.subscribe(unconfirmed);
    service.apply.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    wizard.applyChange();
    expect(unconfirmed).toHaveBeenCalledTimes(1);
    expect(wizard.applyError()).toContain('Revisa cuál es el modo actual');
  });
});

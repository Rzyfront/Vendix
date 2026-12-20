import { CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';
import { provideMockStore } from '@ngrx/store/testing';
import { of, throwError } from 'rxjs';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { DianConfigFormComponent } from '../../../../../../../shared/components/forms/dian-config-form/dian-config-form.component';
import { DianEnablementInheritancePanelComponent } from '../../../../../../../shared/components/dian/dian-enablement-inheritance-panel/dian-enablement-inheritance-panel.component';
import { DianConfigApiService } from '../../../../../../../shared/services/dian';
import { FiscalOperationsService } from '../../../../../fiscal-operations/services/fiscal-operations.service';
import { ActivationSoftwareStepComponent } from './activation-software-step.component';

describe('ActivationSoftwareStepComponent identidad fiscal (C7)', () => {
  const update = jasmine.createSpy('updateDianConfig');
  const create = jasmine.createSpy('createDianConfig');

  function setup(
    config: Record<string, unknown> | null,
    fiscal: Record<string, unknown> | null = { nit: '900999888', nit_dv: '3', nit_type: 'NIT', legal_name: 'Acme SAS' },
    read: () => unknown = () => of({ fiscal_data: fiscal }),
  ) {
    update.calls.reset();
    create.calls.reset();
    update.and.returnValue(of({}));
    create.and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
        { provide: DianConfigApiService, useValue: { updateDianConfig: update, createDianConfig: create } },
        {
          provide: FiscalOperationsService,
          useValue: {
            getFiscalDataSettings: read,
          },
        },
      ],
    }).overrideComponent(ActivationSoftwareStepComponent, {
      remove: { imports: [DianEnablementInheritancePanelComponent] },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(ActivationSoftwareStepComponent);
    fixture.componentRef.setInput('context', {
      scope: 'store',
      readOnly: false,
      readOnlyReason: null,
      legalDataComplete: true,
      axis: null,
      config,
    });
    fixture.detectChanges();
    return fixture;
  }

  const oldConfig = {
    id: 5,
    name: 'DIAN',
    nit: '800111222',
    nit_dv: '1',
    nit_type: 'CC',
    environment: 'test',
    software_id: 'abc',
  };

  it('con configuracion existente precarga NIT, DV y tipo desde la identidad fiscal', () => {
    const fixture = setup(oldConfig);
    const initial = fixture.componentInstance.initial();
    expect(initial?.nit).toBe('900999888');
    expect(initial?.nit_dv).toBe('3');
    expect(initial?.nit_type).toBe('NIT');
    expect(initial?.software_id).toBe('abc');
  });

  it('el formulario va bloqueado y muestra el enlace Editar en Identidad fiscal', () => {
    const fixture = setup(oldConfig);
    const form = fixture.debugElement.children
      .flatMap(function walk(d): any[] { return [d, ...d.children.flatMap(walk)]; })
      .map((d) => d.componentInstance)
      .find((c) => c instanceof DianConfigFormComponent) as DianConfigFormComponent;
    expect(form.identityLocked()).toBe(true);
    const link = (fixture.nativeElement as HTMLElement).querySelector('a[href="/admin/fiscal/identity"]');
    expect(link?.textContent).toContain('Editar en Identidad fiscal');
  });

  it('el escaner no aplica nit ni nit_dv', () => {
    const fixture = setup(oldConfig);
    const field = <T>(value: T) => ({ value, confidence: 1 }) as any;
    fixture.componentInstance.onScanConfirmed({
      name: field(null),
      nit: field('111111111'),
      nit_dv: field('9'),
      software_id: field('sw-1'),
      software_pin: field(null),
      test_set_id: field(null),
    } as any);
    fixture.detectChanges();
    fixture.componentInstance.save();
    const body = update.calls.mostRecent().args[1];
    expect(body.nit).toBe('900999888');
    expect(body.nit_dv).toBe('3');
    expect(body.software_id).toBe('sw-1');
  });

  it('guarda enviando los valores de la identidad fiscal', () => {
    const fixture = setup(oldConfig);
    fixture.componentInstance.save();
    expect(update).toHaveBeenCalledWith(
      5,
      jasmine.objectContaining({ nit: '900999888', nit_dv: '3', nit_type: 'NIT' }),
    );
  });

  describe('identidad sin NIT (H6)', () => {
    const noNit = { nit: '', nit_dv: '', nit_type: 'NIT', legal_name: 'Acme SAS' };
    const saveButton = (fixture: any) =>
      (fixture.nativeElement as HTMLElement).querySelector('app-button[variant="primary"]') as any;

    it('muestra el aviso, deshabilita Guardar y no llama al API', () => {
      const fixture = setup({ ...oldConfig, nit: '', nit_dv: '' }, noNit);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const banner = el.querySelector('[data-testid="dian-identity-missing"]');
      expect(banner).not.toBeNull();
      expect(banner?.getAttribute('heading')).toBe('Completa tu NIT en Identidad fiscal');
      expect(fixture.componentInstance.identityHasNit()).toBe(false);
      fixture.componentInstance.save();
      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it('con NIT no muestra el aviso y guarda', () => {
      const fixture = setup(oldConfig);
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="dian-identity-missing"]')).toBeNull();
      fixture.componentInstance.save();
      expect(update).toHaveBeenCalled();
    });
  });

  describe('lectura de la identidad falla (H9)', () => {
    const saveDisabled = (fixture: any): boolean =>
      fixture.debugElement
        .queryAll(By.directive(ButtonComponent))
        .map((d: any) => d.componentInstance as ButtonComponent)
        .find((b: ButtonComponent) => b.variant() === 'primary')!
        .disabled();
    const retryButton = (fixture: any) =>
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="dian-identity-load-error"] app-button',
      ) as HTMLElement | null;

    function setupFailing() {
      let fail = true;
      const read = () => (fail ? throwError(() => new Error('red')) : of({ fiscal_data: { nit: '900999888', nit_dv: '3', nit_type: 'NIT', legal_name: 'Acme SAS' } }));
      const fixture = setup(oldConfig, null, read);
      fixture.detectChanges();
      return { fixture, recover: () => (fail = false) };
    }

    it('muestra el error con Reintentar, deshabilita Guardar y no guarda con el NIT viejo', () => {
      const { fixture } = setupFailing();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="dian-identity-load-error"]')).not.toBeNull();
      expect(retryButton(fixture)?.textContent).toContain('Reintentar');
      expect(el.querySelector('[data-testid="dian-identity-missing"]')).toBeNull();
      expect(saveDisabled(fixture)).toBeTrue();
      fixture.componentInstance.save();
      expect(update).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it('Reintentar con exito vuelve a leer la identidad y habilita Guardar', () => {
      const { fixture, recover } = setupFailing();
      recover();
      fixture.componentInstance.retryIdentity();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="dian-identity-load-error"]')).toBeNull();
      expect(saveDisabled(fixture)).toBeFalse();
      fixture.componentInstance.save();
      expect(update).toHaveBeenCalledWith(5, jasmine.objectContaining({ nit: '900999888' }));
    });
  });
});

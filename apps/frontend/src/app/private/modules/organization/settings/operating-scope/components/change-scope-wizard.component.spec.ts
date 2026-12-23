import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { ChangeScopeWizardComponent } from './change-scope-wizard.component';
import {
  OperatingScopePreview,
  OperatingScopeWizardService,
} from '../services/operating-scope.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * QUI-1269. Como administrador, en Configuración › Modo operativo, quiero que
 * el asistente confirme el cambio o explique qué lo impide.
 */
describe('ChangeScopeWizardComponent (QUI-1269)', () => {
  let fixture: ComponentFixture<ChangeScopeWizardComponent>;
  let wizard: ChangeScopeWizardComponent;
  let service: { preview: jasmine.Spy; apply: jasmine.Spy; getCurrent: jasmine.Spy };
  let applied: jasmine.Spy;

  const preview = (
    overrides: Partial<OperatingScopePreview> = {},
  ): OperatingScopePreview => ({
    organization_id: 7,
    current_scope: 'ORGANIZATION',
    target_scope: 'STORE',
    is_partner: false,
    direction: 'DOWN',
    can_apply: true,
    warnings: [],
    blockers: [],
    ...overrides,
  });
  const state = (current: string) => ({
    current,
    is_partner: false,
    account_type: null,
    editable: true,
    audit_log_recent: [
      { id: 55, new_value: current, changed_at: '2026-12-17T10:00:00Z' },
    ],
  });
  const failWith = (status: number, error: unknown = null) =>
    service.apply.and.returnValue(
      throwError(() => new HttpErrorResponse({ status, error })),
    );

  beforeEach(() => {
    jasmine.clock().install();
    service = {
      preview: jasmine.createSpy('preview').and.returnValue(of(preview())),
      apply: jasmine.createSpy('apply'),
      getCurrent: jasmine.createSpy('getCurrent'),
    };
    TestBed.configureTestingModule({
      imports: [ChangeScopeWizardComponent],
      providers: [
        { provide: OperatingScopeWizardService, useValue: service },
        { provide: AuthFacade, useValue: { hasPermission: () => true } },
      ],
    });
    TestBed.overrideComponent(ChangeScopeWizardComponent, {
      set: { template: '', imports: [] },
    });
    fixture = TestBed.createComponent(ChangeScopeWizardComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('currentScope', 'ORGANIZATION');
    fixture.componentRef.setInput('targetScope', 'STORE');
    wizard = fixture.componentInstance;
    applied = jasmine.createSpy('applied');
    wizard.applied.subscribe(applied);
    wizard.goToPreview();
  });

  afterEach(() => jasmine.clock().uninstall());

  it('muestra los bloqueos que el servidor envía en details.blockers', () => {
    const blockers = [{ code: 'STOCK_AT_CENTRAL', message: 'Hay stock' }];
    failWith(409, { message: 'blocked', details: { blockers } });
    wizard.applyChange();

    expect(wizard.step()).toBe(2);
    expect(wizard.preview()?.blockers).toEqual(blockers);
    expect(wizard.canApply()).toBeFalse();
    expect(service.getCurrent).not.toHaveBeenCalled();
  });

  it('respuesta perdida con el cambio aplicado: confirma y avisa a la pantalla', () => {
    failWith(0);
    service.getCurrent.and.returnValues(
      of(state('ORGANIZATION')),
      of(state('STORE')),
    );
    wizard.applyChange();
    jasmine.clock().tick(1);
    expect(wizard.verifying()).toBeTrue();
    expect(wizard.applyError()).toBeNull();

    jasmine.clock().tick(3000);
    expect(wizard.verifying()).toBeFalse();
    expect(wizard.step()).toBe(4);
    expect(applied).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        previous_scope: 'ORGANIZATION',
        new_scope: 'STORE',
        audit_log_id: 55,
      }),
    );
  });

  it('respuesta perdida sin cambio: dice el modo real y deja reintentar', () => {
    failWith(0);
    service.getCurrent.and.returnValue(of(state('ORGANIZATION')));
    wizard.applyChange();
    jasmine.clock().tick(10000);

    expect(service.getCurrent).toHaveBeenCalledTimes(3);
    expect(wizard.applyError()).toContain('sigue en modo Organización');
    expect(wizard.outcomeUnknown()).toBeFalse();
    expect(wizard.canApply()).toBeTrue();
    expect(applied).not.toHaveBeenCalled();
  });

  it('no reintenta mientras comprueba, y sin comprobar solo ofrece comprobar', () => {
    failWith(0);
    const pending = new Subject<never>();
    service.getCurrent.and.returnValue(pending);
    wizard.applyChange();
    jasmine.clock().tick(1);
    wizard.applyChange();
    expect(service.apply).toHaveBeenCalledTimes(1);

    pending.error(new HttpErrorResponse({ status: 0 }));
    jasmine.clock().tick(10000);
    expect(wizard.outcomeUnknown()).toBeTrue();

    service.getCurrent.and.returnValue(of(state('STORE')));
    wizard.checkRealScope();
    jasmine.clock().tick(1);
    expect(wizard.outcomeUnknown()).toBeFalse();
    expect(wizard.step()).toBe(4);
  });

  it('un error del servidor no se presenta como falla de conexión', () => {
    failWith(503, { error_code: 'SYS_BUSY_001' });
    service.getCurrent.and.returnValue(of(state('ORGANIZATION')));
    wizard.applyChange();
    jasmine.clock().tick(10000);

    expect(service.getCurrent).toHaveBeenCalledTimes(1);
    expect(wizard.applyError()).toContain(
      'El sistema está ocupado y no se cambió nada. La organización sigue en modo Organización',
    );
    expect(wizard.applyError()).not.toContain('Se perdió la respuesta');
  });

  it('al cerrar tras una respuesta perdida pide releer el modo; si hubo respuesta, no', () => {
    const closed = jasmine.createSpy('closedUnconfirmed');
    wizard.closedUnconfirmed.subscribe(closed);
    service.getCurrent.and.returnValue(of(state('ORGANIZATION')));

    failWith(503, { error_code: 'SYS_BUSY_001' });
    wizard.applyChange();
    jasmine.clock().tick(10000);
    wizard.closeWizard();
    expect(closed).not.toHaveBeenCalled();

    jasmine.clock().tick(1000);
    wizard.goToPreview();
    failWith(0);
    wizard.applyChange();
    jasmine.clock().tick(10000);
    wizard.closeWizard();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('no ofrece forzar cuando el bloqueo es el modo fiscal', () => {
    const blocked = (code: string) =>
      wizard.preview.set(
        preview({ can_apply: false, blockers: [{ code, message: code }] }),
      );
    blocked('STOCK_AT_CENTRAL');
    expect(wizard.canShowForceOption()).toBeTrue();
    blocked('OPERATING_SCOPE_FISCAL_COMBINATION_INVALID');
    expect(wizard.canShowForceOption()).toBeFalse();
  });

  it('si se cerró el asistente, la pantalla igual se entera del cambio', () => {
    failWith(0);
    service.getCurrent.and.returnValue(of(state('STORE')));
    wizard.applyChange();
    wizard.isOpen.set(false);
    jasmine.clock().tick(1);

    expect(applied).toHaveBeenCalledTimes(1);
    expect(wizard.step()).toBe(2);
  });
});

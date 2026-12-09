import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import {
  TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS,
  injectTemplateVariableValidation,
  readTemplateVariableIssues,
} from './template-variable-validation';
import type {
  TemplateVariableValidation,
  TemplateVariableValidationRequest,
} from './template-variables.model';
import { TemplateVariablesService } from './template-variables.service';

const ISSUE = {
  key: 'orden.numero_malo',
  field: 'body_html',
  index: 3,
  line: 1,
  column: 4,
  message: 'La variable «orden.numero_malo» no existe para las plantillas de correo.',
};

@Component({ standalone: true, template: '' })
class EditorComponent {
  readonly body = signal<string | null>(null);
  readonly validation = injectTemplateVariableValidation(() => {
    const body = this.body();
    return body === null
      ? null
      : ({ channel: 'email', texts: [{ field: 'body_html', text: body }] } satisfies TemplateVariableValidationRequest);
  }, 50);
}

describe('injectTemplateVariableValidation (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<EditorComponent>;
  let service: jasmine.SpyObj<TemplateVariablesService>;

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 8));
    service = jasmine.createSpyObj<TemplateVariablesService>('TemplateVariablesService', ['validate', 'catalog']);
    TestBed.configureTestingModule({
      imports: [EditorComponent],
      providers: [{ provide: TemplateVariablesService, useValue: service }],
    });
    fixture = TestBed.createComponent(EditorComponent);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  const state = () => fixture.componentInstance.validation;

  function type(text: string | null): void {
    fixture.componentInstance.body.set(text);
    TestBed.flushEffects();
  }

  it('stays idle while there is nothing to check', () => {
    expect(state().status()).toBe('idle');
    expect(state().blocksSave()).toBeFalse();
    expect(service.validate).not.toHaveBeenCalled();
  });

  it('asks the backend validator once the person stops typing and blocks saving on invalid variables', () => {
    service.validate.and.returnValue(of({ valid: false, issues: [ISSUE] }));
    type('<p>{{orden.numero_malo}}</p>');
    expect(state().status()).toBe('checking');
    // A pending check never disables Guardar (no flicker while typing).
    expect(state().blocksSave()).toBeFalse();
    expect(state().saveBlockedReason()).toBe('');

    jasmine.clock().tick(51);
    expect(service.validate).toHaveBeenCalledOnceWith({
      channel: 'email',
      texts: [{ field: 'body_html', text: '<p>{{orden.numero_malo}}</p>' }],
    });
    expect(state().status()).toBe('invalid');
    expect(state().issues()).toEqual([ISSUE]);
    expect(state().blocksSave()).toBeTrue();
    expect(state().saveBlockedReason()).toBe('Corrige la variable que no existe antes de guardar.');
  });

  it('H10 · a legacy invalid variable is a warning: it does not block saving, a new one does', () => {
    const legacy = { ...ISSUE, legacy: true };
    service.validate.and.returnValue(of({ valid: true, issues: [legacy] }));
    type('<p>{{orden.numero_malo}}</p>');
    jasmine.clock().tick(51);
    expect(state().status()).toBe('valid');
    expect(state().blocksSave()).toBeFalse();
    expect(state().saveBlockedReason()).toBe('');
    expect(state().legacyIssues()).toEqual([legacy]);
    expect(state().blockingIssues()).toEqual([]);

    const fresh = { ...ISSUE, key: 'orden.otra', index: 20 };
    service.validate.and.returnValue(of({ valid: false, issues: [legacy, fresh] }));
    type('<p>{{orden.numero_malo}} {{orden.otra}}</p>');
    jasmine.clock().tick(51);
    expect(state().status()).toBe('invalid');
    expect(state().blocksSave()).toBeTrue();
    expect(state().blockingIssues()).toEqual([fresh]);
    expect(state().legacyIssues()).toEqual([legacy]);
    expect(state().saveBlockedReason()).toBe('Corrige la variable que no existe antes de guardar.');
  });

  it('frees Guardar when the variables are fixed', () => {
    service.validate.and.returnValue(of({ valid: false, issues: [ISSUE, { ...ISSUE, index: 9 }] }));
    type('a');
    jasmine.clock().tick(51);
    expect(state().saveBlockedReason()).toBe('Corrige las 2 variables que no existen antes de guardar.');

    service.validate.and.returnValue(of({ valid: true, issues: [] }));
    type('<p>{{customer.first_name}}</p>');
    jasmine.clock().tick(51);
    expect(state().status()).toBe('valid');
    expect(state().issues()).toEqual([]);
    expect(state().blocksSave()).toBeFalse();
    expect(state().saveBlockedReason()).toBe('');
  });

  it('only sends the last text when typing fast, and ignores a late answer', () => {
    const slow = new Subject<TemplateVariableValidation>();
    service.validate.and.returnValues(slow, of({ valid: true, issues: [] }));
    type('a');
    jasmine.clock().tick(20);
    type('ab');
    jasmine.clock().tick(51);
    expect(service.validate).toHaveBeenCalledTimes(1);
    expect(service.validate.calls.mostRecent().args[0].texts?.[0].text).toBe('ab');

    type('abc');
    jasmine.clock().tick(51);
    slow.next({ valid: false, issues: [ISSUE] });
    expect(state().status()).toBe('valid');
  });

  it('does not block saving when the check is unavailable (the save validates again)', () => {
    service.validate.and.returnValue(throwError(() => new Error('offline')));
    type('a');
    jasmine.clock().tick(51);
    expect(state().status()).toBe('unavailable');
    expect(state().blocksSave()).toBeFalse();
  });

  it('settled() waits for the pending check and answers right away when nothing is pending', async () => {
    service.validate.and.returnValue(of({ valid: true, issues: [] }));
    expect(await state().settled()).toBe('idle');

    type('a');
    const settled = state().settled();
    jasmine.clock().tick(51);
    TestBed.flushEffects();
    expect(await settled).toBe('valid');
    expect(await state().settled()).toBe('valid');
  });

  it('goes back to idle and clears the issues when the request disappears', () => {
    service.validate.and.returnValue(of({ valid: false, issues: [ISSUE] }));
    type('a');
    jasmine.clock().tick(51);
    type(null);
    expect(state().status()).toBe('idle');
    expect(state().issues()).toEqual([]);
  });
  it('r11 H3 · a check that does not answer becomes unavailable after the timeout, and settled() resolves', async () => {
    service.validate.and.returnValue(new Subject<TemplateVariableValidation>().asObservable());
    type('<p>{{store.name}}</p>');
    const settled = state().settled();
    jasmine.clock().tick(51 + TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS);
    expect(state().status()).toBe('unavailable');
    expect(await settled).toBe('unavailable');
    expect(state().blocksSave()).toBeFalse();
  });

  it('r11 H3 · retry() asks again with the same content', () => {
    service.validate.and.returnValue(throwError(() => new Error('offline')));
    type('<p>{{store.name}}</p>');
    jasmine.clock().tick(51);
    expect(state().status()).toBe('unavailable');

    service.validate.and.returnValue(of({ valid: true, issues: [] }));
    state().retry();
    TestBed.flushEffects();
    jasmine.clock().tick(51);
    expect(service.validate).toHaveBeenCalledTimes(2);
    expect(state().status()).toBe('valid');
  });

  it('r11 H3 · the issues of a save 422 are marked like the live check ones', () => {
    const error = { status: 422, error: { error_code: 'TEMPLATE_VARIABLE_INVALID_001', details: { issues: [ISSUE], issues_total: 3 } } };
    expect(state().reportServerIssues(error)).toBeTrue();
    expect(state().status()).toBe('invalid');
    expect(state().blockingIssues()).toEqual([ISSUE]);
    expect(state().hiddenIssueCount()).toBe(2);
    expect(state().blocksSave()).toBeTrue();

    expect(state().reportServerIssues({ status: 500, error: { message: 'boom' } })).toBeFalse();
    expect(readTemplateVariableIssues(null)).toBeNull();
  });
});

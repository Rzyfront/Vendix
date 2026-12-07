import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { WORKFLOW_ACTION_CATALOG, WorkflowActionInputSpec } from '../../../../../../shared/workflows/contract/workflow-contract';
import { actionTokenOptions, vendixActionOptions } from '../workflow-editor-triggers.utils';
import { of } from 'rxjs';
import { TemplateAssignmentService } from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { ActionMapEditorComponent } from './action-map-editor.component';

describe('ActionMapEditorComponent', () => {
  let fixture: ComponentFixture<ActionMapEditorComponent>;

  const render = (action: keyof typeof WORKFLOW_ACTION_CATALOG, map = {}) => {
    fixture = TestBed.createComponent(ActionMapEditorComponent);
    fixture.componentRef.setInput('action', action);
    fixture.componentRef.setInput('map', map);
    fixture.componentRef.setInput('fields', [{ key: 'monto', label: 'Monto', type: 'money' }]);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ActionMapEditorComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
      ],
    });
  });

  const registerEmail = () =>
    TestBed.inject(TemplateAssignmentService).registerSource('email', {
      toggleLabel: 'Enviar este correo',
      selectorLabel: 'Plantilla de correo',
      manageRoute: '/admin/marketing/email-templates',
      list: () => of([{ id: 12, name: 'Bienvenida' }]),
    });

  it('the send-template node uses the shared <app-template-assignment> with its switch (scope workflow_node)', () => {
    registerEmail();
    fixture = TestBed.createComponent(ActionMapEditorComponent);
    fixture.componentRef.setInput('action', 'vendix.email.send_template');
    fixture.componentRef.setInput('map', { node_key: 'n_ab12', to: 'a@b.co' });
    fixture.componentRef.setInput('definitionId', 31);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const picker = el.querySelector('[data-testid="template-picker"]');
    expect(picker).not.toBeNull();
    const shared = picker!.querySelector('[data-testid="template-assignment"]');
    expect(shared).not.toBeNull();
    expect(picker!.textContent).toContain('Enviar este correo');
    expect(Array.from(picker!.querySelectorAll('option')).map((o) => o.textContent?.trim())).toContain('Bienvenida');
    expect(fixture.componentInstance.templateScopeRef()).toBe('31:n_ab12');
    expect(el.textContent).toContain('Para (correo)');
  });

  it('gives a new send-template node a stable node_key', () => {
    registerEmail();
    fixture = TestBed.createComponent(ActionMapEditorComponent);
    const emitted: Record<string, unknown>[] = [];
    fixture.componentInstance.mapChange.subscribe((map) => emitted.push(map));
    fixture.componentRef.setInput('action', 'vendix.email.send_template');
    fixture.componentRef.setInput('map', { to: 'a@b.co' });
    fixture.componentRef.setInput('definitionId', 31);
    fixture.detectChanges();
    expect(emitted.length).toBe(1);
    expect(emitted[0]['to']).toBe('a@b.co');
    expect(String(emitted[0]['node_key'])).toMatch(/^n_[0-9a-f]{16}$/);
  });

  it('keeps the generic editor (no template selector) for other actions', () => {
    const el = render('vendix.email.send');
    expect(el.querySelector('[data-testid="template-picker"]')).toBeNull();
  });

  it('renders every registry input with its label and a required mark', () => {
    const el = render('vendix.customer.create');
    const inputs = WORKFLOW_ACTION_CATALOG['vendix.customer.create'].inputs as Record<string, WorkflowActionInputSpec>;
    const labels = Array.from(el.querySelectorAll('label')).map((l) => l.textContent ?? '');
    for (const spec of Object.values(inputs)) {
      expect(labels.some((l) => l.includes(spec.label))).toBeTrue();
    }
    const nameLabel = labels.find((l) => l.includes(inputs['first_name'].label)) ?? '';
    expect(nameLabel).toContain('*');
  });

  it('renders an enum input as a select of its values', () => {
    const entry = Object.entries(WORKFLOW_ACTION_CATALOG).find(([, spec]) =>
      Object.values(spec.inputs as Record<string, WorkflowActionInputSpec>).some((i) => i.type === 'enum'),
    );
    expect(entry).toBeDefined();
    const [name, spec] = entry!;
    const enumInput = Object.values(spec.inputs as Record<string, WorkflowActionInputSpec>).find((i) => i.type === 'enum')!;
    const el = render(name as keyof typeof WORKFLOW_ACTION_CATALOG);
    const optionTexts = Array.from(el.querySelectorAll('option')).map((o) => (o.textContent ?? '').trim());
    for (const value of enumInput.values ?? []) expect(optionTexts).toContain(value);
  });

  it('offers the request record token with its label', () => {
    const tokens = actionTokenOptions([]);
    expect(tokens).toContain({ value: '{{instance.subject_id}}', label: 'Registro de la solicitud' });
  });

  it('groups the action options by module', () => {
    const options = vendixActionOptions();
    expect(options[0].disabled).toBeTrue();
    expect(options.filter((o) => !o.disabled).length).toBe(Object.keys(WORKFLOW_ACTION_CATALOG).length);
  });
});

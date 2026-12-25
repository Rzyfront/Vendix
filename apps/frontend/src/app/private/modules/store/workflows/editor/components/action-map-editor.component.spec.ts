import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { ComponentFixture, TestBed } from '@angular/core/testing';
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
      manageRoute: '/admin/settings/templates/email',
      list: () => of([{ id: 12, name: 'Bienvenida' }]),
    });

  it('review r1 H6: «Enviar webhook» chooses its signing secret among the stored secrets (no free text)', () => {
    const el = render('vendix.webhook.send', { url: 'https://h.example.com', signing_secret: 'FIRMA' });
    const picker = el.querySelector('[data-testid="stored-credential-picker"]');
    expect(picker).not.toBeNull();
    // Required: the selector draws its own single asterisk (review r2 H13).
    expect(picker?.textContent).toContain('Secreto de firma (nombre guardado)*');
    expect(picker?.textContent?.match(/\*/g)?.length).toBe(1);
    const emitted: unknown[] = [];
    fixture.componentInstance.mapChange.subscribe((m) => emitted.push(m));
    fixture.componentInstance.setValue('signing_secret', undefined);
    expect(emitted.at(-1)).toEqual({ url: 'https://h.example.com' });
  });

  it('QUI-1225 F6: connector nodes choose their API key among the stored ones, «Automática» when optional', () => {
    for (const action of [
      'vendix.telegram.send_message',
      'vendix.google_sheets.append_row',
      'vendix.email_api.send',
      // QUI-1225 (F6, batch 2).
      'vendix.alegra.create_invoice',
      'vendix.envia.create_guide',
      'vendix.mercadopago.payment_link',
    ] as const) {
      const el = render(action, {});
      const picker = el.querySelector('[data-testid="stored-credential-picker"]');
      expect(picker).withContext(action).not.toBeNull();
      expect(picker?.textContent).toContain('Automática');
    }
    const smtp = render('vendix.smtp.send', { credential: 'SMTP_PASS' });
    const picker = smtp.querySelector('[data-testid="stored-credential-picker"]');
    expect(picker?.textContent).not.toContain('Automática');
    const emitted: unknown[] = [];
    fixture.componentInstance.mapChange.subscribe((m) => emitted.push(m));
    fixture.componentInstance.setValue('credential', undefined);
    expect(emitted.at(-1)).toEqual({});
    // The HTTP node keeps its own editor; other actions keep free inputs.
    expect(render('vendix.email.send').querySelector('[data-testid="stored-credential-picker"]')).toBeNull();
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

  it('generates a node_key for the WhatsApp template action and shows the assignment with <definition_id>:<node_key>', async () => {
    fixture = TestBed.createComponent(ActionMapEditorComponent);
    const emitted: Record<string, unknown>[] = [];
    fixture.componentInstance.mapChange.subscribe((m) => emitted.push(m));
    fixture.componentRef.setInput('action', 'vendix.whatsapp.send_template');
    fixture.componentRef.setInput('map', {});
    fixture.componentRef.setInput('definitionId', 31);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(emitted.length).toBe(1);
    const nodeKey = String(emitted[0]['node_key']);
    expect(nodeKey).toMatch(/^n_[0-9a-f]{16}$/);
    expect(emitted[0]['node_ref']).toBeUndefined();

    fixture.componentRef.setInput('map', emitted[0]);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-template-assignment')).not.toBeNull();
    expect(fixture.componentInstance.templateScopeRef()).toBe(`31:${nodeKey}`);
    // One picker for both template nodes; this one only offers WhatsApp.
    expect(el.querySelector('[data-testid="template-picker"]')).not.toBeNull();
    expect(fixture.componentInstance.templateChannels()).toEqual(['whatsapp']);
    expect(emitted.length).toBe(1);
  });

  it('asks to save the flow before choosing the template of an unsaved definition', async () => {
    const el = render('vendix.whatsapp.send_template', { node_key: 'n_ab12' });
    await fixture.whenStable();
    expect(el.querySelector('app-template-assignment')).toBeNull();
    expect(el.textContent).toContain('Guarda el flujo para elegir la plantilla de este nodo.');
  });

  it('keeps an existing node_key untouched', async () => {
    fixture = TestBed.createComponent(ActionMapEditorComponent);
    const emitted: unknown[] = [];
    fixture.componentInstance.mapChange.subscribe((m) => emitted.push(m));
    fixture.componentRef.setInput('action', 'vendix.whatsapp.send_template');
    fixture.componentRef.setInput('map', { node_key: 'n_ab12' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(emitted.length).toBe(0);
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

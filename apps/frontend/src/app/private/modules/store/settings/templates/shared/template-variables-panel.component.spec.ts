import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import { TemplateVariablesPanelComponent } from './template-variables-panel.component';
import {
  TemplateVariableTargetDirective,
  TemplateVariableTargetRegistry,
} from './template-variable-target';
import type {
  TemplateVariableCatalog,
  TemplateVariableIssue,
  TemplateVariableSelection,
} from './template-variables.model';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TemplateVariablesService } from './template-variables.service';

const PRINT_CATALOG: TemplateVariableCatalog = {
  channel: 'print',
  format_type: 'pos_sale_ticket',
  groups: [
    {
      key: 'store',
      label: 'Tienda',
      variables: [{ key: 'store.name', label: 'Nombre de la tienda', description: 'Como aparece en el ticket', group: 'store', sample: 'Tienda Demo' }],
    },
    {
      key: 'order',
      label: 'Orden',
      variables: [
        { key: 'document_number', label: 'Número del documento', description: '', group: 'order', sample: 'POS-001' },
        { key: 'table_number', label: 'Número de mesa', description: 'Mesa del pedido', group: 'order', sample: '12' },
      ],
    },
    {
      key: 'products',
      label: 'Productos',
      variables: [{ key: 'items', label: 'Productos vendidos', description: 'Repite una fila por producto', group: 'products', sample: '', kind: 'list' }],
    },
  ],
};

const EMAIL_CATALOG: TemplateVariableCatalog = {
  channel: 'email',
  groups: [
    {
      key: 'customer',
      label: 'Cliente',
      variables: [
        { key: 'customer.segment', label: 'Segmento', description: 'Segmento del cliente', group: 'customer', sample: 'VIP', requires_context: 'campaign' },
      ],
    },
  ],
};

@Component({
  standalone: true,
  imports: [TemplateVariablesPanelComponent, TemplateVariableTargetDirective],
  providers: [TemplateVariableTargetRegistry],
  template: `
    <textarea appTemplateVariableTarget data-testid="field" [value]="text()" (input)="text.set($any($event.target).value)"></textarea>
    <app-template-variables-panel
      [channel]="channel()"
      [formatType]="formatType()"
      [issues]="issues()"
      [hiddenIssueCount]="hidden()"
      [issuesSelectable]="selectable()"
      [fieldLabels]="{ subject: 'Asunto', body_html: 'Contenido del correo' }"
      [noTargetHint]="noTargetHint()"
      (selected)="selected.push($event)"
      (issueSelected)="picked.push($event)"
    />
  `,
})
class HostComponent {
  readonly channel = signal<TemplatesChannel>('print');
  readonly formatType = signal<PrintFormatType | null>('pos_sale_ticket');
  readonly issues = signal<TemplateVariableIssue[]>([]);
  readonly hidden = signal(0);
  readonly selectable = signal(true);
  readonly text = signal('Mesa: ');
  readonly noTargetHint = signal('Haz clic primero en el texto donde va la variable y vuelve a elegirla.');
  readonly selected: TemplateVariableSelection[] = [];
  readonly picked: TemplateVariableIssue[] = [];
}

/** Every class attribute under the root, joined (SVG-safe). */
function allClasses(root: HTMLElement): string {
  return Array.from(root.querySelectorAll('[class]'))
    .map((el) => el.getAttribute('class'))
    .join(' ');
}

describe('TemplateVariablesPanelComponent (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let service: jasmine.SpyObj<TemplateVariablesService>;

  async function setup(catalog: unknown = of(PRINT_CATALOG)) {
    service = jasmine.createSpyObj<TemplateVariablesService>('TemplateVariablesService', ['catalog', 'validate']);
    service.catalog.and.returnValue(catalog as never);
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [{ provide: TemplateVariablesService, useValue: service }],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function typeSearch(term: string): Promise<void> {
    const input = root().querySelector('app-inputsearch input') as HTMLInputElement;
    input.value = term;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
  }

  const host = () => fixture.componentInstance;
  const root = () => fixture.nativeElement as HTMLElement;
  const field = () => root().querySelector('[data-testid="field"]') as HTMLTextAreaElement;
  const variableButton = (key: string) =>
    root().querySelector(`[data-testid="template-variable-${key}"]`) as HTMLButtonElement | null;

  it('loads the catalog of the format and opens the first group', async () => {
    await setup();
    expect(service.catalog).toHaveBeenCalledWith({ channel: 'print', formatType: 'pos_sale_ticket', scope: null });
    expect(root().textContent).toContain('Tienda');
    expect(variableButton('store.name')).not.toBeNull();
    expect(variableButton('table_number')).toBeNull();

    (root().querySelector('[data-testid="template-variables-group-order"]') as HTMLButtonElement).click();
    await settle();
    expect(variableButton('table_number')?.textContent).toContain('{{table_number}}');
    expect(variableButton('table_number')?.textContent).toContain('Ejemplo: 12');
  });

  it('inserts a variable with one click at the cursor of the active field', async () => {
    await setup();
    const textarea = field();
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    (root().querySelector('[data-testid="template-variables-group-order"]') as HTMLButtonElement).click();
    await settle();

    variableButton('table_number')!.click();
    await settle();

    expect(host().text()).toBe('Mesa: {{table_number}}');
    expect(textarea.value).toBe('Mesa: {{table_number}}');
    expect(textarea.selectionStart).toBe('Mesa: {{table_number}}'.length);
    expect(host().selected.map((s) => s.token)).toEqual(['{{table_number}}']);
    expect(root().querySelector('[data-testid="template-variables-hint"]')).toBeNull();
  });

  it('r9 H18 · on a phone, inserting a variable confirms where it went, because the panel covers the field', async () => {
    await setup();
    spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);
    const toast = spyOn(TestBed.inject(ToastService), 'success');
    field().setAttribute('aria-label', 'Asunto');
    field().focus();
    variableButton('store.name')!.click();
    await settle();
    expect(toast).toHaveBeenCalledWith('Variable insertada en Asunto', undefined, 2000);
  });

  it('r9 H18 · on a wide screen the field is visible, so no toast', async () => {
    await setup();
    spyOn(window, 'matchMedia').and.returnValue({ matches: false } as MediaQueryList);
    const toast = spyOn(TestBed.inject(ToastService), 'success');
    field().focus();
    variableButton('store.name')!.click();
    await settle();
    expect(toast).not.toHaveBeenCalled();
  });

  it('opens a list block with the caret inside it', async () => {
    await setup();
    const textarea = field();
    textarea.focus();
    textarea.setSelectionRange(0, 6);
    (root().querySelector('[data-testid="template-variables-group-products"]') as HTMLButtonElement).click();
    await settle();

    variableButton('items')!.click();
    await settle();

    expect(textarea.value).toBe('{{#each items}}{{/each}}');
    expect(textarea.selectionStart).toBe('{{#each items}}'.length);
  });

  it('asks to click a field first when none was focused, and still emits the variable', async () => {
    await setup();
    variableButton('store.name')!.click();
    await settle();

    expect(host().text()).toBe('Mesa: ');
    expect(root().querySelector('[data-testid="template-variables-hint"]')?.textContent).toContain(
      'Haz clic primero en el texto donde va la variable',
    );
    expect(host().selected[0].variable.key).toBe('store.name');
  });

  it('r6 H17 · the editor can name where its variables go when nothing is focused', async () => {
    await setup();
    fixture.componentRef.instance.noTargetHint.set('Abre un bloque «Texto personalizado».');
    await settle();
    variableButton('store.name')!.click();
    await settle();
    expect(root().querySelector('[data-testid="template-variables-hint"]')?.textContent?.trim()).toBe(
      'Abre un bloque «Texto personalizado».',
    );
  });

  it('filters by label, key or description', async () => {
    await setup();
    await typeSearch('mesa');
    expect(variableButton('table_number')).not.toBeNull();
    expect(variableButton('store.name')).toBeNull();

    await typeSearch('zzz');
    expect(root().textContent).toContain('Ninguna variable coincide');
  });

  it('marks the invalid variables with their message and place', async () => {
    await setup();
    host().issues.set([
      { key: 'orden.numero_malo', field: 'subject', index: 0, line: 1, column: 1, message: 'La variable «orden.numero_malo» no existe para este formato.' },
    ]);
    await settle();

    const issues = root().querySelector('[data-testid="template-variables-issues"]') as HTMLElement;
    expect(issues.textContent).toContain('Hay 1 variable que no existe');
    expect(issues.textContent).toContain('La variable «orden.numero_malo» no existe para este formato.');
    expect(issues.textContent).toContain('Asunto · línea 1, columna 1');

    (root().querySelector('[data-testid="template-variable-issue-orden.numero_malo"]') as HTMLButtonElement).click();
    expect(host().picked[0].key).toBe('orden.numero_malo');
  });

  it('en el contenido compilado del correo nombra la variable en un texto seleccionable y no cita línea ni columna', async () => {
    await setup();
    host().channel.set('email');
    host().issues.set([
      { key: 'orden.numero_malo', field: 'body_html', index: 0, line: 34, column: 7, message: 'La variable «orden.numero_malo» no existe para este formato.' },
    ]);
    await settle();

    const place = root().querySelector('[data-testid="template-variables-issues"]')!;
    expect(place.textContent).toContain('Contenido del correo');
    expect(place.textContent).not.toContain('línea');
    const token = place.querySelector('[data-testid="template-variable-issue-token"]') as HTMLElement;
    expect(token.textContent?.trim()).toBe('{{orden.numero_malo}}');
    expect(token.className).toContain('select-all');
  });

  it('H10 · una variable heredada se muestra como aviso, no como error', async () => {
    await setup();
    host().issues.set([
      { key: 'orden.vieja', field: 'subject', index: 0, line: 1, column: 1, message: 'La variable «orden.vieja» no existe para este formato.', legacy: true },
    ]);
    await settle();

    expect(root().querySelector('[data-testid="template-variables-issues"]')).toBeNull();
    const legacy = root().querySelector('[data-testid="template-variables-legacy"]') as HTMLElement;
    expect(legacy.textContent).toContain('Hay 1 variable heredada');
    expect(legacy.textContent).toContain('Variable heredada: corrígela cuando puedas');
    expect(legacy.textContent).toContain('Asunto · línea 1, columna 1');
    expect(legacy.getAttribute('role')).toBe('status');

    (root().querySelector('[data-testid="template-variable-legacy-orden.vieja"]') as HTMLButtonElement).click();
    expect(host().picked[0].key).toBe('orden.vieja');
  });

  it('r7 H17 · sin un editor que lleve al lugar, la variable inválida es texto, no un botón que no hace nada', async () => {
    await setup();
    host().selectable.set(false);
    host().issues.set([
      { key: 'orden.mala', field: 'subject', index: 0, line: 1, column: 1, message: 'La variable «orden.mala» no existe.' },
      { key: 'orden.vieja', field: 'subject', index: 9, line: 1, column: 10, message: 'La variable «orden.vieja» no existe.', legacy: true },
    ]);
    await settle();

    const blocking = root().querySelector('[data-testid="template-variable-issue-orden.mala"]') as HTMLElement;
    const legacy = root().querySelector('[data-testid="template-variable-legacy-orden.vieja"]') as HTMLElement;
    expect(blocking.tagName).toBe('P');
    expect(legacy.tagName).toBe('P');
    expect(blocking.textContent).toContain('Asunto · línea 1, columna 1');
    expect(root().querySelector('[data-testid="template-variables-issues"] button')).toBeNull();
  });

  it('r7 H1 · con problemas sin mostrar dice cuántos faltan y no inventa el total', async () => {
    await setup();
    host().issues.set([
      { key: 'a.b', field: 'subject', index: 0, line: 1, column: 1, message: 'La variable «a.b» no existe.' },
      { key: 'c.d', field: 'subject', index: 6, line: 1, column: 7, message: 'La variable «c.d» no existe.' },
    ]);
    host().hidden.set(30);
    await settle();

    const issues = root().querySelector('[data-testid="template-variables-issues"]') as HTMLElement;
    expect(issues.textContent).toContain('Hay al menos 2 variables que no existen');
    expect(issues.textContent).toContain('Y 30 más que no se muestran');

    // With a legacy one in the list, the hidden ones are legacy (new ones come first).
    host().issues.update((list) => [...list, { key: 'v.x', field: 'subject', index: 12, line: 1, column: 13, message: 'v', legacy: true }]);
    await settle();
    expect(root().querySelector('[data-testid="template-variables-issues"]')?.textContent).toContain('Hay 2 variables que no existen');
    expect(root().querySelector('[data-testid="template-variables-legacy"]')?.textContent).toContain('Hay 31 variables heredadas');
  });

  it('P11 · en WhatsApp la variable inválida se ubica por su dato, sin línea ni columna', async () => {
    await setup();
    host().channel.set('whatsapp');
    host().issues.set([
      { key: 'customer.apodo', field: 'subject', index: 0, line: 1, column: 1, message: 'La variable customer.apodo no existe.' },
    ]);
    await settle();
    const issues = root().querySelector('[data-testid="template-variables-issues"]') as HTMLElement;
    expect(issues.textContent).toContain('Asunto');
    expect(issues.textContent).not.toContain('línea');
  });

  it('explains the variables that need the data of the send', async () => {
    await setup(of(EMAIL_CATALOG));
    host().channel.set('email');
    host().formatType.set(null);
    await settle();

    expect(service.catalog).toHaveBeenCalledWith({ channel: 'email', formatType: null, scope: null });
    expect(variableButton('customer.segment')?.textContent).toContain('Solo se llena en campañas.');
    expect(root().textContent).toContain('Al enviar se reemplaza por el dato real');
  });

  it('H12/H27 · the context note and the panel text stay on readable tokens and the Soft UI scale', async () => {
    await setup(of(EMAIL_CATALOG));
    host().channel.set('email');
    host().formatType.set(null);
    await settle();

    const note = Array.from(variableButton('customer.segment')!.querySelectorAll('span')).find((span) =>
      span.textContent?.includes('Solo se llena en campañas.'),
    )!;
    expect(note.className).toContain('text-text-primary');
    expect(note.className).not.toContain('text-warning');
    expect(note.querySelector('app-icon')?.className).toContain('text-warning');
    expect(allClasses(root())).not.toMatch(/text-\[11px\]|rounded-\[10px\]|\/40/);
  });

  it('shows the error with a retry that asks again', async () => {
    await setup(throwError(() => ({ status: 500, error: { message: 'Falló' } })));
    expect(root().textContent).toContain('No pudimos cargar las variables');

    service.catalog.and.returnValue(of(PRINT_CATALOG));
    const retry = Array.from(root().querySelectorAll('button')).find((b) => /Reintentar/i.test(b.textContent ?? ''));
    expect(retry).toBeDefined();
    retry!.click();
    await settle();
    expect(variableButton('store.name')).not.toBeNull();
  });
});

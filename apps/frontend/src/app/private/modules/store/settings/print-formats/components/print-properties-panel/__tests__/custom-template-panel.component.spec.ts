import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService } from '../../../../../../../../shared/components/dialog/dialog.service';
import {
  PrintFormatDefinition,
  PrintTokenDefinition,
} from '../../../../../../../../core/models/print-formats.model';
import {
  PrintCustomTemplatePanelComponent,
  findOpenTokenStart,
} from '../custom-template-panel.component';

/**
 * QUI-1199 — inserción de variables en la plantilla personalizada.
 *
 * E-P1: se insertaba `{{ ruta }}` con espacios y el compilador no la
 *       reconocía (imprimía la variable literal). Ahora `{{ruta}}`.
 * E-P4: al escribir `{{` y elegir la variable se anteponía otro `{{`
 *       (`{{{{ ruta }}`), plantilla desbalanceada que rompía vista previa y
 *       guardado. Ahora se reemplaza lo ya escrito.
 * Además las sugerencias salían siempre vacías: leían
 * `definition.available_tokens`, que no existe.
 */
describe('PrintCustomTemplatePanelComponent (QUI-1199 E-P1/E-P4)', () => {
  let fixture: ComponentFixture<PrintCustomTemplatePanelComponent>;
  let component: PrintCustomTemplatePanelComponent;
  let emitted: PrintFormatDefinition[];
  let confirm: jasmine.Spy;

  const tokens: PrintTokenDefinition[] = [
    { token: '{{store.name}}', path: 'store.name', description: 'Nombre de la tienda', example: 'Mi Tienda' },
    { token: '{{document.number}}', path: 'document.number', description: 'Número', example: 'POS-0001' },
  ];

  function setTemplate(custom_template: string): void {
    fixture.componentRef.setInput('definition', {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
      sections: [],
      custom_template,
    } satisfies PrintFormatDefinition);
    fixture.detectChanges();
  }

  function textarea(): HTMLTextAreaElement {
    return fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
  }

  beforeEach(async () => {
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    await TestBed.configureTestingModule({
      imports: [PrintCustomTemplatePanelComponent],
      providers: [{ provide: DialogService, useValue: { confirm } }],
    }).compileComponents();
    fixture = TestBed.createComponent(PrintCustomTemplatePanelComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('availableTokens', tokens);
    emitted = [];
    component.definitionChanged.subscribe((d) => emitted.push(d));
  });

  it('reemplaza el `{{` y el prefijo ya escritos por la variable compacta', async () => {
    setTemplate('<p>Hola {{sto</p>');
    await fixture.whenStable();
    const caret = '<p>Hola {{sto'.length;
    textarea().setSelectionRange(caret, caret);

    component.insertToken(tokens[0]);

    expect(emitted.at(-1)?.custom_template).toBe('<p>Hola {{store.name}}</p>');
  });

  it('tras insertar una variable en medio del texto el cursor queda justo después de ella, no al final', async () => {
    setTemplate('<p>N.º </p><p>fin</p>');
    await fixture.whenStable();
    const caret = '<p>N.º '.length;
    textarea().setSelectionRange(caret, caret);

    component.insertToken(tokens[1]);
    // The parent hands the new definition back, as the editor does.
    setTemplate(emitted.at(-1)!.custom_template!);
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();

    const expected = caret + '{{document.number}}'.length;
    expect(textarea().value).toBe('<p>N.º {{document.number}}</p><p>fin</p>');
    expect(textarea().selectionStart).toBe(expected);
    expect(textarea().selectionEnd).toBe(expected);
  });

  it('sin `{{` previo inserta la variable compacta en el cursor', async () => {
    setTemplate('<p>N.º </p>');
    await fixture.whenStable();
    const caret = '<p>N.º '.length;
    textarea().setSelectionRange(caret, caret);

    component.insertToken(tokens[1]);

    expect(emitted.at(-1)?.custom_template).toBe('<p>N.º {{document.number}}</p>');
  });

  it('r5 H13 · un campo de fila se inserta con su bloque publicado por el backend, no como {{items[].x}}', async () => {
    setTemplate('<p></p>');
    await fixture.whenStable();
    textarea().setSelectionRange(3, 3);

    component.insertToken({
      token: '{{items[].variant_sku}}',
      path: 'items[].variant_sku',
      description: 'SKU',
      example: 'SKU-001',
      insert: '{{#each items}}{{variant_sku}}{{/each}}',
    });

    expect(emitted.at(-1)?.custom_template).toBe('<p>{{#each items}}{{variant_sku}}{{/each}}</p>');
  });

  it('un `{{` recién escrito abre las sugerencias con las variables del formato', async () => {
    setTemplate('<p>{{');
    await fixture.whenStable();
    textarea().setSelectionRange(5, 5);
    component.onKeyUp();
    fixture.detectChanges();

    expect(component.showSuggestions()).toBeTrue();
    expect(component.filteredTokens().map((t) => t.path)).toEqual(['store.name', 'document.number']);
    const buttons = fixture.nativeElement.querySelectorAll('button code');
    expect(buttons.length).toBe(2);
  });

  // QUI-1199 r7 H23: the list closes on focus, not on a timer.
  it('las sugerencias siguen abiertas al pasar el foco a la lista y se cierran al salir de ambos', async () => {
    setTemplate('<p>{{');
    await fixture.whenStable();
    textarea().setSelectionRange(5, 5);
    component.onKeyUp();
    fixture.detectChanges();
    const first = fixture.nativeElement.querySelector('button code').parentElement as HTMLButtonElement;

    const down = new MouseEvent('mousedown', { cancelable: true });
    first.dispatchEvent(down);
    expect(down.defaultPrevented).withContext('a click keeps the editor focused').toBeTrue();

    textarea().dispatchEvent(new FocusEvent('blur', { relatedTarget: first }));
    expect(component.showSuggestions()).toBeTrue();

    first.dispatchEvent(new FocusEvent('focusout', { relatedTarget: textarea(), bubbles: true }));
    expect(component.showSuggestions()).toBeTrue();

    textarea().dispatchEvent(new FocusEvent('blur', { relatedTarget: null }));
    expect(component.showSuggestions()).toBeFalse();
  });

  it('findOpenTokenStart ignora variables ya cerradas', () => {
    expect(findOpenTokenStart('{{store.name}} y {{doc', 22)).toBe(17);
    expect(findOpenTokenStart('{{store.name}} y ', 17)).toBeNull();
    expect(findOpenTokenStart('sin llaves', 10)).toBeNull();
  });

  // QUI-1199 r5 H26: «Volver a modo estructurado» borra lo escrito, así que confirma.
  it('r5 H26: «Volver a modo estructurado» pide confirmación y solo borra si se acepta', async () => {
    setTemplate('<p>mi plantilla</p>');
    confirm.and.resolveTo(false);
    await component.clearTemplate();
    expect(confirm).toHaveBeenCalledWith(jasmine.objectContaining({ confirmVariant: 'danger' }));
    expect(emitted).toEqual([]);

    confirm.and.resolveTo(true);
    await component.clearTemplate();
    expect(emitted.at(-1)?.custom_template).toBe('');
  });

  it('r5 H26: el área de texto usa los colores del tema, sin colores fijos', () => {
    setTemplate('<p>x</p>');
    const classes = textarea().className;
    expect(classes).not.toMatch(/slate-|emerald-|red-/);
    expect(classes).toContain('bg-surface-secondary');
  });
});

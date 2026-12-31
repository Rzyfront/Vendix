import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { KeyboardDismissDirective } from './keyboard-dismiss.directive';

@Component({
  imports: [KeyboardDismissDirective],
  template: `
    <div appKeyboardDismiss (fieldDone)="done = done + 1">
      <form (submit)="submitted = true; $event.preventDefault()">
        <label for="name">Nombre</label>
        <input id="name" />
        <input id="phone" type="tel" />
        <textarea id="notes"></textarea>
        <button id="send">Enviar</button>
      </form>
      <button id="option" type="button">Opción</button>
      <p id="outside">Texto</p>
    </div>
  `,
})
class HostComponent {
  done = 0;
  submitted = false;
}

/**
 * QUI-1543 · Como comprador en el celular, quiero que el teclado se esconda
 * solo cuando termino de escribir, para ver las opciones y el botón Continuar.
 */
describe('KeyboardDismissDirective', () => {
  let host: HostComponent;
  let root: HTMLElement;
  const get = <T extends HTMLElement = HTMLInputElement>(id: string) =>
    root.querySelector<T>(`#${id}`)!;
  const focused = () => document.activeElement?.id ?? '';
  const enter = (id: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    get(id).dispatchEvent(event);
    return event;
  };
  const type = (id: string, value: string, inputType = 'insertText') => {
    get(id).value = value;
    get(id).dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
  };
  const tap = (id: string) => {
    get(id).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    get(id).click();
  };

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    host = fixture.componentInstance;
    root = fixture.nativeElement;
    document.body.appendChild(root);
  });

  it('el teclado muestra «Listo»; Enter lo cierra y no envía el formulario', () => {
    get('name').focus();
    expect(get('name').enterKeyHint).toBe('done');
    expect(enter('name').defaultPrevented).toBeTrue();
    expect(focused()).not.toBe('name');
    expect(host.done).toBe(1);
    expect(host.submitted).toBeFalse();
  });

  it('en las notas Enter sigue siendo salto de línea; al escribir con acentos no se cierra', () => {
    get<HTMLTextAreaElement>('notes').focus();
    expect(enter('notes').defaultPrevented).toBeFalse();
    expect(focused()).toBe('notes');
    get('name').focus();
    enter('name', { isComposing: true });
    expect(focused()).toBe('name');
  });

  it('se cierra al completar los 10 dígitos del celular, no antes ni al borrar', () => {
    get('phone').focus();
    type('phone', '300 123 456');
    expect(focused()).toBe('phone');
    type('phone', '3001234567', 'deleteContentBackward');
    expect(focused()).toBe('phone');
    type('phone', '300 123 4567');
    expect(focused()).not.toBe('phone');
    expect(get('phone').value).toBe('300 123 4567');
    expect(host.done).toBe(1);
  });

  it('con indicativo +57 también se cierra, y un número de otro país no se corta', () => {
    get('phone').focus();
    type('phone', '+1 305 555 0199');
    expect(focused()).toBe('phone');
    type('phone', '+57 300 123 4567');
    expect(focused()).not.toBe('phone');
  });

  it('se cierra al tocar por fuera o una opción; tocar la etiqueta u otro campo no lo cierra', () => {
    for (const id of ['outside', 'option']) {
      get('name').focus();
      tap(id);
      expect(focused()).withContext(id).not.toBe('name');
    }
    get('name').focus();
    root.querySelector('label')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    root.querySelector('label')!.click();
    expect(focused()).toBe('name');
  });

  it('si el toque lleva a otro campo, ese campo queda listo para escribir', () => {
    get('option').addEventListener('click', () => {
      get('name').blur();
      get('name').focus();
    });
    get('name').focus();
    tap('option');
    expect(focused()).toBe('name');
  });
});

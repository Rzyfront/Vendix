import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DropdownComponent } from './dropdown.component';

@Component({
  standalone: true,
  imports: [DropdownComponent],
  template: `
    <app-dropdown #menu>
      <span dropdown-trigger>Más acciones</span>
      <button dropdown-item type="button" role="menuitem" data-testid="first">Editar</button>
      <button dropdown-item type="button" role="menuitem" data-testid="second">Duplicar</button>
      <button dropdown-item type="button" role="menuitem" data-testid="third">Eliminar</button>
    </app-dropdown>
  `,
})
class HostComponent {}

@Component({
  standalone: true,
  imports: [DropdownComponent],
  template: `
    <app-dropdown size="sm">
      <span dropdown-trigger>Más</span>
      <button dropdown-item type="button" role="menuitem">Crear pedido</button>
    </app-dropdown>
  `,
})
class CompactHostComponent {}

/**
 * QUI-1199 r6 H14 · Como dueño de tienda que usa teclado o lector de pantalla,
 * quiero abrir «Más acciones», recorrer sus opciones con flechas y cerrarlo con
 * Escape para usar el menú sin ratón.
 */
describe('DropdownComponent (teclado y ARIA)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let root: HTMLElement;

  const trigger = () => root.querySelector('app-dropdown > div > button') as HTMLButtonElement;
  const item = (id: string) => root.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
  const key = (k: string) =>
    root.querySelector('app-dropdown')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    root = fixture.nativeElement;
    document.body.appendChild(root);
    await settle();
  });

  afterEach(() => root.remove());

  it('announces a menu trigger and whether it is expanded', async () => {
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    trigger().click();
    await settle();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('opening focuses the first item and the arrows walk the items in a loop', async () => {
    trigger().focus();
    trigger().click();
    await settle();
    expect(document.activeElement).toBe(item('first'));
    key('ArrowDown');
    expect(document.activeElement).toBe(item('second'));
    key('End');
    expect(document.activeElement).toBe(item('third'));
    key('ArrowDown');
    expect(document.activeElement).toBe(item('first'));
    key('ArrowUp');
    expect(document.activeElement).toBe(item('third'));
    key('Home');
    expect(document.activeElement).toBe(item('first'));
  });

  it('Escape closes the menu and gives the focus back to the trigger', async () => {
    trigger().click();
    await settle();
    key('Escape');
    await settle();
    expect(root.querySelector('[role="menu"]')).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger());
  });

  it('a click outside still closes it', async () => {
    trigger().click();
    await settle();
    document.body.click();
    await settle();
    expect(root.querySelector('[role="menu"]')).toBeNull();
  });

  it('close(true) gives the focus back to the trigger; a plain close() does not move it', async () => {
    const dropdown = fixture.debugElement.children[0].componentInstance as DropdownComponent;
    trigger().click();
    await settle();
    dropdown.close(true);
    await settle();
    expect(document.activeElement).toBe(trigger());

    trigger().click();
    await settle();
    item('second').focus();
    dropdown.close();
    await settle();
    expect(document.activeElement).not.toBe(trigger());
  });
});

/**
 * QUI-1250 · Como asesor en el perfil del cliente, quiero que «Más» tenga la
 * misma altura que los chips de acciones rápidas junto a los que vive.
 */
describe('DropdownComponent (size)', () => {
  const triggerOf = async (host: typeof HostComponent | typeof CompactHostComponent) => {
    await TestBed.configureTestingModule({ imports: [host] }).compileComponents();
    const fixture = TestBed.createComponent(host);
    fixture.detectChanges();
    await fixture.whenStable();
    return (fixture.nativeElement as HTMLElement).querySelector('app-dropdown > div > button') as HTMLButtonElement;
  };

  it('keeps the classic trigger by default', async () => {
    const trigger = await triggerOf(HostComponent);
    expect(trigger.className).toContain('min-h-[44px]');
    expect(trigger.className).not.toContain('h-8');
  });

  it('size="sm" renders a 32 px pill trigger', async () => {
    const trigger = await triggerOf(CompactHostComponent);
    expect(trigger.className).toContain('h-8');
    expect(trigger.className).toContain('rounded-full');
    expect(trigger.className).not.toContain('min-h-[44px]');
  });
});

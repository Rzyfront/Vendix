import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { IconComponent } from '../icon/icon.component';
import { ButtonComponent, ButtonIconPosition } from './button.component';

/**
 * Hotfix iconos: el ícono de un `app-button` va por `slot="icon"` y nunca parte
 * el botón en dos líneas.
 *
 * - `iconPosition` (nuevo, retrocompatible): por defecto el ícono va a la
 *   izquierda del texto, como siempre; con `'right'` va a la derecha.
 * - Red de seguridad: un `<app-icon>` metido en el texto (sin slot) se queda en
 *   la misma línea aunque el svg sea `display:block` (preflight de Tailwind).
 */
@Component({
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  template: `
    <div style="width: 600px">
      <app-button data-testid="slot" [iconPosition]="position()">
        <app-icon name="arrow-right" [size]="16" slot="icon"></app-icon>
        Ver todas
      </app-button>
      <app-button data-testid="icon-only" ariaLabel="Eliminar">
        <app-icon name="trash-2" [size]="16" slot="icon"></app-icon>
      </app-button>
      <app-button data-testid="text-only">Guardar</app-button>
      <app-button data-testid="legacy-inline">
        Ver todas
        <app-icon name="arrow-right" [size]="16"></app-icon>
      </app-button>
    </div>
  `,
})
class HostComponent {
  readonly position = signal<ButtonIconPosition>('left');
}

describe('ButtonComponent icon slot (hotfix iconos)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let preflight: HTMLStyleElement;

  beforeEach(async () => {
    // En la app, el preflight de Tailwind pone `svg { display: block }`: es lo
    // que partía el botón en dos líneas. Karma no carga los estilos globales.
    preflight = document.createElement('style');
    preflight.textContent = 'svg { display: block; }';
    document.head.appendChild(preflight);

    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => {
    fixture.destroy();
    preflight.remove();
  });

  const host = (id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="${id}"]`,
    ) as HTMLElement;
  const part = (id: string, cls: string) =>
    host(id).querySelector(`.${cls}`) as HTMLElement;
  const rect = (el: Element) => el.getBoundingClientRect();

  it('por defecto el ícono va a la izquierda del texto (comportamiento de siempre)', () => {
    expect(host('slot').classList).not.toContain('icon-right');
    const icon = part('slot', 'btn-icon');
    expect(icon.querySelector('app-icon')).not.toBeNull();
    expect(part('slot', 'btn-text').querySelector('app-icon')).toBeNull();
    expect(getComputedStyle(icon).order).toBe('0');
    expect(rect(icon).right).toBeLessThanOrEqual(rect(part('slot', 'btn-text')).left);
  });

  it('con iconPosition="right" el ícono va a la derecha del texto', async () => {
    fixture.componentInstance.position.set('right');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(host('slot').classList).toContain('icon-right');
    const icon = part('slot', 'btn-icon');
    expect(getComputedStyle(icon).order).toBe('1');
    expect(rect(icon).left).toBeGreaterThanOrEqual(rect(part('slot', 'btn-text')).right);
  });

  it('texto e ícono quedan en una sola línea: mismo alto que un botón solo texto', () => {
    const textOnly = rect(host('text-only').querySelector('button')!).height;
    expect(rect(host('slot').querySelector('button')!).height).toBe(textOnly);

    const icon = rect(part('slot', 'btn-icon'));
    const text = rect(part('slot', 'btn-text'));
    expect(Math.abs(icon.top + icon.height / 2 - (text.top + text.height / 2))).toBeLessThan(2);
  });

  it('un botón solo ícono no deja hueco de texto y conserva su nombre accesible', () => {
    expect(getComputedStyle(part('icon-only', 'btn-text')).display).toBe('none');
    expect(part('icon-only', 'btn-icon').querySelector('app-icon')).not.toBeNull();
    expect(host('icon-only').querySelector('button')!.getAttribute('aria-label')).toBe('Eliminar');
  });

  it('red de seguridad: un app-icon sin slot dentro del texto no salta de línea', () => {
    const text = part('legacy-inline', 'btn-text');
    const icon = text.querySelector('app-icon')!;
    expect(getComputedStyle(icon).display).toBe('inline-flex');

    // El alto del botón es fijo (h-8/h-11) y el sobrante se recorta: se mide
    // la línea del texto «Ver todas» y el ícono tiene que caer en esa línea.
    const words = Array.from(text.childNodes).find(
      (n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim(),
    )!;
    const range = document.createRange();
    range.selectNodeContents(words);
    const line = range.getBoundingClientRect();
    const svg = rect(icon.querySelector('svg')!);
    expect(svg.top).toBeLessThan(line.bottom);
    expect(svg.bottom).toBeGreaterThan(line.top);
    expect(svg.left).toBeGreaterThanOrEqual(line.right - 1);
  });
});

import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { ButtonComponent } from '../../shared/components/button/button.component';
import { IconComponent } from '../../shared/components/icon/icon.component';
import { InputComponent } from '../../shared/components/input/input.component';
import { InputsearchComponent } from '../../shared/components/inputsearch/inputsearch.component';
import { PaginationComponent } from '../../shared/components/pagination/pagination.component';
import { QuantityControlComponent } from '../../shared/components/quantity-control/quantity-control.component';
import { StatsComponent } from '../../shared/components/stats/stats.component';
import { StickyHeaderComponent } from '../../shared/components/sticky-header/sticky-header.component';
import { ToggleComponent } from '../../shared/components/toggle/toggle.component';

@Component({
  imports: [
    ButtonComponent,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    PaginationComponent,
    QuantityControlComponent,
    StatsComponent,
    StickyHeaderComponent,
    ToggleComponent,
  ],
  template: `
    <app-sticky-header
      title="Órdenes"
      [tabs]="[{ id: 'a', label: 'Ventas' }, { id: 'b', label: 'Historial' }]"
      [actions]="[{ id: 'new', label: 'Nueva', variant: 'primary', icon: 'plus' }]"
    />
    <div class="stats-container sticky top-header-tabs">
      <app-stats title="Ventas" value="$ 120.000" smallText="12 hoy" />
    </div>
    <app-button data-t="button">Guardar</app-button>
    <button type="button" data-t="icon" class="h-7 w-7"><app-icon name="plus" [size]="20" /></button>
    <app-input data-t="input" label="Nombre" size="sm" />
    <app-inputsearch data-t="search" size="sm" />
    <app-quantity-control data-t="qty" size="sm" [editable]="true" />
    <app-toggle data-t="toggle" [checked]="true" />
    <app-pagination [currentPage]="2" [totalPages]="5" [total]="50" [limit]="10" />
    <a data-t="link" href="#" class="inline-flex items-center gap-2 min-h-[36px] px-3 py-2 rounded-lg"><app-icon name="clock" [size]="16" /></a>
    <div data-t="role" role="button" tabindex="0" class="inline-flex items-center px-2 py-1 text-xs">Elegir</div>
    <div class="relative w-24 h-24">
      <button type="button" data-t="corner" class="absolute top-1 right-1 p-1.5 rounded-full"><app-icon name="x" [size]="14" /></button>
    </div>
    <p data-t="text" class="text-[10px]">pequeño</p>
    <p data-t="body" class="text-sm">normal</p>
  `,
})
class SampleComponent {}

/**
 * El paquete de pruebas carga todas las hojas. La de la lista de órdenes de la
 * organización no está en estas pantallas y reescribe `.flex` de toda la página.
 */
const isForeign = (node: HTMLStyleElement | HTMLLinkElement) =>
  Array.from(node.sheet?.cssRules ?? []).some(
    (rule) => rule instanceof CSSStyleRule && rule.selectorText === '.flex.gap-2.items-center',
  );

/**
 * Copia lo pintado a un iframe del ancho pedido para que respondan los
 * `@media` de verdad: mide el panel en celular y en escritorio.
 */
async function renderAt(width: number, level: string | null): Promise<HTMLIFrameElement> {
  const fixture = TestBed.createComponent(SampleComponent);
  await fixture.whenStable();
  const frame = document.createElement('iframe');
  frame.style.cssText = `width:${width}px!important;max-width:none!important;height:844px;border:0`;
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  const loads: Promise<unknown>[] = [];
  document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
    if (isForeign(node as HTMLStyleElement)) return;
    const copy = doc.importNode(node, true) as HTMLElement;
    if (copy.tagName === 'LINK') {
      (copy as HTMLLinkElement).href = (node as HTMLLinkElement).href;
      loads.push(new Promise((done) => (copy.onload = copy.onerror = done)));
    }
    doc.head.appendChild(copy);
  });
  // Se mide el estado final: sin transiciones (paginador, perilla) ni animaciones.
  const still = doc.createElement('style');
  still.textContent =
    '*,*::before,*::after{transition:none!important;animation:none!important}';
  doc.head.appendChild(still);
  if (level) doc.documentElement.setAttribute('data-ui-scale', level);
  // El contenido entra cuando ya cargaron todas las hojas: si se pinta antes,
  // un estilo que llega tarde arranca transiciones y se mide a mitad de camino.
  await Promise.all(loads);
  doc.body.innerHTML = fixture.nativeElement.outerHTML;
  doc.body.getBoundingClientRect();
  return frame;
}

describe('Tamaño de la interfaz · medidas reales', () => {
  let frame: HTMLIFrameElement;
  const el = (selector: string) =>
    frame.contentDocument!.querySelector(selector) as HTMLElement;
  const box = (selector: string) => el(selector).getBoundingClientRect();
  const font = (selector: string) =>
    parseFloat(frame.contentWindow!.getComputedStyle(el(selector)).fontSize);
  /** Alto de la zona que responde al toque, contando un `::after` que la amplía. */
  const touchHeight = (selector: string) => {
    const after = frame.contentWindow!.getComputedStyle(el(selector), '::after');
    return Math.max(box(selector).height, parseFloat(after.height) || 0);
  };
  const touchWidth = (selector: string) => {
    const after = frame.contentWindow!.getComputedStyle(el(selector), '::after');
    return Math.max(box(selector).width, parseFloat(after.width) || 0);
  };

  beforeEach(() =>
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
      ],
    }),
  );
  afterEach(() => frame?.remove());

  for (const level of ['compact', 'normal', 'xlarge']) {
    it(`celular, ${level}: se toca en 44 px y se escribe en 16 px`, async () => {
      frame = await renderAt(390, level);
      for (const target of [
        '[data-t=button] button',
        '[data-t=icon]',
        '[data-t=input] input',
        '[data-t=search] .inputsearch-wrapper',
        '[data-t=qty] button',
        '[data-t=toggle] button',
        '.sticky-header-tab',
        'app-sticky-header app-button button',
        '.pagination-page.active',
        '[data-t=link]',
        '[data-t=role]',
        '[data-t=corner]',
      ]) {
        expect(touchHeight(target)).withContext(target).toBeGreaterThanOrEqual(43.9);
      }
      for (const button of ['[data-t=icon]', '[data-t=qty] button', 'app-sticky-header app-button button', '.pagination-page.active', '[data-t=link]']) {
        expect(box(button).width).withContext(button).toBeGreaterThanOrEqual(43.9);
      }
      // El botón superpuesto conserva su forma y amplía solo la zona que se toca.
      expect(box('[data-t=corner]').height).withContext('esquina visible').toBeLessThan(40);
      expect(touchWidth('[data-t=corner]')).withContext('esquina').toBeGreaterThanOrEqual(43.9);
      for (const field of ['[data-t=input] input', '[data-t=search] input', '[data-t=qty] input']) {
        expect(font(field)).withContext(field).toBeGreaterThanOrEqual(16);
      }
      expect(font('[data-t=body]')).toBeGreaterThanOrEqual(12);
      // La perilla encendida llega al borde derecho del riel.
      const rail = box('[data-t=toggle] button');
      const knob = box('[data-t=toggle] button > span');
      expect(rail.right - knob.right).withContext('perilla').toBeLessThanOrEqual(4);
      expect(rail.right - knob.right).withContext('perilla').toBeGreaterThanOrEqual(0);
    });

    it(`celular, ${level}: las métricas quedan justo debajo de la cabecera con pestañas`, async () => {
      frame = await renderAt(390, level);
      const header = box('app-sticky-header > div').height;
      const top = parseFloat(frame.contentWindow!.getComputedStyle(el('.stats-container')).top);
      expect(top - header).withContext(`cabecera ${header}, pegado en ${top}`).toBeGreaterThanOrEqual(-1);
      expect(top - header).withContext(`cabecera ${header}, pegado en ${top}`).toBeLessThanOrEqual(6);
    });
  }

  it('escritorio: compacto mide el 80 % y la letra no baja de 11 px', async () => {
    const sizes = () => ({
      button: box('[data-t=button] button').height,
      card: box('app-stats').height,
      icon: box('[data-t=icon] svg').width,
      body: font('[data-t=body]'),
      text: font('[data-t=text]'),
    });
    frame = await renderAt(1280, null);
    const before = sizes();
    frame.remove();
    frame = await renderAt(1280, 'normal');
    expect(sizes()).toEqual(before);
    frame.remove();
    frame = await renderAt(1280, 'compact');
    const compact = sizes();
    expect(compact.button / before.button).toBeCloseTo(0.8, 2);
    expect(compact.icon / before.icon).toBeCloseTo(0.8, 2);
    expect(compact.card / before.card).toBeLessThan(0.87);
    expect(compact.body).toBeCloseTo(11.2, 1);
    expect(compact.text).toBe(10);
  });
});

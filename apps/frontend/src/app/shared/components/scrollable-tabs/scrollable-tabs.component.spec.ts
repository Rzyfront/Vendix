import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ScrollableTabsComponent, type ScrollableTab } from './scrollable-tabs.component';

const TABS: ScrollableTab[] = [
  { id: 'a', label: 'Uno' },
  { id: 'b', label: 'Dos' },
  { id: 'c', label: 'Tres' },
];

@Component({
  standalone: true,
  imports: [ScrollableTabsComponent],
  template: `
    <app-scrollable-tabs
      [tabs]="tabs"
      [activeTab]="active()"
      ariaLabel="Secciones"
      [panelId]="panelId()"
      (tabChange)="active.set($event)"
    />
  `,
})
class HostComponent {
  readonly tabs = TABS;
  readonly active = signal('a');
  readonly panelId = signal<string | null>(null);
}

// QUI-1199 r2 H18 · Como persona que usa el teclado, quiero recorrer las
// pestañas de un editor con las flechas, igual en todo Vendix, sin que cambien
// las pestañas que ya existen en otras pantallas.
describe('ScrollableTabsComponent', () => {
  async function setup(panelId: string | null) {
    await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.panelId.set(panelId);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button.scrollable-tab'));
    return { fixture, root, buttons };
  }

  it('sin espacio, los botones no se encogen: la fila se desplaza y el texto cabe completo', async () => {
    const { root, buttons } = await setup(null);
    root.style.width = '60px';
    // Como en pantalla táctil, donde el mínimo de 44 px reemplaza al del texto.
    buttons().forEach((button) => (button.style.minWidth = '20px'));

    expect(buttons().every((button) => button.scrollWidth <= button.clientWidth)).toBeTrue();
    const nav = root.querySelector('nav')!;
    expect(nav.scrollWidth).toBeGreaterThan(nav.clientWidth);
  });

  it('without panelId keeps its previous markup: no tab roles, every tab focusable, clicks select', async () => {
    const { fixture, root, buttons } = await setup(null);
    expect(root.querySelector('[role="tablist"]')).toBeNull();
    expect(buttons().every((b) => !b.hasAttribute('role') && !b.hasAttribute('tabindex'))).toBeTrue();
    expect(root.querySelector('nav')!.getAttribute('aria-label')).toBe('Secciones');

    root.querySelector('nav')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('a');

    buttons()[2].click();
    fixture.detectChanges();
    expect(fixture.componentInstance.active()).toBe('c');
  });

  it('without panelId announces the active tab with aria-pressed (and with panelId keeps aria-selected only)', async () => {
    const { fixture, buttons } = await setup(null);
    const pressed = () => buttons().map((b) => b.getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false', 'false']);

    buttons()[2].click();
    fixture.detectChanges();
    expect(pressed()).toEqual(['false', 'false', 'true']);

    fixture.componentInstance.panelId.set('panel');
    fixture.detectChanges();
    expect(buttons().every((b) => !b.hasAttribute('aria-pressed'))).toBeTrue();
  });

  it('with panelId is a WAI-ARIA tablist with roving tabindex, arrows, Home and End', async () => {
    const { fixture, root, buttons } = await setup('p1');
    expect(root.querySelector('nav')!.getAttribute('role')).toBe('tablist');
    expect(buttons().map((b) => b.getAttribute('role'))).toEqual(['tab', 'tab', 'tab']);
    expect(buttons().map((b) => b.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    expect(buttons()[0].getAttribute('aria-selected')).toBe('true');
    expect(buttons()[0].getAttribute('aria-controls')).toBe('p1');
    expect(buttons()[0].id).toBe('p1-tab-a');

    const press = (key: string) => {
      root.querySelector('nav')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      fixture.detectChanges();
    };
    press('ArrowLeft');
    expect(fixture.componentInstance.active()).toBe('c');
    expect(document.activeElement).toBe(buttons()[2]);
    press('ArrowRight');
    expect(fixture.componentInstance.active()).toBe('a');
    press('End');
    expect(fixture.componentInstance.active()).toBe('c');
    press('Home');
    expect(fixture.componentInstance.active()).toBe('a');
    expect(buttons().map((b) => b.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
  });
});

@Component({
  standalone: true,
  imports: [ScrollableTabsComponent],
  template: `
    <div style="width: 160px">
      <app-scrollable-tabs
        [tabs]="tabs()"
        [activeTab]="active()"
        [extraActiveTabs]="extra()"
        (tabChange)="active.set($event)"
      >
        <span class="trailing-slot">Cargando</span>
      </app-scrollable-tabs>
    </div>
  `,
})
class FilterRowHostComponent {
  readonly tabs = signal<ScrollableTab[]>([
    { id: 'all', label: 'Todos' },
    { id: 'cat:1', label: 'Bebidas', dividerBefore: true },
    { id: 'cat:2', label: 'Postres' },
  ]);
  readonly active = signal('all');
  readonly extra = signal<string[]>([]);
}

// QUI-1315 · Como administrador, quiero una sola fila de filtros que combine
// la naturaleza con mis categorías principales, sin cambiar las pestañas que
// ya existen en otras pantallas.
describe('ScrollableTabsComponent as a combined filter row (QUI-1315)', () => {
  async function setup() {
    await TestBed.configureTestingModule({ imports: [FilterRowHostComponent] }).compileComponents();
    const fixture = TestBed.createComponent(FilterRowHostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button.scrollable-tab'));
    const activeLabels = () =>
      buttons()
        .filter((b) => b.classList.contains('scrollable-tab--active'))
        .map((b) => b.textContent!.trim());
    return { fixture, root, buttons, activeLabels };
  }

  it('shows the tabs in extraActiveTabs as active next to activeTab', async () => {
    const { fixture, activeLabels } = await setup();
    expect(activeLabels()).toEqual(['Todos']);

    fixture.componentInstance.extra.set(['cat:2']);
    fixture.detectChanges();
    expect(activeLabels()).toEqual(['Todos', 'Postres']);
  });

  it('announces the extraActiveTabs as pressed too', async () => {
    const { fixture, buttons } = await setup();
    fixture.componentInstance.extra.set(['cat:2']);
    fixture.detectChanges();
    expect(buttons().map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'true',
      'false',
      'true',
    ]);
  });

  it('caps a long label with truncate and shows the full label as title', async () => {
    const { fixture, root } = await setup();
    const longName = 'Repuestos y accesorios para motocicletas de alto cilindraje';
    fixture.componentInstance.tabs.set([
      { id: 'all', label: 'Todos' },
      { id: 'cat:9', label: longName, truncate: true },
    ]);
    fixture.detectChanges();
    const [all, category] = Array.from(
      root.querySelectorAll<HTMLButtonElement>('button.scrollable-tab'),
    );
    const label = category.querySelector('span') as HTMLElement;
    expect(category.getAttribute('title')).toBe(longName);
    expect(label.textContent).toBe(longName);
    expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
    expect(label.getBoundingClientRect().width).toBeLessThanOrEqual(12 * 16 + 1);
    expect(all.hasAttribute('title')).toBeFalse();
  });

  it('draws one divider before a tab with dividerBefore, outside the tab buttons', async () => {
    const { root } = await setup();
    const dividers = root.querySelectorAll('.scrollable-tabs-divider');
    expect(dividers.length).toBe(1);
    expect(dividers[0].getAttribute('aria-hidden')).toBe('true');
    expect((dividers[0].nextElementSibling as HTMLElement).dataset['tabId']).toBe('cat:1');
  });

  it('projects extra content at the end of the scrollable row', async () => {
    const { root } = await setup();
    const slot = root.querySelector('nav .trailing-slot');
    expect(slot).not.toBeNull();
    expect(root.querySelector('nav')!.lastElementChild).toBe(slot);
  });

  it('shows the right arrow when tabs arrive after the first render', async () => {
    const { fixture, root } = await setup();
    fixture.componentInstance.tabs.set([{ id: 'all', label: 'Todos' }]);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fixture.detectChanges();
    expect(root.querySelector('.scroll-arrow--right')).toBeNull();

    fixture.componentInstance.tabs.set(
      Array.from({ length: 12 }, (_, i) => ({ id: `cat:${i}`, label: `Categoría ${i}` })),
    );
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fixture.detectChanges();
    expect(root.querySelector('.scroll-arrow--right')).not.toBeNull();
  });
});

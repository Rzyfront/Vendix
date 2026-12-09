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

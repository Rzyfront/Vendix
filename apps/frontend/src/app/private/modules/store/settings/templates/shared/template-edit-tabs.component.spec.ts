import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TemplateEditTabsComponent, type TemplateEditTab } from './template-edit-tabs.component';

type View = 'blocks' | 'columns' | 'design';

@Component({
  standalone: true,
  imports: [TemplateEditTabsComponent],
  template: `
    <app-template-edit-tabs
      panelClass="p-3"
      testIdPrefix="print-editor-tab-"
      [tabs]="tabs"
      [active]="active()"
      (selected)="active.set($event)"
    >
      <p data-testid="panel-content">Contenido de {{ active() }}</p>
    </app-template-edit-tabs>
  `,
})
class HostComponent {
  readonly tabs: TemplateEditTab<View>[] = [
    { id: 'blocks', label: 'Bloques', icon: 'layout-list' },
    { id: 'columns', label: 'Columnas', icon: 'columns' },
    { id: 'design', label: 'Diseño', icon: 'sliders' },
  ];
  readonly active = signal<View>('blocks');
}

/** QUI-1199 P15 · «Qué editar» of the print and email editors, WAI-ARIA tabs. */
describe('TemplateEditTabsComponent (QUI-1199 P15)', () => {
  let fixture: ComponentFixture<HostComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    await settle();
  });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const tabs = () => Array.from(root().querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const panel = () => root().querySelector('[role="tabpanel"]') as HTMLElement;
  const press = async (key: string) => {
    root()
      .querySelector('[role="tablist"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    await settle();
  };

  it('pinta las pestañas en orden con su nombre accesible y una sola en el orden de tabulación', () => {
    expect(root().querySelector('[role="tablist"]')!.getAttribute('aria-label')).toBe('Qué editar');
    expect(tabs().map((tab) => tab.textContent!.trim())).toEqual(['Bloques', 'Columnas', 'Diseño']);
    expect(tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(tabs().map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    expect(tabs().map((tab) => tab.getAttribute('data-testid'))).toEqual([
      'print-editor-tab-blocks',
      'print-editor-tab-columns',
      'print-editor-tab-design',
    ]);
    expect(tabs().every((tab) => tab.querySelector('app-icon') !== null)).toBeTrue();
  });

  it('el panel muestra lo proyectado y queda ligado a la pestaña activa', async () => {
    expect(panel().textContent).toContain('Contenido de blocks');
    expect(panel().classList).toContain('p-3');
    expect(tabs().every((tab) => tab.getAttribute('aria-controls') === panel().id)).toBeTrue();
    expect(panel().getAttribute('aria-labelledby')).toBe(tabs()[0].id);

    tabs()[2].click();
    await settle();
    expect(fixture.componentInstance.active()).toBe('design');
    expect(panel().getAttribute('aria-labelledby')).toBe(tabs()[2].id);
    expect(panel().textContent).toContain('Contenido de design');
  });

  it('H25 · el panel enfocable por teclado muestra un contorno visible', () => {
    expect(panel().classList).not.toContain('focus-visible:outline-none');
    expect(panel().classList).toContain('focus-visible:outline-2');
  });

  it('las flechas recorren las pestañas en círculo, Inicio y Fin van a los extremos, y el foco las sigue', async () => {
    tabs()[0].focus();
    await press('ArrowRight');
    expect(fixture.componentInstance.active()).toBe('columns');
    expect(document.activeElement).toBe(tabs()[1]);
    expect(tabs()[1].getAttribute('tabindex')).toBe('0');

    await press('End');
    expect(fixture.componentInstance.active()).toBe('design');
    await press('ArrowRight');
    expect(fixture.componentInstance.active()).toBe('blocks');
    await press('ArrowLeft');
    expect(fixture.componentInstance.active()).toBe('design');
    await press('Home');
    expect(fixture.componentInstance.active()).toBe('blocks');
    expect(document.activeElement).toBe(tabs()[0]);
  });

  it('otras teclas no cambian la pestaña ni se bloquean', async () => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    root().querySelector('[role="tablist"]')!.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBeFalse();
    expect(fixture.componentInstance.active()).toBe('blocks');
  });

  it('dos editores en la misma página no repiten los ids de pestañas y panel', () => {
    const other = TestBed.createComponent(HostComponent);
    other.detectChanges();
    const otherPanel = (other.nativeElement as HTMLElement).querySelector('[role="tabpanel"]')!;
    expect(otherPanel.id).not.toBe(panel().id);
  });
});

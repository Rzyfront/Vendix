import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { PosOversellBadgeComponent } from './pos-oversell-badge.component';

const DETAIL = 'Pides 1 y hay 0 disponibles. Actualiza el inventario.';

@Component({
  standalone: true,
  imports: [PosOversellBadgeComponent, TooltipComponent],
  template: `
    <div (click)="lineClicks.set(lineClicks() + 1)">
      <app-pos-oversell-badge [detail]="detail"></app-pos-oversell-badge>
    </div>
    <app-tooltip content="Otro uso"><button type="button" id="other">Otro</button></app-tooltip>
  `,
})
class HostComponent {
  readonly detail = DETAIL;
  readonly lineClicks = signal(0);
}

describe('PosOversellBadgeComponent (QUI-1355)', () => {
  let fixture: ComponentFixture<HostComponent>;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();
  });

  afterEach(() => {
    fixture.destroy();
    fixture.nativeElement.remove();
  });

  const badge = (): HTMLButtonElement =>
    fixture.nativeElement.querySelector('[data-testid="cart-oversell-badge"]');
  // The tooltip moves itself to <body>.
  const openTooltip = (): HTMLElement | null =>
    document.body.querySelector('.tooltip-container.visible');

  it('en la línea solo se lee «Sobreventa» y el lector recibe la explicación completa', () => {
    expect(badge().textContent?.trim()).toBe('Sobreventa');
    expect(badge().getAttribute('aria-label')).toBe(`Sobreventa. ${DETAIL}`);
    expect(openTooltip()).toBeNull();
  });

  it('al tocar abre la explicación sin tocar la línea; tocar fuera la cierra', async () => {
    badge().click();
    await fixture.whenStable();
    expect(openTooltip()?.textContent?.trim()).toBe(DETAIL);
    expect(fixture.componentInstance.lineClicks()).toBe(0);

    badge().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await fixture.whenStable();
    expect(openTooltip()).not.toBeNull();

    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await fixture.whenStable();
    expect(openTooltip()).toBeNull();
  });

  it('abre con el foco del teclado y cierra con Escape', async () => {
    badge().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await fixture.whenStable();
    expect(openTooltip()?.textContent?.trim()).toBe(DETAIL);

    badge().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(openTooltip()).toBeNull();
  });

  it('abre al pasar el mouse', async () => {
    badge().closest('app-tooltip')!.dispatchEvent(new MouseEvent('mouseenter'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await fixture.whenStable();
    expect(openTooltip()?.textContent?.trim()).toBe(DETAIL);
  });

  it('en 390 px la explicación queda completa dentro de la pantalla', async () => {
    spyOnProperty(window, 'visualViewport').and.returnValue({
      width: 390, height: 700, offsetLeft: 0, offsetTop: 0,
    } as VisualViewport);
    const tag = badge().closest('app-pos-oversell-badge') as HTMLElement;
    tag.style.cssText = 'position:fixed;top:300px;left:310px';
    badge().click();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await fixture.whenStable();
    const tooltip = openTooltip()!;
    const rect = tooltip.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(390);
    const content = tooltip.querySelector('.tooltip-content') as HTMLElement;
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    expect(content.getBoundingClientRect().right).toBeLessThanOrEqual(390);
  });

  it('los demás tooltips siguen sin abrir con el clic', async () => {
    (fixture.nativeElement.querySelector('#other') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(openTooltip()).toBeNull();
  });
});

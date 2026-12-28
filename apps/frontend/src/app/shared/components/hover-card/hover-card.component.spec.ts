import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { HoverCardComponent } from './hover-card.component';

@Component({
  standalone: true,
  imports: [HoverCardComponent],
  template: `
    <div style="overflow: hidden; width: 120px; margin: 300px 0 0 40px">
      <app-hover-card #hover label="Uso de IA">
        <button id="trigger" (click)="hover.toggle()">38 %</button>
        <ng-template #card>
          <div style="width: 200px; height: 80px"><a id="inside" href="#x" (click)="$event.preventDefault()">Ver detalle</a></div>
        </ng-template>
      </app-hover-card>
    </div>
    <button id="outside">Otro</button>
  `,
})
class HostComponent {}

describe('QUI-1476 · app-hover-card', () => {
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;
  const card = () => el.querySelector<HTMLElement>('[data-testid="hover-card"]');
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const pointer = (type: string, pointerType: string) =>
    el.querySelector('app-hover-card')!.dispatchEvent(new PointerEvent(type, { pointerType }));

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    el = fixture.nativeElement as HTMLElement;
    document.body.appendChild(el);
    await fixture.whenStable();
  });
  afterEach(() => el.remove());

  it('con el mouse abre al pasar y cierra al salir', async () => {
    expect(card()).toBeNull();
    pointer('pointerenter', 'mouse');
    await wait(180);
    await fixture.whenStable();
    expect(card()).not.toBeNull();
    pointer('pointerleave', 'mouse');
    await wait(280);
    await fixture.whenStable();
    expect(card()).toBeNull();
  });

  it('con toque abre y cierra al tocar, y se cierra al tocar afuera', async () => {
    pointer('pointerenter', 'touch');
    const trigger = el.querySelector<HTMLElement>('#trigger')!;
    trigger.click();
    await fixture.whenStable();
    expect(card()).not.toBeNull();
    trigger.click();
    await fixture.whenStable();
    expect(card()).toBeNull();

    trigger.click();
    await fixture.whenStable();
    el.querySelector('#outside')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await fixture.whenStable();
    expect(card()).toBeNull();
  });

  it('Escape cierra y devuelve el foco sin volver a abrir', async () => {
    el.querySelector<HTMLElement>('#trigger')!.click();
    await fixture.whenStable();
    el.querySelector<HTMLElement>('#inside')!.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(card()).toBeNull();
    expect(document.activeElement?.id).toBe('trigger');
  });

  it('se ve completa encima de su botón aunque el contenedor recorte', async () => {
    el.querySelector<HTMLElement>('#trigger')!.click();
    await fixture.whenStable();
    await wait(50);
    const box = card()!.getBoundingClientRect();
    expect(box.width).toBeGreaterThan(200);
    expect(box.bottom).toBeLessThanOrEqual(el.querySelector('#trigger')!.getBoundingClientRect().top);
    expect(document.elementFromPoint(box.right - 20, box.top + 20)?.closest('[data-testid="hover-card"]')).toBe(card());
  });

  for (const theme of ['light', 'dark']) {
    it(`con el tema vidrio (${theme}) no queda transparente dentro del menú de celular`, async () => {
      const root = document.documentElement;
      const before = ['data-theme', 'data-theme-preset'].map((name) => [name, root.getAttribute(name)] as const);
      root.setAttribute('data-theme', theme);
      root.setAttribute('data-theme-preset', 'glass');
      el.classList.add('sidebar-mobile');
      try {
        el.querySelector<HTMLElement>('#trigger')!.click();
        await fixture.whenStable();
        const { backgroundColor } = getComputedStyle(card()!);
        const alpha = Number(/^rgba\(.*,\s*([\d.]+)\)$/.exec(backgroundColor)?.[1] ?? 1);
        expect(alpha).withContext(backgroundColor).toBeGreaterThanOrEqual(0.86);
      } finally {
        for (const [name, value] of before) {
          if (value === null) root.removeAttribute(name);
          else root.setAttribute(name, value);
        }
      }
    });
  }

  it('al seguir un enlace de la tarjeta se cierra', async () => {
    el.querySelector<HTMLElement>('#trigger')!.click();
    await fixture.whenStable();
    el.querySelector<HTMLElement>('#inside')!.click();
    await fixture.whenStable();
    expect(card()).toBeNull();
  });
});

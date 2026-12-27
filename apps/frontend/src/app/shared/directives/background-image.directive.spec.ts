import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { rememberImageSizes } from '../utils/image-sizes.util';
import { BackgroundImageDirective } from './background-image.directive';

const PIXEL = document.createElement('canvas').toDataURL();

@Component({
  standalone: true,
  imports: [BackgroundImageDirective],
  template: `<section [appBackgroundImage]="css()" style="width: 300px; height: 200px"></section>`,
})
class HostComponent {
  readonly css = signal<string | null>(null);
}

describe('BackgroundImageDirective', () => {
  const setup = (url: string | null) => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.css.set(url && `url("${url}")`);
    fixture.detectChanges();
    const section: HTMLElement = fixture.nativeElement.querySelector('section');
    const settle = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        fixture.detectChanges();
      }
    };
    return { fixture, section, settle };
  };

  it('sin tamaños livianos muestra la foto de siempre', () => {
    const { fixture, section } = setup(PIXEL);
    fixture.detectChanges();
    expect(section.style.backgroundImage).toContain(PIXEL);
    fixture.componentInstance.css.set(null);
    fixture.detectChanges();
    expect(section.style.backgroundImage).toBe('');
  });

  it('si el tamaño liviano no carga, usa la completa', async () => {
    const full = 'https://b.invalid/fondo.webp';
    rememberImageSizes({ [full]: { base: '/no-existe/fondo-', widths: [160, 480], width: 900, height: 600 } });
    const { section, settle } = setup(full);
    await settle(() => section.style.backgroundImage !== '');
    expect(section.style.backgroundImage).toContain(full);
  });

  it('muestra el tamaño liviano cuando carga', async () => {
    const full = 'https://b.invalid/otro.webp';
    // El `#` deja el ancho fuera de los datos: la imagen carga sin red.
    rememberImageSizes({ [full]: { base: `${PIXEL}#`, widths: [160, 480, 1200], width: 900, height: 600 } });
    const { section, settle } = setup(full);
    await settle(() => section.style.backgroundImage !== '');
    expect(section.style.backgroundImage).toContain(PIXEL);
    expect(section.style.backgroundImage).not.toContain(full);
  });
});

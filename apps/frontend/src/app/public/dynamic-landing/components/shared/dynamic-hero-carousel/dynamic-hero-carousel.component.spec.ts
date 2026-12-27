import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { VendixWebpPipe } from '../../../../../shared/pipes/vendix-webp.pipe';
import { DynamicHeroCarouselComponent } from './dynamic-hero-carousel.component';

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

describe('Portada: fotos del carrusel', () => {
  const open = async () => {
    const fixture = TestBed.configureTestingModule({
      providers: [provideRouter([])],
    }).createComponent(DynamicHeroCarouselComponent);
    fixture.componentRef.setInput(
      'slides',
      ['Uno', 'Dos', 'Tres'].map((message) => ({ image: PIXEL, message, subtitle: '' })),
    );
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    return { fixture, el, photos: () => Array.from(el.querySelectorAll('img')) };
  };

  it('al abrir solo pide la primera, con prioridad y medidas declaradas', async () => {
    const { photos } = await open();
    expect(photos().map((photo) => photo.alt)).toEqual(['Uno']);
    expect(photos()[0].getAttribute('fetchpriority')).toBe('high');
    expect(photos()[0].getAttribute('width')).toBe('1920');
    expect(photos()[0].getAttribute('height')).toBe('1280');
  });

  it('pide otra foto cuando la persona pasa a ella y conserva las anteriores', async () => {
    const { fixture, el, photos } = await open();
    el.querySelectorAll<HTMLButtonElement>('.pagination-bullet')[2].click();
    await fixture.whenStable();
    expect(photos().map((photo) => photo.alt)).toEqual(['Uno', 'Tres']);
    expect(el.querySelector('.hero-slide.active img')?.getAttribute('alt')).toBe('Tres');
  });
});

describe('Logo de Vendix en WebP', () => {
  const pipe = new VendixWebpPipe();

  it('ofrece la copia liviana solo para los logos propios', () => {
    expect(pipe.transform('vlogomono.png')).toBe('vlogomono.webp');
    expect(pipe.transform('/vlogo-128.png')).toBe('/vlogo-128.webp');
    expect(pipe.transform('https://cdn.example.com/vlogomono.png')).toBeNull();
    expect(pipe.transform('')).toBeNull();
    expect(pipe.transform(null)).toBeNull();
  });
});

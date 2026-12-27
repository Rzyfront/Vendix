import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { IMAGE_DISPLAY, ImageSizes, coverDisplay, coverWidth, logoSizes, pickImageWidth, productImageSizes, rememberImageSizes } from '../utils/image-sizes.util';
import { AppImageDirective } from './app-image.directive';

const px = (n: number) => `data:image/gif;base64,R0lGODlhAQABAAAAACw=#${n}`;
const sizes = (base = 'https://img.invalid/img/a/'): ImageSizes => ({ base, widths: [160, 320, 480, 900], width: 900, height: 600 });

@Component({
  standalone: true,
  imports: [AppImageDirective],
  template: `<img [appImage]="full()" [thumbnail]="thumb()" [imageSizes]="light()" display="50vw" [coverRatio]="frame()" [fixedWidth]="fixed()" [priority]="priority()" alt="" (error)="failures.set(failures() + 1)" />`,
})
class HostComponent {
  readonly full = signal<string | null>(px(2));
  readonly thumb = signal<string | null | undefined>(px(1));
  readonly light = signal<ImageSizes | null | undefined>(null);
  readonly fixed = signal<number | null>(null);
  readonly priority = signal(false);
  readonly frame = signal<number | null>(null);
  readonly failures = signal(0);
}

describe('AppImageDirective', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  let img: HTMLImageElement;

  beforeEach(() => {
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    fixture.detectChanges();
    img = fixture.nativeElement.querySelector('img');
  });

  const attr = (name: string) => img.getAttribute(name);
  const fail = () => {
    img.dispatchEvent(new Event('error'));
    fixture.detectChanges();
  };

  describe('sin tamaños livianos (como hoy)', () => {
    it('usa la miniatura y no agrega tamaños ni medidas', () => {
      expect(attr('src')).toBe(px(1));
      for (const name of ['srcset', 'sizes', 'width', 'height']) expect(attr(name)).toBeNull();
    });

    it('sin miniatura, o si no carga, muestra la foto completa', () => {
      host.thumb.set(undefined);
      fixture.detectChanges();
      expect(attr('src')).toBe(px(2));
      host.thumb.set(px(3));
      fixture.detectChanges();
      expect(attr('src')).toBe(px(3));
      fail();
      expect(attr('src')).toBe(px(2));
    });

    it('si solo cambia la firma del enlace, no vuelve a pedir la que falló', () => {
      host.thumb.set(`${px(1)}?X-Amz-Signature=a`);
      fixture.detectChanges();
      fail();
      host.thumb.set(`${px(1)}?X-Amz-Signature=b`);
      fixture.detectChanges();
      expect(attr('src')).toBe(px(2));
    });
  });

  describe('con tamaños livianos', () => {
    beforeEach(() => {
      host.light.set(sizes());
      fixture.detectChanges();
    });

    it('ofrece todos los anchos y reserva el espacio', () => {
      expect(attr('srcset')).toBe([160, 320, 480, 900].map((w) => `https://img.invalid/img/a/${w}.webp ${w}w`).join(', '));
      expect(attr('sizes')).toBe('50vw');
      expect([attr('width'), attr('height')]).toEqual(['900', '600']);
    });

    it('si no cargan pasa a la miniatura y luego a la completa', () => {
      fail();
      expect(attr('srcset')).toBeNull();
      expect(attr('src')).toBe(px(1));
      fail();
      expect(attr('src')).toBe(px(2));
      fail();
      expect(attr('src')).toBe(px(2));
    });

    it('si cambia la foto, intenta con los tamaños nuevos', () => {
      fail();
      host.light.set(sizes('https://img.invalid/img/b/'));
      fixture.detectChanges();
      expect(attr('srcset')).toContain('/img/b/160.webp 160w');
    });

    it('en un marco que recorta, una foto horizontal pide un archivo más ancho', () => {
      host.frame.set(1);
      fixture.detectChanges();
      expect(attr('sizes')).toBe('75vw');
    });

    it('con ancho fijo pide un solo archivo', () => {
      host.fixed.set(300);
      fixture.detectChanges();
      expect(attr('srcset')).toBeNull();
      expect(attr('src')).toBe('https://img.invalid/img/a/320.webp');
    });
  });

  it('la pantalla se entera del fallo solo cuando ya no queda otra versión', () => {
    host.light.set(sizes());
    fixture.detectChanges();
    fail();
    fail();
    expect(host.failures()).toBe(0);
    expect(attr('src')).toBe(px(2));
    fail();
    expect(host.failures()).toBe(1);
  });

  it('sin `imageSizes`, usa los tamaños que llegaron con la respuesta', () => {
    const photo = 'https://b.invalid/panel/pizza.webp';
    rememberImageSizes({ [photo]: sizes('https://img.invalid/img/p/') });
    host.thumb.set(null);
    host.full.set(`${photo}?X-Amz-Signature=nueva`);
    fixture.detectChanges();
    expect(attr('srcset')).toContain('/img/p/160.webp 160w');
    fail();
    expect(attr('src')).toBe(`${photo}?X-Amz-Signature=nueva`);
  });

  it('carga al acercarse, salvo la imagen principal', () => {
    expect([attr('loading'), attr('fetchpriority')]).toEqual(['lazy', null]);
    host.priority.set(true);
    fixture.detectChanges();
    expect([attr('loading'), attr('fetchpriority')]).toEqual(['eager', 'high']);
  });
});

@Component({
  standalone: true,
  imports: [AppImageDirective],
  template: `
    <div style="width: 200px">
      @for (css of frames; track css) {
        <img [src]="url" [class]="css" alt="" />
        <img [appImage]="url" [imageSizes]="light()" [class]="css" alt="" />
      }
    </div>`,
})
class FramesHostComponent {
  /** Marcos del POS, las listas y las páginas públicas. */
  readonly frames = ['w-10 h-10 object-cover', 'w-14 h-14 object-contain', 'h-16 w-16 shrink-0 rounded-full object-cover', 'aspect-square w-full object-cover', 'aspect-video w-full object-cover', 'aspect-[4/3] w-full object-cover'];
  readonly url = px(9);
  readonly light = signal<ImageSizes | null>(null);
}

it('AppImageDirective no cambia el tamaño en pantalla, con o sin tamaños livianos', () => {
  const fixture = TestBed.createComponent(FramesHostComponent);
  for (const light of [null, sizes()]) {
    fixture.componentInstance.light.set(light);
    fixture.detectChanges();
    const boxes = [...fixture.nativeElement.querySelectorAll('img')].map((img: HTMLImageElement) => [img.offsetWidth, img.offsetHeight]);
    for (let i = 0; i < boxes.length; i += 2) {
      expect(boxes[i][0]).toBeGreaterThan(0);
      expect(boxes[i + 1]).withContext(fixture.componentInstance.frames[i / 2]).toEqual(boxes[i]);
    }
  }
});

describe('utilidades de tamaños', () => {
  it('elige el menor ancho suficiente o el mayor disponible', () => {
    expect([100, 160, 200, 2000].map((w) => pickImageWidth(sizes(), w))).toEqual([160, 160, 320, 900]);
  });

  it('en un marco de alto fijo, una foto muy ancha pide según el alto', () => {
    expect(coverDisplay(sizes(), [{ media: '(min-width: 768px)', height: 448 }, { height: 212 }]))
      .toBe('(min-width: 768px) max(100vw, 672px), max(100vw, 318px)');
  });

  describe('foto en un marco cuadrado que recorta', () => {
    const photo = (width: number, height: number): ImageSizes => ({ ...sizes(), width, height });

    it('16:9: agranda cada ancho y no toca las condiciones de pantalla', () => {
      expect(coverWidth(IMAGE_DISPLAY.card, photo(1600, 900), 1)).toBe(
        '(max-width: 767px) and (min-resolution: 2.5dppx) 64vw, (max-width: 767px) 82vw, (max-width: 1099px) 57vw, 534px',
      );
      expect(coverWidth(IMAGE_DISPLAY.thumb, photo(1600, 900), 1)).toBe('200px');
    });

    it('cuadrada, vertical, sin medidas o más angosta que el marco: queda igual', () => {
      for (const image of [photo(900, 900), photo(600, 900), photo(900, 0), null]) {
        expect(coverWidth(IMAGE_DISPLAY.card, image, 1)).toBe(IMAGE_DISPLAY.card);
      }
      expect(coverWidth('40vw', photo(1000, 900), 5 / 4)).toBe('40vw');
    });
  });

  it('busca los tamaños de la foto activa en galería y variantes', () => {
    const [main, variant] = [sizes(), sizes('https://img.invalid/img/v/')];
    const product = { image_url: 'a', images: [{ image_url: 'a', image_url_sizes: main }], variants: [{ image_url: 'v', image_url_sizes: variant }] };
    expect(productImageSizes(product, 'a')).toBe(main);
    expect(productImageSizes(product, 'v')).toBe(variant);
    expect(productImageSizes(product, 'z')).toBeNull();
    expect(productImageSizes(null, 'a')).toBeNull();
  });

  it('nunca asigna a un logo los tamaños de otro', () => {
    const own = sizes();
    expect(logoSizes('b', [{ url: 'a', sizes: sizes() }, { url: 'b', sizes: own }])).toBe(own);
    expect(logoSizes('c', [{ url: 'a', sizes: own }])).toBeNull();
    expect(logoSizes(null, [{ url: null, sizes: own }])).toBeNull();
  });
});

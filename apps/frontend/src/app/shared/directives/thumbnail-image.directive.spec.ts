import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ThumbnailImageDirective } from './thumbnail-image.directive';

const px = (n: number) => `data:image/gif;base64,R0lGODlhAQABAAAAACw=#${n}`;

@Component({
  standalone: true,
  imports: [ThumbnailImageDirective],
  template: `<img [appThumbnail]="thumb()" [full]="full()" [sizes]="sizes()" alt="" />`,
})
class HostComponent {
  readonly thumb = signal<string | null | undefined>(px(1));
  readonly full = signal<string | null>(px(2));
  readonly sizes = signal<string | null>(null);
}

describe('ThumbnailImageDirective', () => {
  let fixture: ComponentFixture<HostComponent>;
  let img: HTMLImageElement;

  beforeEach(() => {
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    img = fixture.nativeElement.querySelector('img');
  });

  const fail = () => {
    img.dispatchEvent(new Event('error'));
    fixture.detectChanges();
  };

  it('en una lista pequeña pide solo la miniatura', () => {
    expect(img.getAttribute('src')).toBe(px(1));
    expect(img.hasAttribute('srcset')).toBeFalse();
  });

  it('sin miniatura (API anterior o foto vieja) muestra la foto completa', () => {
    fixture.componentInstance.thumb.set(undefined);
    fixture.detectChanges();
    expect(img.getAttribute('src')).toBe(px(2));
  });

  it('si la miniatura no carga, pasa a la foto completa', () => {
    fail();
    expect(img.getAttribute('src')).toBe(px(2));
  });

  it('si después cambia la foto, vuelve a intentar con su miniatura', () => {
    fail();
    fixture.componentInstance.thumb.set(px(3));
    fixture.detectChanges();
    expect(img.getAttribute('src')).toBe(px(3));
  });

  it('en una tarjeta deja elegir al navegador y, si falla, queda la completa', () => {
    fixture.componentInstance.sizes.set('50vw');
    fixture.detectChanges();
    expect(img.getAttribute('srcset')).toBe(`${px(1)} 300w, ${px(2)} 1200w`);
    expect(img.getAttribute('sizes')).toBe('50vw');
    expect(img.getAttribute('src')).toBe(px(2));

    fail();
    expect(img.hasAttribute('srcset')).toBeFalse();
    expect(img.hasAttribute('sizes')).toBeFalse();
    expect(img.getAttribute('src')).toBe(px(2));
  });
});

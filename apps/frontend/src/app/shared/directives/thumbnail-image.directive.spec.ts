import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ThumbnailImageDirective } from './thumbnail-image.directive';

const px = (n: number) => `data:image/gif;base64,R0lGODlhAQABAAAAACw=#${n}`;

@Component({
  standalone: true,
  imports: [ThumbnailImageDirective],
  template: `<img [appThumbnail]="thumb()" [full]="full()" alt="" />`,
})
class HostComponent {
  readonly thumb = signal<string | null | undefined>(px(1));
  readonly full = signal<string | null>(px(2));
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

  it('si solo cambia la firma del enlace, no vuelve a pedir la que falló', () => {
    const { thumb, full } = fixture.componentInstance;
    thumb.set(`${px(1)}?X-Amz-Signature=a`);
    fixture.detectChanges();
    fail();
    thumb.set(`${px(1)}?X-Amz-Signature=b`);
    full.set(`${px(2)}?X-Amz-Signature=b`);
    fixture.detectChanges();
    expect(img.getAttribute('src')).toBe(`${px(2)}?X-Amz-Signature=b`);
  });
});

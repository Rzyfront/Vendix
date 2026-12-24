import { Directive, ElementRef, effect, inject, input, signal } from '@angular/core';
import { ImageSizes, imageSizeUrl, knownImageSizes, pickImageWidth } from '../utils/image-sizes.util';

/**
 * Foto de fondo en su tamaño liviano: `<section [appBackgroundImage]="css()">`,
 * donde `css` es el `url("…")` de siempre. Sin tamaños livianos la muestra tal
 * cual; con ellos espera a que cargue y, si falla, usa la completa.
 */
@Directive({
  selector: '[appBackgroundImage]',
  standalone: true,
  host: { '[style.background-image]': 'shown()' },
})
export class BackgroundImageDirective {
  readonly appBackgroundImage = input<string | null>(null);
  protected readonly shown = signal<string | null>(null);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    effect((onCleanup) => {
      const css = this.appBackgroundImage();
      const sizes = knownImageSizes(/^url\("(.+)"\)$/.exec(css ?? '')?.[1]);
      if (!sizes) {
        this.shown.set(css);
        return;
      }
      const light = imageSizeUrl(sizes, pickImageWidth(sizes, this.wantedWidth(sizes)));
      const probe = new Image();
      probe.onload = () => this.shown.set(`url("${light}")`);
      probe.onerror = () => this.shown.set(css);
      probe.src = light;
      onCleanup(() => {
        probe.onload = null;
        probe.onerror = null;
      });
    });
  }

  /** El fondo cubre el marco: manda el ancho o, si la foto es más ancha, el alto. */
  private wantedWidth(sizes: ImageSizes): number {
    const width = this.element.clientWidth || window.innerWidth;
    const height = this.element.clientHeight || 480;
    const shown = Math.max(width, sizes.height > 0 ? (height * sizes.width) / sizes.height : 0);
    return Math.ceil(shown * Math.min(window.devicePixelRatio || 1, 2));
  }
}

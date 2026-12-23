import { Directive, computed, input, signal } from '@angular/core';

/** Ancho real de la miniatura que crea el servidor (`ImageContext.PRODUCT`). */
const THUMBNAIL_WIDTH = 300;
/** Ancho máximo de la foto completa que guarda el servidor. */
const FULL_WIDTH = 1200;

/**
 * Muestra una foto de producto con su miniatura cuando alcanza.
 *
 * - Listas pequeñas: `<img [appThumbnail]="p.thumbnail_url" [full]="p.image_url">`
 *   pide solo la miniatura.
 * - Tarjetas: con `sizes` (el ancho que ocupa en pantalla), el navegador elige
 *   entre miniatura y foto completa según la densidad del equipo. En la carta el
 *   ancho de celular se declara menor al real (20vw) para que use la miniatura:
 *   entre 300 y 1200 px no hay punto medio y la completa pesa diez veces más.
 *
 * Las fotos viejas o importadas pueden no tener miniatura: si no carga, se ve
 * la foto completa, como siempre. La miniatura es un recorte cuadrado, así que
 * solo sirve en marcos cuadrados con `object-fit: cover`.
 */
@Directive({
  selector: 'img[appThumbnail]',
  standalone: true,
  host: {
    '[attr.sizes]': 'usesSrcset() ? sizes() : null',
    '[attr.srcset]': 'srcset()',
    '[attr.src]': 'src()',
    '(error)': 'onError()',
  },
})
export class ThumbnailImageDirective {
  readonly appThumbnail = input<string | null | undefined>(null);
  readonly full = input<string | null | undefined>(null);
  readonly sizes = input<string | null>(null);

  /** Miniatura que no cargó. Por URL: si cambia la foto, se intenta de nuevo. */
  private readonly failedThumbnail = signal<string | null>(null);

  private readonly thumbnail = computed(() => {
    const url = this.appThumbnail();
    return url && url !== this.failedThumbnail() ? url : null;
  });

  protected readonly usesSrcset = computed(
    () => !!this.sizes() && !!this.thumbnail() && !!this.full(),
  );

  protected readonly srcset = computed(() =>
    this.usesSrcset()
      ? `${this.thumbnail()} ${THUMBNAIL_WIDTH}w, ${this.full()} ${FULL_WIDTH}w`
      : null,
  );

  protected readonly src = computed(() =>
    this.usesSrcset() ? this.full() : (this.thumbnail() ?? this.full() ?? null),
  );

  protected onError(): void {
    const url = this.thumbnail();
    if (url) this.failedThumbnail.set(url);
  }
}

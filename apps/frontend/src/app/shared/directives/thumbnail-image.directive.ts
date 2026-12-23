import { Directive, computed, input, signal } from '@angular/core';

/** La firma del enlace cambia en cada respuesta; la foto es la misma. */
const withoutSignature = (url: string) => url.split('?')[0];

/**
 * Muestra una foto de producto con su miniatura en listas pequeñas:
 * `<img [appThumbnail]="p.thumbnail_url" [full]="p.image_url">`.
 *
 * Las fotos viejas o importadas pueden no tener miniatura: si no carga, se ve
 * la foto completa, como siempre. La miniatura es un recorte cuadrado de
 * 300 px: úsala solo en marcos cuadrados de hasta 100 px con
 * `object-fit: cover`. En uno más grande se ve borrosa en celulares.
 */
@Directive({
  selector: 'img[appThumbnail]',
  standalone: true,
  host: {
    '[attr.src]': 'src()',
    '(error)': 'onError()',
  },
})
export class ThumbnailImageDirective {
  readonly appThumbnail = input<string | null | undefined>(null);
  readonly full = input<string | null | undefined>(null);

  /** Miniatura que no cargó, sin firma. Si cambia la foto, se intenta de nuevo. */
  private readonly failedThumbnail = signal<string | null>(null);

  private readonly thumbnail = computed(() => {
    const url = this.appThumbnail();
    return url && withoutSignature(url) !== this.failedThumbnail() ? url : null;
  });

  protected readonly src = computed(() => this.thumbnail() ?? this.full() ?? null);

  protected onError(): void {
    const url = this.thumbnail();
    if (url) this.failedThumbnail.set(withoutSignature(url));
  }
}

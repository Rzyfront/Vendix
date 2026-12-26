import { Directive, ElementRef, computed, inject, input, signal } from '@angular/core';
import {
  ImageSizes,
  coverWidth,
  imageSizeUrl,
  knownImageSizes,
  pickImageWidth,
  withoutSignature,
} from '../utils/image-sizes.util';

/**
 * Pieza única para mostrar imágenes de la tienda:
 *
 * `<img [appImage]="p.image_url" [imageSizes]="p.image_url_sizes" [display]="IMAGE_DISPLAY.card" [alt]="p.name">`
 *
 * - Con tamaños livianos, el navegador baja solo el que necesita. Si no
 *   existen o no cargan, usa la miniatura (si se indicó) y luego la completa.
 * - En el panel, el POS y las páginas públicas `imageSizes` sobra: los tamaños
 *   llegan con cada respuesta y se buscan por el enlace.
 * - Reserva el espacio con las medidas reales. El fondo suave lo pone el marco.
 * - Carga al acercarse; `priority` es para la imagen principal de la página.
 *
 * El `<img>` debe tener ancho y alto por CSS. Si el ancho es automático (logos)
 * usa `fixedWidth`: con `display`, el tamaño en pantalla cambiaría.
 * Si el marco recorta (`object-fit: cover`), indica su proporción en `coverRatio`.
 */
@Directive({
  selector: 'img[appImage]',
  standalone: true,
  // El orden importa: `src` va al final para no bajar primero otro tamaño.
  host: {
    '[attr.loading]': "priority() || eager() ? 'eager' : 'lazy'",
    '[attr.fetchpriority]': "priority() ? 'high' : null",
    '[attr.width]': 'light()?.width ?? null',
    '[attr.height]': 'light()?.height ?? null',
    '[attr.sizes]': 'srcset() ? shownWidth() : null',
    '[attr.srcset]': 'srcset()',
    '[attr.src]': 'src()',
    decoding: 'async',
  },
})
export class AppImageDirective {
  /** Enlace de siempre (foto completa). */
  readonly appImage = input<string | null | undefined>(null);
  readonly imageSizes = input<ImageSizes | null | undefined>(null);
  /**
   * Miniatura de 300 px recortada en cuadrado, para fotos sin tamaños livianos.
   * Solo en marcos cuadrados de hasta 100 px con `object-fit: cover`.
   */
  readonly thumbnail = input<string | null | undefined>(null);
  /** Cuánto ocupa en pantalla: valor del atributo `sizes`. */
  readonly display = input<string>('100vw');
  /**
   * Ancho ÷ alto del marco si recorta la foto (`object-fit: cover`). Sin esto,
   * una foto horizontal baja un archivo chico y se ve borrosa.
   */
  readonly coverRatio = input<number | null>(null);
  /** Pide un solo archivo de al menos este ancho, en vez de dejar elegir. */
  readonly fixedWidth = input<number | null>(null);
  /** La imagen principal de la página: se pide primero. */
  readonly priority = input(false);
  /** Siempre a la vista (logos): no espera a que la persona se acerque. */
  readonly eager = input(false);

  /** Lo que no cargó, sin firma. Si cambia la foto, se intenta de nuevo. */
  private readonly failed = signal<ReadonlySet<string>>(new Set());

  protected readonly light = computed(() => {
    const sizes = this.imageSizes() ?? knownImageSizes(this.appImage());
    return sizes?.widths?.length && !this.failed().has(sizes.base) ? sizes : null;
  });

  protected readonly srcset = computed(() => {
    const sizes = this.light();
    if (!sizes || this.fixedWidth()) return null;
    return sizes.widths.map((width) => `${imageSizeUrl(sizes, width)} ${width}w`).join(', ');
  });

  protected readonly shownWidth = computed(() => {
    const ratio = this.coverRatio();
    return ratio ? coverWidth(this.display(), this.light(), ratio) : this.display();
  });

  private readonly smallThumbnail = computed(() => {
    const url = this.thumbnail();
    return url && !this.failed().has(withoutSignature(url)) ? url : null;
  });

  protected readonly src = computed(() => {
    const sizes = this.light();
    // Sin `srcset` (navegadores viejos) un tamaño medio sirve para todo.
    if (sizes) return imageSizeUrl(sizes, pickImageWidth(sizes, this.fixedWidth() ?? 800));
    return this.smallThumbnail() ?? this.appImage() ?? null;
  });

  constructor() {
    // Antes que el `(error)` de la pantalla, que suele ocultar la foto: mientras
    // quede otra versión por probar, para ella no ha fallado.
    inject<ElementRef<HTMLImageElement>>(ElementRef).nativeElement.addEventListener(
      'error',
      (event) => this.onError(event),
      { capture: true },
    );
  }

  private onError(event: Event): void {
    const thumbnail = this.smallThumbnail();
    const culprit = this.light()?.base ?? (thumbnail && withoutSignature(thumbnail));
    if (!culprit) return;
    if (this.appImage()) event.stopImmediatePropagation();
    this.failed.update((failed) => new Set(failed).add(culprit));
  }
}

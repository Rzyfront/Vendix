import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, timeout } from 'rxjs';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { dataUrlToFile } from '../../../../../shared/utils/data-url.util';
import { randomUuid } from '../../../../../shared/utils/random-uuid.util';

export type ProductImageUploadStatus = 'uploading' | 'done' | 'failed';

/** Pasado este tiempo se da por fallida: no deja el guardado esperando. */
const UPLOAD_TIMEOUT_MS = 60_000;
/** Fotos al tiempo: más no llegan antes y cargan de más la conexión. */
const MAX_PARALLEL = 2;

/**
 * Sube las fotos del producto apenas se eligen, mientras la persona sigue
 * llenando el formulario. La pantalla conserva la foto (data URL) y al guardar
 * se cambia por la clave ya subida.
 *
 * Se provee en la página: cada formulario tiene la suya.
 */
@Injectable()
export class ProductImageUploads {
  private readonly uploader = inject(ImageUploadService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly entries = signal<
    ReadonlyMap<string, { status: ProductImageUploadStatus; key?: string }>
  >(new Map());
  private readonly queue: string[] = [];
  private readonly running = new Map<string, Promise<void>>();

  /** Empieza a subir las fotos nuevas; ignora las guardadas y las ya vistas. */
  track(...images: (string | null | undefined)[]): void {
    for (const image of images) {
      if (image?.startsWith('data:image') && !this.entries().has(image)) {
        this.enqueue(image);
      }
    }
  }

  retry(image: string): void {
    if (this.status(image) === 'failed') this.enqueue(image);
  }

  /** `null` = no es una foto nueva (ya estaba guardada). */
  status(image: string | null | undefined): ProductImageUploadStatus | null {
    return (image && this.entries().get(image)?.status) || null;
  }

  isUploading(images: (string | null | undefined)[]): boolean {
    return images.some((image) => this.status(image) === 'uploading');
  }

  /** Espera a que terminen (bien o mal) las fotos que se van a guardar. */
  async settle(images: (string | null | undefined)[]): Promise<void> {
    while (this.isUploading(images)) {
      await Promise.race(this.running.values());
    }
  }

  /**
   * Traductor de una sola guardada: cambia cada foto por su clave. Si no subió,
   * deja la foto completa y el servidor la guarda como siempre. Una misma clave
   * no se entrega dos veces, para que borrar una foto no borre la otra.
   */
  references(): (image: string) => string {
    const used = new Set<string>();
    return (image) => {
      const key = this.entries().get(image)?.key;
      if (!key || used.has(key)) return image;
      used.add(key);
      return key;
    };
  }

  private enqueue(image: string): void {
    this.update(image, { status: 'uploading' });
    this.queue.push(image);
    this.next();
  }

  private next(): void {
    while (this.running.size < MAX_PARALLEL && this.queue.length > 0) {
      const image = this.queue.shift() as string;
      this.running.set(
        image,
        this.upload(image).finally(() => {
          this.running.delete(image);
          this.next();
        }),
      );
    }
  }

  private async upload(image: string): Promise<void> {
    try {
      const { key } = await firstValueFrom(
        this.uploader
          .uploadFile(
            dataUrlToFile(image, `producto-${randomUuid()}.jpg`),
            'products',
            { isMainImage: true },
          )
          .pipe(timeout(UPLOAD_TIMEOUT_MS), takeUntilDestroyed(this.destroyRef)),
      );
      this.update(image, key ? { status: 'done', key } : { status: 'failed' });
    } catch {
      this.update(image, { status: 'failed' });
    }
  }

  private update(
    image: string,
    entry: { status: ProductImageUploadStatus; key?: string },
  ): void {
    this.entries.update((all) => new Map(all).set(image, entry));
  }
}

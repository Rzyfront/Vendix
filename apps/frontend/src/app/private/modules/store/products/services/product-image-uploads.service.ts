import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { Observable, ReplaySubject, firstValueFrom, map, takeUntil, timeout } from 'rxjs';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { dataUrlToFile } from '../../../../../shared/utils/data-url.util';
import { randomUuid } from '../../../../../shared/utils/random-uuid.util';

export type ProductImageUploadStatus = 'uploading' | 'done' | 'failed';

/** Lo que se guarda en lugar de una foto de la pantalla. */
export interface PhotoReference {
  value: string | null;
  /** La foto elegida no subió: `value` es la que ya tenía, si tenía. */
  missing: boolean;
  /** `value` ya estaba guardada en el producto: no hay nada que cambiar. */
  saved: boolean;
}

/** Traductor de una guardada (ver `references`). */
export type PhotoReferences = (
  image: string,
  previous?: readonly string[],
) => PhotoReference;

/** Pasado este tiempo se da por fallida: no deja el guardado esperando. */
const UPLOAD_TIMEOUT_MS = 60_000;
/** Fotos al tiempo: más no llegan antes y cargan de más la conexión. */
const MAX_PARALLEL = 2;

/** Sube una foto (data URL) a la carpeta de productos: su clave y un enlace para verla. */
export function uploadProductPhoto(
  uploader: ImageUploadService,
  image: string,
): Observable<{ key: string; url: string }> {
  return uploader
    .uploadFile(dataUrlToFile(image, `producto-${randomUuid()}.jpg`), 'products', {
      isMainImage: true,
    })
    .pipe(
      timeout(UPLOAD_TIMEOUT_MS),
      map(({ key, url }) => {
        if (!key) throw new Error('La subida no devolvió la foto');
        return { key, url: url || key };
      }),
    );
}

const isNewPhoto = (image: string | null | undefined): image is string =>
  !!image?.startsWith('data:');

/**
 * Sube las fotos del producto apenas se eligen, mientras la persona sigue
 * llenando el formulario. La pantalla conserva la foto (data URL) y al guardar
 * se cambia por la clave ya subida; la que no subió nunca viaja completa.
 *
 * Se provee en la página: cada formulario tiene la suya.
 */
@Injectable()
export class ProductImageUploads {
  private readonly uploader = inject(ImageUploadService);

  private readonly entries = signal<
    ReadonlyMap<string, { status: ProductImageUploadStatus; keys: string[] }>
  >(new Map());
  private readonly queue: string[] = [];
  private readonly running = new Map<string, Promise<void>>();
  /** Corta las subidas al salir de la página, salvo que haya un guardado en espera. */
  private readonly cancelled = new ReplaySubject<void>(1);
  private pendingSaves = 0;
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.cancelIfUnused();
    });
  }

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

  /** Todas terminaron, bien o mal, y cada uso de una foto tiene su archivo. */
  isReady(images: (string | null | undefined)[]): boolean {
    return (
      !images.some((image) => this.status(image) === 'uploading') &&
      this.missingCopies(images).length === 0
    );
  }

  /** Espera a que terminen (bien o mal) las fotos que se van a guardar. */
  async settle(images: (string | null | undefined)[]): Promise<void> {
    this.pendingSaves++;
    try {
      while (!this.isReady(images)) {
        this.missingCopies(images).forEach((image) => this.enqueue(image));
        await Promise.race(this.running.values());
      }
    } finally {
      this.pendingSaves--;
      this.cancelIfUnused();
    }
  }

  private cancelIfUnused(): void {
    if (this.destroyed && this.pendingSaves === 0) this.cancelled.next();
  }

  /**
   * Traductor de una sola guardada: cambia cada foto por su clave. Si no subió
   * (`missing`), entrega la más reciente de `previous` que sí sirva (la que ya
   * tenía), o `null`. Una misma clave no se entrega dos veces,
   * para que borrar una foto no borre la otra.
   */
  references(): PhotoReferences {
    const used = new Set<string>();
    return (image, previous = []) => {
      for (const candidate of [image, ...previous]) {
        const missing = candidate !== image;
        if (!isNewPhoto(candidate)) return { value: candidate, missing, saved: true };
        const key = this.entries()
          .get(candidate)
          ?.keys.find((k) => !used.has(k));
        if (key) {
          used.add(key);
          return { value: key, missing, saved: false };
        }
      }
      return { value: null, missing: true, saved: false };
    };
  }

  /** Fotos ya subidas que se usan más veces que los archivos que tienen. */
  private missingCopies(images: (string | null | undefined)[]): string[] {
    return [...new Set(images)].filter((image): image is string => {
      const entry = image ? this.entries().get(image) : undefined;
      return (
        entry?.status === 'done' &&
        entry.keys.length < images.filter((other) => other === image).length
      );
    });
  }

  private enqueue(image: string): void {
    this.update(image, 'uploading');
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
        uploadProductPhoto(this.uploader, image).pipe(
          takeUntil(this.cancelled),
        ),
      );
      this.update(image, 'done', key);
    } catch {
      this.update(image, 'failed');
    }
  }

  private update(
    image: string,
    status: ProductImageUploadStatus,
    key?: string,
  ): void {
    this.entries.update((all) => {
      const keys = all.get(image)?.keys ?? [];
      return new Map(all).set(image, { status, keys: key ? [...keys, key] : keys });
    });
  }
}

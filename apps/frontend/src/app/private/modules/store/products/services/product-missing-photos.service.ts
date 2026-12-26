import { Injectable, inject } from '@angular/core';
import { Subject, firstValueFrom } from 'rxjs';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import { ToastAction, ToastService } from '../../../../../shared/components/toast/toast.service';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { Product } from '../interfaces';
import { uploadProductPhoto } from './product-image-uploads.service';
import { PRODUCT_DELETED_MESSAGE, ProductsService } from './products.service';

/** Una foto elegida que no logró subir y con la que el producto no se guardó. */
export interface MissingPhoto {
  /** Cómo se nombra en el aviso: «foto 2», «foto de Camisa Roja». */
  label: string;
  /** La foto (data URL). */
  image: string;
  is_main?: boolean;
  /** Foto guardada que esta reemplaza: sigue en el producto hasta que suba la nueva. */
  replaces?: string;
  variant?: { id?: number; sku: string; name: string };
  /** Ya subió pero no se pudo poner: al reintentar no sube otra vez. */
  uploaded?: { key: string; url: string };
}

/** Una foto que «Reintentar» acaba de poner en un producto. */
export interface AttachedPhoto {
  productId: number;
  /** Enlace de la foto guardada. */
  image: string;
  is_main: boolean;
  /** La que salió del producto para darle lugar; su archivo ya no existe. */
  replaced?: string;
  variant?: { id: number; image_id?: number };
}

/** Reintentar no lo resuelve: se dice el motivo y no se ofrece de nuevo. */
class PhotoRejected extends Error {}

/** Lo que responde el servidor cuando repetir da lo mismo: foto dañada o sin permiso. */
const FINAL_ERRORS: Readonly<Record<string, string>> = {
  UPLOAD_IMAGE_UNREADABLE_001: ERROR_MESSAGES['UPLOAD_IMAGE_UNREADABLE_001'],
  UPLOAD_FORBIDDEN_001: 'No tienes permiso para agregar esta foto',
  AUTH_PERM_001: 'No tienes permiso para cambiar las fotos del producto',
  PROD_ARCHIVED_001: PRODUCT_DELETED_MESSAGE,
};

/** El motivo por el que reintentar no sirve, o null si puede funcionar otra vez. */
function finalReason(error: unknown): string | null {
  if (error instanceof PhotoRejected) return error.message;
  if (error === PRODUCT_DELETED_MESSAGE) return PRODUCT_DELETED_MESSAGE;
  const { error_code, error: body } = (error ?? {}) as {
    error_code?: string | null;
    error?: { error_code?: string } | null;
  };
  return FINAL_ERRORS[body?.error_code ?? error_code ?? ''] ?? null;
}

const MAX_PHOTOS = 5;

/** Misma foto aunque el enlace venga con otra firma o sea solo la clave. */
export function isSamePhoto(a: string, b: string): boolean {
  const path = (value: string) => {
    try {
      return decodeURIComponent(new URL(value, 'https://x').pathname);
    } catch {
      return value;
    }
  };
  return path(a) === path(b);
}

/**
 * Avisa qué fotos faltaron al guardar un producto y las reintenta. Vive fuera de
 * la página porque al guardar se vuelve a la lista.
 */
@Injectable({ providedIn: 'root' })
export class ProductMissingPhotos {
  private readonly toast = inject(ToastService);
  private readonly products = inject(ProductsService);
  private readonly uploader = inject(ImageUploadService);

  /**
   * Avisa al editor abierto: si sigue con el enlace anterior, al guardar pondría
   * una foto que ya no existe y quitaría la nueva.
   */
  readonly attached = new Subject<AttachedPhoto>();

  notify(productId: number, missing: MissingPhoto[]): void {
    if (missing.length === 0) return;
    const action: ToastAction = {
      label: 'Reintentar',
      onClick: () => {
        const shown = this.toast.toasts().find((t) => t.action === action);
        // Un segundo toque mientras se cierra no reintenta dos veces.
        if (!shown || shown.leaving) return;
        this.toast.dismiss(shown.id);
        void this.retry(productId, missing);
      },
    };
    const text =
      missing.length > 3
        ? `No subieron ${missing.length} fotos`
        : `No subió: ${missing.map((m) => m.label).join(', ')}`;
    this.toast.warning(text, {
      title: 'Producto guardado',
      action,
    });
  }

  private async retry(productId: number, missing: MissingPhoto[]): Promise<void> {
    this.toast.info(missing.length === 1 ? 'Subiendo la foto…' : 'Subiendo las fotos…');
    const failed: MissingPhoto[] = [];
    const rejected: string[] = [];
    const reasons = new Set<string>();
    // De a una: cada una se agrega sobre lo que dejó la anterior.
    for (const photo of missing) {
      try {
        await this.attach(productId, photo);
      } catch (error) {
        const reason = finalReason(error);
        if (reason) {
          rejected.push(photo.label);
          reasons.add(reason);
        } else {
          failed.push(photo);
        }
      }
    }
    if (rejected.length > 0) {
      this.toast.warning([...reasons].join('. '), {
        title: `No se agregó: ${rejected.join(', ')}`,
      });
    }
    if (failed.length > 0) this.notify(productId, failed);
    else if (rejected.length === 0) this.toast.success(missing.length === 1 ? 'Foto agregada' : 'Fotos agregadas');
  }

  private async attach(productId: number, photo: MissingPhoto): Promise<void> {
    photo.uploaded ??= await firstValueFrom(uploadProductPhoto(this.uploader, photo.image));
    const { key, url } = photo.uploaded;
    // Se lee después de subir: así incluye lo que haya cambiado mientras tanto.
    const product = await firstValueFrom(this.products.getProductById(productId));
    if (photo.variant) {
      await this.attachToVariant(product, photo.variant, photo.uploaded);
      return;
    }
    const images = this.ownPhotos(product);
    // El intento anterior sí la puso, aunque la respuesta no llegó.
    const already = images.find((image) => isSamePhoto(image.image_url, key));
    if (already) {
      const kept = product.product_images?.some(
        (image) => !!photo.replaces && isSamePhoto(image.image_url, photo.replaces),
      );
      this.attached.next({
        productId,
        image: url,
        is_main: already.is_main,
        replaced: kept ? undefined : photo.replaces,
      });
      return;
    }
    const replaced = photo.replaces
      ? images.findIndex((image) => isSamePhoto(image.image_url, photo.replaces as string))
      : -1;
    const is_main = replaced >= 0 ? images[replaced].is_main : !!photo.is_main;
    if (is_main) images.forEach((image) => (image.is_main = false));
    if (replaced >= 0) images[replaced] = { image_url: key, is_main };
    else if (images.length < MAX_PHOTOS) images.push({ image_url: key, is_main });
    else throw new PhotoRejected(`El producto ya tiene ${MAX_PHOTOS} fotos`);
    await firstValueFrom(this.products.updateProduct(productId, { images }));
    this.attached.next({
      productId,
      image: url,
      is_main,
      replaced: replaced >= 0 ? photo.replaces : undefined,
    });
  }

  private async attachToVariant(
    product: Product,
    wanted: { id?: number; sku: string; name: string },
    { key, url }: { key: string; url: string },
  ): Promise<void> {
    // Una variante recién creada no tiene id en la pantalla que la guardó.
    const variant = product.product_variants?.find((v) => {
      if (wanted.id) return v.id === wanted.id;
      return wanted.sku ? v.sku === wanted.sku : v.name === wanted.name;
    });
    if (!variant) throw new PhotoRejected('La variante ya no existe');
    const previous = product.product_images?.find((image) => image.id === variant.image_id);
    const image_id = await firstValueFrom(
      this.products.setVariantImage(product.id, variant.id, key),
    );
    // El servidor conserva la anterior si es la principal o la usa otra variante.
    const kept =
      !!previous?.is_main ||
      !!product.product_variants?.some(
        (v) => v.id !== variant.id && !!v.image_id && v.image_id === variant.image_id,
      );
    this.attached.next({
      productId: product.id,
      image: url,
      is_main: false,
      replaced: kept ? undefined : previous?.image_url,
      variant: { id: variant.id, image_id: image_id ?? undefined },
    });
  }

  /** Las del producto: el detalle también trae las de sus variantes. */
  private ownPhotos(product: Product): { image_url: string; is_main: boolean }[] {
    const ofVariants = new Set((product.product_variants ?? []).map((v) => v.image_id));
    return (product.product_images ?? [])
      .filter((image) => !ofVariants.has(image.id))
      .map((image) => ({ image_url: image.image_url, is_main: !!image.is_main }));
  }
}

import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ToastAction, ToastService } from '../../../../../shared/components/toast/toast.service';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { Product } from '../interfaces';
import { uploadProductPhoto } from './product-image-uploads.service';
import { ProductsService } from './products.service';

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
}

const MAX_PHOTOS = 5;

/** Misma foto aunque el enlace venga con otra firma o sea solo la clave. */
function isSamePhoto(a: string, b: string): boolean {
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
    // De a una: cada una se agrega sobre lo que dejó la anterior.
    for (const photo of missing) {
      try {
        await this.attach(productId, photo);
      } catch {
        failed.push(photo);
      }
    }
    if (failed.length > 0) this.notify(productId, failed);
    else this.toast.success(missing.length === 1 ? 'Foto agregada' : 'Fotos agregadas');
  }

  private async attach(productId: number, photo: MissingPhoto): Promise<void> {
    const key = await firstValueFrom(uploadProductPhoto(this.uploader, photo.image));
    // Se lee después de subir: así incluye lo que haya cambiado mientras tanto.
    const product = await firstValueFrom(this.products.getProductById(productId));
    if (photo.variant) {
      await this.attachToVariant(product, photo.variant, key);
      return;
    }
    const images = this.ownPhotos(product);
    const replaced = photo.replaces
      ? images.findIndex((image) => isSamePhoto(image.image_url, photo.replaces as string))
      : -1;
    const is_main = replaced >= 0 ? images[replaced].is_main : !!photo.is_main;
    if (is_main) images.forEach((image) => (image.is_main = false));
    if (replaced >= 0) images[replaced] = { image_url: key, is_main };
    else if (images.length < MAX_PHOTOS) images.push({ image_url: key, is_main });
    else throw new Error('El producto ya tiene todas sus fotos');
    await firstValueFrom(this.products.updateProduct(productId, { images }));
  }

  private async attachToVariant(
    product: Product,
    wanted: { id?: number; sku: string; name: string },
    key: string,
  ): Promise<void> {
    // Una variante recién creada no tiene id en la pantalla que la guardó.
    const variant = product.product_variants?.find((v) => {
      if (wanted.id) return v.id === wanted.id;
      return wanted.sku ? v.sku === wanted.sku : v.name === wanted.name;
    });
    if (!variant) throw new Error('La variante ya no existe');
    await firstValueFrom(this.products.setVariantImage(product.id, variant.id, key));
  }

  /** Las del producto: el detalle también trae las de sus variantes. */
  private ownPhotos(product: Product): { image_url: string; is_main: boolean }[] {
    const ofVariants = new Set((product.product_variants ?? []).map((v) => v.image_id));
    return (product.product_images ?? [])
      .filter((image) => !ofVariants.has(image.id))
      .map((image) => ({ image_url: image.image_url, is_main: !!image.is_main }));
  }
}

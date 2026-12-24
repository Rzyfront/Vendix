import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, from, mergeMap } from 'rxjs';
import { PublicImageSizes, PublicImagesService } from './public-images.service';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isStorageUrl = (value: string) =>
  value.startsWith('https://') && value.includes('.amazonaws.com/');

/** Recorre todos los textos de una respuesta. */
function forEachText(node: unknown, visit: (value: string) => void): void {
  if (typeof node === 'string') visit(node);
  else if (Array.isArray(node)) node.forEach((item) => forEachText(item, visit));
  else if (isPlainObject(node)) Object.values(node).forEach((item) => forEachText(item, visit));
}

/**
 * Agrega, junto a cada enlace de imagen de la respuesta, los tamaños livianos:
 * `image_url` → `image_url_sizes`, `logo_url` → `logo_url_sizes`, etc.
 *
 * El campo actual no cambia (app móvil e integraciones). Si la entrega pública
 * está apagada, no hay copia o algo falla, la respuesta sale igual que antes.
 * Úsalo solo en controladores que muestran imágenes de la tienda en línea.
 */
@Injectable()
export class ImageSizesInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ImageSizesInterceptor.name);

  // Nest lo crea dentro del módulo de cada controlador: solo puede depender de
  // lo que exporta `PublicImagesModule`, que es global.
  constructor(private readonly images: PublicImagesService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const isStream = Reflect.getMetadata('__sse__', context.getHandler()) === true;
    if (!this.images.config.base_url || isStream) return next.handle();
    return next.handle().pipe(mergeMap((body) => from(this.withSizes(body))));
  }

  private async withSizes(body: unknown): Promise<unknown> {
    try {
      const keys = new Map<string, string>();
      this.collect(body, keys);
      if (keys.size === 0) return body;
      const sizes = await this.images.describe(keys.values());
      return sizes.size === 0 ? body : this.attach(body, keys, sizes);
    } catch (error) {
      this.logger.warn(`Respuesta sin tamaños de imagen: ${(error as Error)?.message}`);
      return body;
    }
  }

  /** Junta los enlaces a nuestro almacenamiento: enlace → ruta. */
  private collect(body: unknown, keys: Map<string, string>): void {
    forEachText(body, (value) => {
      if (!isStorageUrl(value)) return;
      const key = this.images.keyOf(value);
      if (key) keys.set(value, key);
    });
  }

  /** Copia solo las ramas que cambian: el objeto original puede estar en caché. */
  private attach(
    node: unknown,
    keys: Map<string, string>,
    sizes: Map<string, PublicImageSizes>,
  ): unknown {
    if (Array.isArray(node)) {
      const items = node.map((item) => this.attach(item, keys, sizes));
      return items.some((item, i) => item !== node[i]) ? items : node;
    }
    if (!isPlainObject(node)) return node;
    let copy: Record<string, unknown> | null = null;
    for (const [field, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        const key = keys.get(value);
        const found = key ? sizes.get(key) : undefined;
        if (found) (copy ??= { ...node })[`${field}_sizes`] = found;
      } else {
        const next = this.attach(value, keys, sizes);
        if (next !== value) (copy ??= { ...node })[field] = next;
      }
    }
    return copy ?? node;
  }
}

/** Con esto en `Accept`, la web pide los tamaños de las fotos de la respuesta. */
const ASKS_FOR_SIZES = /\bimage-sizes=1\b/;
const APP_MEDIA_URL = /\/public\/apps\/media\/([0-9a-f-]{36})$/i;

/**
 * Panel, POS y páginas públicas: agrega al final de la respuesta un índice
 * `image_sizes` (enlace sin firma → tamaños livianos), solo si quien llama lo
 * pide. La app móvil, las integraciones y las pestañas viejas no lo piden y
 * reciben exactamente lo mismo de siempre.
 */
@Injectable()
export class ImageSizesIndexInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ImageSizesIndexInterceptor.name);

  constructor(private readonly images: PublicImagesService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.images.config.base_url || context.getType() !== 'http') return next.handle();
    const accept: unknown = context.switchToHttp().getRequest()?.headers?.accept;
    if (typeof accept !== 'string' || !ASKS_FOR_SIZES.test(accept)) return next.handle();
    if (Reflect.getMetadata('__sse__', context.getHandler()) === true) return next.handle();
    return next.handle().pipe(mergeMap((body) => from(this.withIndex(body))));
  }

  private async withIndex(body: unknown): Promise<unknown> {
    if (!isPlainObject(body)) return body;
    try {
      const keys = new Map<string, string>();
      const tokens = new Map<string, string>();
      forEachText(body, (value) => {
        if (isStorageUrl(value)) {
          const key = this.images.keyOf(value);
          if (key) keys.set(value.split('?')[0], key);
          return;
        }
        const token = APP_MEDIA_URL.exec(value)?.[1];
        if (token) tokens.set(value, token.toLowerCase());
      });
      if (tokens.size > 0) {
        const found = await this.images.appMediaKeys([...new Set(tokens.values())]);
        tokens.forEach((token, url) => {
          const key = found.get(token);
          if (key) keys.set(url, key);
        });
      }
      if (keys.size === 0) return body;
      const sizes = await this.images.describe(keys.values());
      const image_sizes: Record<string, PublicImageSizes> = {};
      keys.forEach((key, url) => {
        const found = sizes.get(key);
        if (found) image_sizes[url] = found;
      });
      return Object.keys(image_sizes).length > 0 ? { ...body, image_sizes } : body;
    } catch (error) {
      this.logger.warn(`Respuesta sin índice de tamaños: ${(error as Error)?.message}`);
      return body;
    }
  }
}

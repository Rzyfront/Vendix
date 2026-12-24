import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, from, mergeMap } from 'rxjs';
import { extractS3KeyFromUrl } from '../helpers/s3-url.helper';
import { S3Service } from '../services/s3.service';
import { PublicImageSizes, PublicImagesService } from './public-images.service';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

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

  constructor(
    private readonly images: PublicImagesService,
    private readonly s3: S3Service,
  ) {}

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
  private collect(node: unknown, keys: Map<string, string>): void {
    if (Array.isArray(node)) {
      node.forEach((item) => this.collect(item, keys));
    } else if (isPlainObject(node)) {
      for (const value of Object.values(node)) {
        if (typeof value === 'string') {
          if (!value.startsWith('https://') || !value.includes('.amazonaws.com/')) continue;
          const key = extractS3KeyFromUrl(value, this.s3.getBucketName());
          if (key && key !== value) keys.set(value, key);
        } else {
          this.collect(value, keys);
        }
      }
    }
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

import { HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { map, tap } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ImageSizes, rememberImageSizes, withoutSignature } from '../../shared/utils/image-sizes.util';

/** Panel, POS y páginas públicas. */
const WITH_IMAGES =
  /^\/(store|ecommerce\/(landing-page|store-home|service-page|product-page|booking-page|hospitality|crm|reservations))(\/|\?|$)/;

/** Ya traen los tamaños junto a cada foto (`image_url_sizes`), sin pedirlos. */
const WITH_INLINE_SIZES = /^\/ecommerce\/catalog(\/|\?|$)/;

/** `Accept` no obliga al navegador a pedir permiso antes de cada consulta. */
const ACCEPT = 'application/json;image-sizes=1, text/plain, */*';

/** Junta los tamaños que vienen al lado de cada foto: `x` y `x_sizes`. */
function inlineSizes(node: unknown, found: Record<string, ImageSizes>): Record<string, ImageSizes> {
  if (Array.isArray(node)) {
    node.forEach((item) => inlineSizes(item, found));
  } else if (node && typeof node === 'object') {
    const fields = node as Record<string, unknown>;
    for (const [name, value] of Object.entries(fields)) {
      const sizes = fields[`${name}_sizes`];
      if (typeof value === 'string' && sizes) found[withoutSignature(value)] = sizes as ImageSizes;
      else if (!name.endsWith('_sizes')) inlineSizes(value, found);
    }
  }
  return found;
}

/**
 * Pide a la API los tamaños livianos de las fotos de cada respuesta, los guarda
 * para `appImage` y entrega la respuesta igual que siempre.
 */
export const imageSizesInterceptor: HttpInterceptorFn = (req, next) => {
  const path = req.url.startsWith(environment.apiUrl) ? req.url.slice(environment.apiUrl.length) : '';
  if (req.method !== 'GET' || req.responseType !== 'json') return next(req);
  if (WITH_INLINE_SIZES.test(path)) {
    // Las páginas públicas muestran estos productos con sus propios componentes.
    return next(req).pipe(
      tap((event) => {
        if (event instanceof HttpResponse) rememberImageSizes(inlineSizes(event.body, {}));
      }),
    );
  }
  if (req.headers.has('Accept') || !WITH_IMAGES.test(path)) return next(req);
  return next(req.clone({ setHeaders: { Accept: ACCEPT } })).pipe(
    map((event) => {
      if (!(event instanceof HttpResponse)) return event;
      const body = event.body as { image_sizes?: Record<string, ImageSizes> } | null;
      if (!body || typeof body !== 'object' || !body.image_sizes) return event;
      const { image_sizes, ...rest } = body;
      rememberImageSizes(image_sizes);
      return event.clone({ body: rest });
    }),
  );
};

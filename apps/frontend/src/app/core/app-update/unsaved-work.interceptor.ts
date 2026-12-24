import { HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize, tap } from 'rxjs';
import { UnsavedWorkService } from './unsaved-work.service';

/** Envíos que solo consultan o validan: terminar bien no significa que algo quedó guardado. */
const READ_ONLY_POST =
  /\/(?:(?:[\w-]+-)?(?:preview|quote)|validate-(?:draft|coupon|hostname)|(?:discount-code|coupons|templates\/variables)\/validate|estimate|search|search-selections|check-duplicate|check-lines|shipping\/calculate)(?:\?|$)/;

/** QUI-1332 — cuenta lo que se está guardando: la app nunca se recarga con un cobro a medio camino. */
export const unsavedWorkInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next(req);
  const work = inject(UnsavedWorkService);
  let saved = false;
  work.mutationStarted();
  return next(req).pipe(
    tap((event) => {
      if (event instanceof HttpResponse) saved = !(req.method === 'POST' && READ_ONLY_POST.test(req.url));
    }),
    finalize(() => work.mutationFinished(saved)),
  );
};

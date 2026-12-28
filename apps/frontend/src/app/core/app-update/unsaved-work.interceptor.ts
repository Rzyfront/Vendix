import { HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize, tap } from 'rxjs';
import { UnsavedWorkService } from './unsaved-work.service';

/** Envíos que solo consultan o validan: terminar bien no significa que algo quedó guardado. */
const READ_ONLY_POST =
  /\/(?:(?:[\w-]+-)?(?:preview|quote)|validate-(?:draft|coupon|hostname)|(?:discount-code|coupons|templates\/variables)\/validate|estimate|search|search-selections|check-duplicate|check-lines|new-item-conflicts|resolve-lines|scan\/(?:match|async)|shipping\/calculate)(?:\?|$)/;

/** Envíos que la app hace sola (avisos en vivo, sesión, marcas de leído, Vexi): no guardan la pantalla. */
const BACKGROUND =
  /\/(?:auth\/(?:stream-ticket|refresh)|access-gate\/audit|panel-ui\/mark-seen|notifications\/(?:push\/(?:un)?subscribe|read-all)|\d+\/(?:read|viewed|heartbeat|turn\/seen)|ai-chat\/conversations|stream-intent|payment-voice\/claim|vexi\/(?:voice\/(?:warm|chunk)|ui-result))(?:\?|$)/;

/** QUI-1332 — cuenta lo que se está guardando: la app nunca se recarga con un cobro a medio camino. */
export const unsavedWorkInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next(req);
  const work = inject(UnsavedWorkService);
  const saves = !(BACKGROUND.test(req.url) || (req.method === 'POST' && READ_ONLY_POST.test(req.url)));
  let saved = false;
  work.mutationStarted(saves);
  return next(req).pipe(
    tap((event) => {
      if (event instanceof HttpResponse) saved = saves;
    }),
    finalize(() => work.mutationFinished(saved, saves)),
  );
};

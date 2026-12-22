import { HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize, tap } from 'rxjs';
import { UnsavedWorkService } from './unsaved-work.service';

/** QUI-1332 — cuenta lo que se está guardando: la app nunca se recarga con un cobro a medio camino. */
export const unsavedWorkInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next(req);
  const work = inject(UnsavedWorkService);
  let saved = false;
  work.mutationStarted();
  return next(req).pipe(
    tap((event) => {
      if (event instanceof HttpResponse) saved = true;
    }),
    finalize(() => work.mutationFinished(saved)),
  );
};

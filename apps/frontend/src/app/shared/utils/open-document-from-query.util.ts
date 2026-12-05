import { DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { Observable, of } from 'rxjs';
import { catchError, distinctUntilChanged, map, switchMap } from 'rxjs/operators';
import { ToastService } from '../components/toast/toast.service';
import { extractApiErrorMessage } from '../../core/utils/api-error-handler';

/**
 * FT1 (fix P2-3): opens a document's detail when the page is reached with
 * `?<param>=<id>` (e.g. the «Documento origen» link of a journal entry), the
 * same way invoicing opens `?invoiceId=`. A missing or foreign document shows
 * the API error as a toast and leaves the list as is.
 *
 * Must be called in an injection context (constructor or field initializer).
 */
export function openDocumentFromQuery<T>(
  param: string,
  load: (id: number) => Observable<{ data?: T | null } | null | undefined>,
  open: (document: T) => void,
): void {
  const route = inject(ActivatedRoute);
  const destroy_ref = inject(DestroyRef);
  const toast = inject(ToastService);
  route.queryParamMap
    .pipe(
      map((params) => Number(params.get(param))),
      distinctUntilChanged(),
      switchMap((id) =>
        Number.isSafeInteger(id) && id > 0
          ? load(id).pipe(
              catchError((error) => {
                toast.error(extractApiErrorMessage(error));
                return of(null);
              }),
            )
          : of(null),
      ),
      takeUntilDestroyed(destroy_ref),
    )
    .subscribe((response) => {
      if (response?.data) open(response.data);
    });
}

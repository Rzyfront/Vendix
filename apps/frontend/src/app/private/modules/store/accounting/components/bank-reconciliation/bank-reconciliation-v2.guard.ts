import { inject } from '@angular/core';
import { CanMatchFn, Router } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { bankReconciliationPath } from './bank-reconciliation-path.util';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';

/**
 * QUI-1330: la tienda con el interruptor encendido usa la conciliación nueva.
 * QUI-1438: si no se puede saber, avisa y vuelve a la lista.
 */
export const newBankReconciliationMatch: CanMatchFn = () => {
  const router = inject(Router);
  const toast = inject(ToastService);
  return inject(BankReconciliationService)
    .getCapabilities()
    .pipe(
      map((res) => res.data?.enabled === true),
      catchError((err) => {
        toast.error(parseApiError(err).userMessage);
        return of(
          router.createUrlTree([
            `${bankReconciliationPath(true)}/reconciliations`,
          ]),
        );
      }),
    );
};

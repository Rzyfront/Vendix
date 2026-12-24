import { inject } from '@angular/core';
import { CanMatchFn } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';

/**
 * QUI-1330: la tienda con el interruptor encendido usa la conciliación nueva.
 * Ante cualquier duda, la pantalla de siempre.
 */
export const newBankReconciliationMatch: CanMatchFn = () =>
  inject(BankReconciliationService)
    .getCapabilities()
    .pipe(
      map((res) => res.data?.enabled === true),
      catchError(() => of(false)),
    );

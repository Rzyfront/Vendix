import type { ToastService } from '../../../../../shared/components/toast/toast.service';
import type { PayrollSettlement } from '../interfaces/payroll.interface';

/** QUI-1419: el asiento de la liquidación quedó pendiente (mes cerrado). */
export function warnPendingSettlementEntry(
  toast: Pick<ToastService, 'warning'>,
  settlement: Pick<PayrollSettlement, 'accounting_warnings'> | undefined,
): void {
  for (const warning of settlement?.accounting_warnings ?? []) {
    toast.warning(warning, 'Revisa la contabilidad', 12000);
  }
}

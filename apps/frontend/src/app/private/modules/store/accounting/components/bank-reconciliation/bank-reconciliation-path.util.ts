/**
 * QUI-1330: la ruta real del módulo es `/admin/...`; los botones de la pantalla
 * de siempre apuntan a `/store/...`, que no existe. Se corrige junto con el
 * resto de los arreglos, detrás del interruptor por tienda.
 */
export function bankReconciliationPath(new_flow: boolean): string {
  return `/${new_flow ? 'admin' : 'store'}/accounting/bank-reconciliation`;
}

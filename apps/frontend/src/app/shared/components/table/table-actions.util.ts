import type { TableAction } from './table.component';

/**
 * Acción que abre el detalle de ESTA fila: la primera marcada `opensDetail` que
 * el menú mostraría y dejaría usar. Así la fila nunca abre más que el menú «⋯».
 */
export function findDetailAction(
  actions: TableAction[] | undefined,
  item: any,
): TableAction | undefined {
  return actions?.find(
    (action) =>
      action.opensDetail &&
      (action.show?.(item) ?? true) &&
      !(action.disabled?.(item) ?? false),
  );
}

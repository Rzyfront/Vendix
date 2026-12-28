/**
 * ¿Queda una venta para este aviso cuando los que la tienda ya tiene toman cada
 * uno la suya? Cada lista trae las ventas que le sirven a un aviso. Si uno puede
 * servir a dos ventas, se acomoda para dejar libre la que otro necesita.
 */
export function leavesSaleFree(others: string[][], mine: string[]): boolean {
  const takenBy = new Map<string, string[]>();
  const take = (sales: string[], tried: Set<string>): boolean =>
    sales.some((sale) => {
      if (tried.has(sale)) return false;
      tried.add(sale);
      const holder = takenBy.get(sale);
      if (holder && !take(holder, tried)) return false;
      takenBy.set(sale, sales);
      return true;
    });
  for (const sales of others) take(sales, new Set());
  return take(mine, new Set());
}

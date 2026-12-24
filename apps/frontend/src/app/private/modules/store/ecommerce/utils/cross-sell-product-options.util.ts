import { type Observable, catchError, concat, forkJoin, map, of, switchMap } from 'rxjs';

import type { SelectorOption } from '../../../../../shared/components/selector/selector.component';
import { type Product, ProductState } from '../../products/interfaces';
import type { ProductService } from '../../products/services/product.service';

const toOption = (product: Product): SelectorOption => ({
  value: product.id,
  label: product.name,
  description: product.sku || undefined,
});

/**
 * QUI-1138: hasta 500 productos activos y, enseguida, los guardados que quedan
 * fuera de ese corte, para que el comercio vea y conserve lo que eligió.
 */
export function crossSellProductOptions$(
  products: ProductService,
  savedIds: readonly number[],
): Observable<SelectorOption[]> {
  const ids = Array.from(new Set(savedIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  return products.getProducts({ page: 1, limit: 500, state: ProductState.ACTIVE }).pipe(
    map((response) => response.data ?? []),
    catchError(() => of([] as Product[])),
    switchMap((listed) => {
      const options = listed.map(toOption);
      const known = new Set(listed.map((product) => Number(product.id)));
      const missing = ids.filter((id) => !known.has(id));
      if (!missing.length) return of(options);
      const extra$ = forkJoin(
        missing.map((id) => products.getProductById(id).pipe(catchError(() => of(null)))),
      ).pipe(
        map((extra) => [
          ...options,
          ...extra.filter((product): product is Product => product !== null).map(toOption),
        ]),
      );
      return concat(of(options), extra$);
    }),
  );
}

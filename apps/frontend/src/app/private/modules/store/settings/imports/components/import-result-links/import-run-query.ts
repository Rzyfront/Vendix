import type { Params } from '@angular/router';

/** Query param of «Ver lo importado» in Productos and Clientes: the public id of an import. */
export const IMPORT_RUN_PARAM = 'import_run';

/** The same ids the server takes (`@IsUUID()`): version 1 to 8 and its variant. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Anything else (a URL edited by hand) is ignored: the products list would answer 400. */
export const isImportRunId = (value: string): boolean => UUID.test(value);

/** Lists that can show only what an import loaded. */
export type ImportedList = 'products' | 'customers';

export const IMPORTED_LISTS: Readonly<Record<ImportedList, { route: string; permission: string; params: Params }>> = {
  // «Todos»: by default Productos only shows what is for sale, and an import may bring supplies.
  products: { route: '/admin/products', permission: 'store:products:read', params: { usage_nature: 'all' } },
  customers: { route: '/admin/customers/all', permission: 'store:customers:read', params: {} },
};

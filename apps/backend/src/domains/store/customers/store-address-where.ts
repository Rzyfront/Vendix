/** Direcciones de un cliente que usa una tienda: las suyas o sin tienda. */
export const storeAddressWhere = (storeId: number | null | undefined) => ({
  OR: [...(storeId ? [{ store_id: storeId }] : []), { store_id: null }],
});

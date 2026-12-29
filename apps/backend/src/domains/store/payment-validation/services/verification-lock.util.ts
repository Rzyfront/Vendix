/**
 * Candado de la verificación de UN pago, hasta el fin de la transacción. Lo toman
 * verificar, «No llegó», revertir y la alerta: una transferencia ya cobrada no tiene
 * una fila común que bloquear (cada origen vive en su tabla).
 */
export async function lockVerification(tx: any, storeId: number, ref: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`payval:${storeId}:${ref}`}, 0))::text`;
}

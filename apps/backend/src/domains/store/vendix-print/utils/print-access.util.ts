import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { KITCHEN_FORMAT, POS_DOCUMENT_PERMISSIONS } from '../vendix-print.constants';

/**
 * Todo lo que no es comanda (tickets, facturas, despacho, caja) pide, además de
 * `print`, lo mismo que abrirlo hoy (`POST print-formats/render`). Cocina, que no
 * ve montos, solo maneja comandas. Lee el contexto de la petición.
 */
export function canPrintPosDocuments(): boolean {
  const context = RequestContextService.getContext();
  return (
    !!context &&
    (context.is_super_admin ||
      POS_DOCUMENT_PERMISSIONS.some((name) => context.permissions?.includes(name)))
  );
}

export const needsPosAccess = (format: string | null): boolean =>
  format !== null && format !== KITCHEN_FORMAT;

export function assertCanPrint(format: string | null): void {
  if (needsPosAccess(format) && !canPrintPosDocuments()) {
    throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }
}

/** Trabajos que esta persona puede ver y resolver (`null` = hoja de prueba). */
export const visibleJobs = (): Prisma.print_jobsWhereInput =>
  canPrintPosDocuments()
    ? {}
    : { OR: [{ format_type: null }, { format_type: KITCHEN_FORMAT }] };

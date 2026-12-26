import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { POS_DOCUMENT_PERMISSIONS, POS_FORMATS } from '../vendix-print.constants';

/**
 * El ticket y la factura llevan dinero: además de `print` piden lo mismo que
 * abrirlos hoy (`POST print-formats/render`). Cocina, que no ve montos, solo
 * maneja comandas. Lee el contexto de la petición.
 */
export function canPrintPosDocuments(): boolean {
  const context = RequestContextService.getContext();
  return (
    !!context &&
    (context.is_super_admin ||
      POS_DOCUMENT_PERMISSIONS.some((name) => context.permissions?.includes(name)))
  );
}

export const isPosFormat = (format: string | null): boolean =>
  (POS_FORMATS as readonly (string | null)[]).includes(format);

export function assertCanPrint(format: string | null): void {
  if (isPosFormat(format) && !canPrintPosDocuments()) {
    throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }
}

/** Trabajos que esta persona puede ver y resolver (`null` = hoja de prueba). */
export const visibleJobs = (): Prisma.print_jobsWhereInput =>
  canPrintPosDocuments()
    ? {}
    : { OR: [{ format_type: null }, { format_type: { notIn: [...POS_FORMATS] } }] };

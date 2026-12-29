import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import {
  CERTIFICATE_FORMATS,
  CERTIFICATE_PERMISSION,
  KITCHEN_FORMAT,
  POS_DOCUMENT_PERMISSIONS,
  isCertificate,
} from '../vendix-print.constants';

/**
 * Qué puede imprimir y ver esta persona: lo mismo que hoy puede abrir. Cocina, que
 * no ve montos, solo maneja comandas (y hojas de prueba, `null`). Los certificados
 * dicen cuánto ganó un empleado: piden el permiso de retenciones, no el de caja.
 *
 * Lee el contexto de la petición al llamarla; lo que devuelve ya no depende de él.
 */
export function printAccess() {
  const context = RequestContextService.getContext();
  const has = (names: readonly string[]) =>
    !!context &&
    (context.is_super_admin || names.some((name) => context.permissions?.includes(name)));
  const pos = has(POS_DOCUMENT_PERMISSIONS);
  const certificates = has([CERTIFICATE_PERMISSION]);
  return {
    pos,
    certificates,
    allows: (format: string | null): boolean =>
      format === null ||
      format === KITCHEN_FORMAT ||
      (isCertificate(format) ? certificates : pos),
  };
}

export function assertCanPrint(format: string | null): void {
  if (!printAccess().allows(format)) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
}

/** Trabajos que esta persona puede ver y resolver (`null` = hoja de prueba). */
export function visibleJobs(): Prisma.print_jobsWhereInput {
  const { pos, certificates } = printAccess();
  if (pos && certificates) return {};
  const theirs: Prisma.print_jobsWhereInput[] = [{ format_type: null }];
  if (pos) theirs.push({ format_type: { notIn: [...CERTIFICATE_FORMATS] } });
  else theirs.push({ format_type: KITCHEN_FORMAT });
  if (certificates) theirs.push({ format_type: { in: [...CERTIFICATE_FORMATS] } });
  return { OR: theirs };
}

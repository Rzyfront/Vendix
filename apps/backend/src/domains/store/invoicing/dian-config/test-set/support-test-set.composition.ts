import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * Cuántos documentos lleva el set de documento soporte y cuántos tiene que
 * aceptar la DIAN. Los muestra el portal a cada empresa («Detalles del set de
 * pruebas»), así que se escriben en pantalla y viajan con cada envío.
 */
export interface SupportTestSetComposition {
  support_documents: number;
  adjustment_notes: number;
  min_support_documents: number;
  min_adjustment_notes: number;
}

/**
 * Valor INICIAL, no una regla: «dos (2) Documentos Soporte y una (1) Nota de
 * Ajuste como documentos mínimos requeridos aceptados».
 *
 * Fuente: DIAN, «Registro y selección del modo de operación. Documento soporte
 * en adquisiciones efectuadas a no obligados», v1 (09/2022), pág. 2. El anexo
 * técnico del documento soporte v1.1 (Res. 000167/2021) no publica cantidad.
 */
export const DEFAULT_SUPPORT_TEST_SET: Readonly<SupportTestSetComposition> = {
  support_documents: 2,
  adjustment_notes: 1,
  min_support_documents: 2,
  min_adjustment_notes: 1,
};

/** Tope por tipo: cada documento gasta un número y viaja en su propio envío. */
export const SUPPORT_TEST_SET_MAX_PER_KIND = 50;

/** Completa y valida lo escrito en pantalla. Lanza antes de gastar numeración. */
export function resolveSupportTestSetComposition(
  input?: Partial<SupportTestSetComposition> | null,
): SupportTestSetComposition {
  const composition: SupportTestSetComposition = {
    ...DEFAULT_SUPPORT_TEST_SET,
    ...(input ?? {}),
  };
  const problem = compositionProblem(composition);
  if (problem) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_SUPPORT_SET_001,
      `${problem} Escribe las cantidades que muestra el portal de la DIAN. No se envió nada ni se gastó numeración.`,
      { composition },
    );
  }
  return composition;
}

/** Lectura tolerante de lo guardado: un registro ajeno devuelve `null`. */
export function readSupportTestSetComposition(
  stored: unknown,
): SupportTestSetComposition | null {
  const value = (stored ?? {}) as Partial<SupportTestSetComposition>;
  const candidate = {
    support_documents: Number(value.support_documents),
    adjustment_notes: Number(value.adjustment_notes),
    min_support_documents: Number(value.min_support_documents),
    min_adjustment_notes: Number(value.min_adjustment_notes),
  };
  return compositionProblem(candidate) ? null : candidate;
}

export function supportTestSetSize(
  composition: Pick<
    SupportTestSetComposition,
    'support_documents' | 'adjustment_notes'
  >,
): number {
  return composition.support_documents + composition.adjustment_notes;
}

function compositionProblem(c: SupportTestSetComposition): string | null {
  if (!Object.values(c).every((n) => Number.isInteger(n) && n >= 0)) {
    return 'Las cantidades del set tienen que ser números enteros.';
  }
  if (c.support_documents < 1 || c.min_support_documents < 1) {
    return 'El set necesita al menos un documento soporte.';
  }
  if (
    c.support_documents > SUPPORT_TEST_SET_MAX_PER_KIND ||
    c.adjustment_notes > SUPPORT_TEST_SET_MAX_PER_KIND
  ) {
    return `El set admite hasta ${SUPPORT_TEST_SET_MAX_PER_KIND} documentos de cada tipo.`;
  }
  if (
    c.min_support_documents > c.support_documents ||
    c.min_adjustment_notes > c.adjustment_notes
  ) {
    return 'No se pueden exigir más documentos aceptados que los que se envían.';
  }
  return null;
}

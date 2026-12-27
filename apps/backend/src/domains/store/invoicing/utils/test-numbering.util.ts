import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/** Una numeración de pruebas nunca pasa a ser real, por ninguna pantalla. */
export function assertTestNumberingStaysTest(
  current: {
    id: number;
    is_test_numbering?: boolean | null;
    document_type: string;
  },
  dto: { is_active?: boolean; document_type?: string },
): void {
  if (!current.is_test_numbering) return;
  const changes_type =
    dto.document_type !== undefined &&
    dto.document_type !== current.document_type;
  if (dto.is_active !== true && !changes_type) return;
  throw new VendixHttpException(
    ErrorCodes.DIAN_SUPPORT_SET_006,
    'Esta numeración es solo de pruebas y no sirve para documentos reales. Registra la numeración real que autorizó la DIAN.',
    { resolution_id: current.id },
  );
}

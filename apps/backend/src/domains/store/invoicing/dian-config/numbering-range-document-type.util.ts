import {
  acceptsTechnicalKey,
  defaultDocumentTypeFor,
  isFiscalDocumentType,
  requiresAuthorizedRange,
  type DianConfigurationType,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';

/**
 * QUÉ TIPO DE DOCUMENTO tiene un rango de `GetNumberingRange` (QUI-1429).
 *
 * La DIAN no reporta el tipo, y devuelve todas las numeraciones del NIT desde
 * cualquier configuración. Hay dos datos para deducirlo:
 *
 *  - el eje desde el que se sincroniza (`configuration_type`), y
 *  - la clave técnica: solo la trae la numeración de factura de venta. En la
 *    misma resolución 18764113258848, `FVJL` llegó con clave y `DSJL` sin ella.
 *
 * Si los dos se contradicen NO se adivina: se bloquea y se dice desde dónde
 * sincronizar. Guardar un documento soporte como factura lo ofrece para vender.
 */
export interface NumberingRangeDocumentType {
  /** Tipo con el que queda guardado; `null` si no se puede sincronizar aquí. */
  document_type: FiscalDocumentType | null;
  /** Por qué no se puede, redactado para quien configura. */
  blocked_reason: string | null;
}

/** Tipo de un rango que todavía no está registrado. */
export function documentTypeForNewRange(
  configuration_type: DianConfigurationType,
  range_has_key: boolean,
): NumberingRangeDocumentType {
  const axis_type = defaultDocumentTypeFor(configuration_type);

  if (!requiresAuthorizedRange(axis_type)) {
    return blocked(
      'La nómina electrónica no usa numeración autorizada por la DIAN. Sincroniza esta numeración desde la configuración del documento al que pertenece.',
    );
  }
  if (acceptsTechnicalKey(axis_type) === range_has_key) {
    return { document_type: axis_type, blocked_reason: null };
  }
  return blocked(
    range_has_key
      ? 'Es numeración de factura de venta: la DIAN la reporta con clave técnica. Sincronízala desde la configuración de facturación electrónica.'
      : 'No sirve para facturas de venta: la DIAN la reporta sin clave técnica, como la de documento soporte. Sincronízala desde Configuración DIAN › Documento soporte.',
  );
}

/**
 * Tipo de un rango que ya tiene fila guardada. La fila manda, con UNA excepción:
 * una «factura de venta» sin clave técnica ni aquí ni en la DIAN es una
 * numeración mal guardada, y toma el tipo del eje desde el que se sincroniza.
 * Nunca se convierte otro tipo en factura de venta.
 */
export function documentTypeForStoredRange(
  configuration_type: DianConfigurationType,
  range_has_key: boolean,
  stored: { document_type: string; has_key: boolean },
): NumberingRangeDocumentType {
  const misfiled =
    stored.document_type === 'sales_invoice' && !range_has_key && !stored.has_key;
  if (misfiled) return documentTypeForNewRange(configuration_type, range_has_key);
  return {
    document_type: stored.document_type as FiscalDocumentType,
    blocked_reason: null,
  };
}

/**
 * ¿La fila puede emparejarse con el rango cuando solo coincide el número o solo
 * el prefijo? Una resolución ampara varios prefijos de tipos distintos: sin esto
 * traer `DSJL` reescribía la fila de `FVJL`.
 */
export function isSameKindOfNumbering(
  configuration_type: DianConfigurationType,
  range_has_key: boolean,
  stored_type: string,
): boolean {
  const { document_type } = documentTypeForNewRange(
    configuration_type,
    range_has_key,
  );
  if (document_type) return stored_type === document_type;
  return (
    isFiscalDocumentType(stored_type) &&
    requiresAuthorizedRange(stored_type) &&
    acceptsTechnicalKey(stored_type) === range_has_key
  );
}

function blocked(blocked_reason: string): NumberingRangeDocumentType {
  return { document_type: null, blocked_reason };
}

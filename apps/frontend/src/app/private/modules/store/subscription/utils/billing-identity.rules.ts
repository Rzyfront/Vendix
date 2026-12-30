import { computeNitDv } from '../../../../../shared/utils/nit.util';

/**
 * Qué se le exige a la identidad de facturación de quien le compra a Vendix.
 * Una sola regla para el checkout del plan y para las recargas de IA.
 */

/** Código DIAN del NIT. Es el único documento que lleva dígito de verificación. */
export const BILLING_DOCUMENT_TYPE_NIT = '31';
export const BILLING_DOCUMENT_TYPE_CC = '13';
export const BILLING_DOCUMENT_TYPE_PASSPORT = '41';

/** Códigos DIAN del tipo de persona. */
export const BILLING_PERSON_COMPANY = '1';
export const BILLING_PERSON_NATURAL = '2';

/**
 * Cantidad de dígitos por documento, sin DV: la misma que exige el servidor
 * antes de cobrar (`DIAN_IDENTIFICATION_TYPES`). Pedirla aquí evita que el
 * cliente se entere del dato malo después de pulsar pagar.
 */
const BILLING_DOCUMENT_DIGITS: Record<string, readonly [number, number]> = {
  [BILLING_DOCUMENT_TYPE_NIT]: [8, 10],
  [BILLING_DOCUMENT_TYPE_CC]: [6, 10],
  '22': [6, 10],
};
const BILLING_DOCUMENT_DIGITS_DEFAULT: readonly [number, number] = [5, 15];
/** El NIT de una empresa tiene 9 dígitos: con 10 trae el DV pegado. */
const BILLING_COMPANY_NIT_DIGITS: readonly [number, number] = [8, 9];

/** El mismo criterio con el que el servidor frena el pago. */
const BILLING_EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

/** Números de relleno que el servidor rechaza antes de cobrar. */
const isPlaceholderDocument = (digits: string): boolean =>
  /^(\d)\1+$/.test(digits) ||
  '1234567890'.startsWith(digits) ||
  digits === '987654321';

/**
 * Número de documento sin el DV. Muchas organizaciones tienen el NIT guardado
 * con el DV pegado (`800987654-3`); quitar todo lo no-numérico daría
 * `8009876543`, un NIT de diez dígitos que no es de nadie. El DV es checksum:
 * el backend lo deriva, aquí solo se descarta. Los demás documentos no llevan
 * DV, así que en ellos no se corta nada.
 */
export function billingDocumentNumber(documentType: string, value: string): string {
  const raw = value.trim();
  const head = documentType === BILLING_DOCUMENT_TYPE_NIT ? raw.split('-')[0] : raw;
  return head.replace(/\D/g, '');
}

/** Qué le falta al nombre según el tipo de persona; `null` si está bien. */
export function billingLegalNameProblem(isCompany: boolean, value: string): string | null {
  const name = value.trim();
  if (!name) {
    return isCompany
      ? 'La razón social es obligatoria para emitir tu factura'
      : 'El nombre completo es obligatorio para emitir tu factura';
  }
  if (name.length < 3) {
    return isCompany
      ? 'La razón social debe tener al menos 3 caracteres'
      : 'El nombre debe tener al menos 3 caracteres';
  }
  return isCompany || /\s/.test(name) ? null : 'Escribe el nombre y el apellido';
}

/** Qué le falta al documento según persona y tipo; `null` si está bien. */
export function billingTaxIdProblem(
  documentType: string,
  isCompany: boolean,
  value: string,
): string | null {
  const isNit = documentType === BILLING_DOCUMENT_TYPE_NIT;
  const subject = isNit ? 'El NIT' : 'El número de documento';
  const raw = value.trim();
  if (!raw) return `${subject} es obligatorio para emitir tu factura`;
  if (/[^\d.\s-]/.test(raw)) {
    // El servidor solo guarda dígitos: sin sus letras, la factura saldría con
    // un pasaporte que no es el del cliente.
    return documentType === BILLING_DOCUMENT_TYPE_PASSPORT
      ? 'Por ahora no podemos facturar con un pasaporte que lleva letras. Elige otro documento'
      : `${subject} solo lleva números`;
  }
  if (!isNit && raw.includes('-')) {
    return `${subject} no lleva guion. Escribe solo los números`;
  }
  const number = billingDocumentNumber(documentType, value);
  const [min, max] = isCompany
    ? BILLING_COMPANY_NIT_DIGITS
    : (BILLING_DOCUMENT_DIGITS[documentType] ?? BILLING_DOCUMENT_DIGITS_DEFAULT);
  if (number.length < min || number.length > max) {
    const suffix = isNit ? ', sin el dígito de verificación' : '';
    // Un NIT de 10 dígitos puede ser la cédula de un independiente: sin esta
    // salida, el mensaje lo invitaría a borrarle un dígito.
    const personHint =
      isCompany && number.length === 10
        ? '. Si eres persona natural, cámbialo en «Tipo de persona»'
        : '';
    return `${subject} debe tener entre ${min} y ${max} dígitos${suffix}${personHint}`;
  }
  if (isPlaceholderDocument(number)) {
    return `${subject} no parece real. Escribe el que aparece en tu documento`;
  }
  // Un DV escrito tras el guion que no cuadra delata un número mal tecleado.
  const typedDv = isNit ? raw.split('-').slice(1).join('').trim() : '';
  return typedDv && typedDv !== computeNitDv(number)
    ? 'El dígito de verificación no corresponde a este NIT. Revisa el número'
    : null;
}

/** El correo es opcional en el checkout, pero mal escrito el servidor frena el pago. */
export function billingEmailProblem(value: string): string | null {
  const email = value.trim();
  return !email || BILLING_EMAIL_PATTERN.test(email)
    ? null
    : 'Revisa el correo: debe verse como nombre@empresa.com';
}

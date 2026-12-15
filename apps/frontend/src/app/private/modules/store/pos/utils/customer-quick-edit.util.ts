import type { AddressPayload } from '../../../../../shared/components';
import type { DocumentIdentityValue } from '../../../../../shared/components';
import { findDocumentType } from '../../../../../shared/constants/document-types';
import { computeNitDv } from '../../../../../shared/utils/nit.util';
import type { CustomerAddressPayload } from '../../customers/services/customers.service';
import { translateCustomerError } from '../../customers/utils/customer-error.translator';
import { FINAL_CONSUMER_DOCUMENT } from '../../invoicing/utils/invoice-draft-mapping';
import type {
  CreatePosCustomerRequest,
  PersonType,
  PosCustomer,
  PosCustomerAddress,
  TaxRegime,
} from '../models/customer.model';
import { customerDocumentRequirement } from './customer-document-requirement.util';

/**
 * QUI-1255 — «Editar» del cliente desde el checkout del POS.
 *
 * Reglas puras del formulario compacto: quién se puede editar, qué viaja al
 * servidor (solo lo cambiado) y con qué validaciones (las del módulo de
 * Clientes: catálogo `DOCUMENT_TYPES`, par tipo↔número, persona jurídica con
 * NIT, DV calculado con módulo 11).
 */

/** Mismo patrón que `CreateCustomerDto.phone` en el backend. */
export const QUICK_EDIT_PHONE_PATTERN = /^[\d+#*\s()-]*$/;
/** Mismos mínimos que el formulario de Clientes (`customer-modal`). */
const NAME_MIN_LENGTH = 2;
const PHONE_MIN_LENGTH = 7;

/** ¿Es el registro compartido de «Consumidor final»? (no se edita desde la venta). */
export function isSharedFinalConsumerCustomer(
  customer: Pick<PosCustomer, 'document_number'> | null | undefined,
): boolean {
  const digits = (customer?.document_number ?? '').replace(/\D/g, '');
  // Documento DIAN del adquiriente no identificado: espejo del backend
  // `DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER`, único por organización.
  return digits === FINAL_CONSUMER_DOCUMENT;
}

/** Valor crudo del formulario de edición rápida. */
export interface CustomerQuickEditValue {
  person_type: PersonType | '';
  first_name: string;
  last_name: string;
  legal_name: string;
  identity: DocumentIdentityValue;
  email: string;
  phone: string;
  tax_regime: TaxRegime | '';
  is_withholding_agent: boolean;
}

const text = (value: string | null | undefined): string => (value ?? '').trim();

/**
 * Precarga el formulario con lo que el cliente ya tiene guardado. Una ficha
 * sin tipo de persona pero con razón social y sin nombre se presenta como
 * jurídica (es como la factura la trata), para no exigir un nombre inventado.
 */
export function quickEditValueFrom(customer: PosCustomer): CustomerQuickEditValue {
  const inferredJuridica =
    !customer.person_type && !!text(customer.legal_name) && !text(customer.first_name);
  return {
    person_type: customer.person_type ?? (inferredJuridica ? 'JURIDICA' : ''),
    first_name: text(customer.first_name),
    last_name: text(customer.last_name),
    legal_name: text(customer.legal_name),
    identity: {
      documentType: text(customer.document_type),
      documentNumber: text(customer.document_number),
    },
    email: text(customer.email),
    phone: text(customer.phone),
    tax_regime: customer.tax_regime ?? '',
    is_withholding_agent: customer.is_withholding_agent ?? false,
  };
}

/** NIT sin el DV pegado («900123456-7» → «900123456»). */
function nitBase(number: string): string {
  return number.split('-')[0].trim();
}

/** DV que viaja con un NIT: siempre recalculado (nunca tecleado). */
export function quickEditVerificationDigit(identity: DocumentIdentityValue): string | null {
  if (identity.documentType !== 'NIT') return null;
  const base = nitBase(text(identity.documentNumber));
  return base ? computeNitDv(base) : null;
}

/**
 * Payload del PATCH. Nombre y apellido viajan SIEMPRE: `update()` del backend
 * escribe `first_name: dto.first_name ?? ''` (igual el apellido), así que
 * omitirlos borraría el nombre del cliente (mismo contrato que documenta
 * `customers-bulk-edit.service.ts`). El resto viaja solo si cambió: un PATCH
 * con datos sin tocar re-dispara validaciones sobre fichas antiguas que nadie
 * está corrigiendo ahora (coherencia persona/documento, unicidad).
 *
 * - Persona jurídica: nombre y apellido vacíos; razón social acompaña a todo
 *   cambio de tipo de persona (`JuridicaNameRule`).
 * - Documento: tipo y número viajan juntos; un NIT viaja sin DV pegado y con
 *   su DV recalculado.
 * - Correo: vacío no viaja (el backend lo trata como «sin cambio»).
 * - Teléfono: viaja si cambió; `quickEditErrors` no deja vaciar uno guardado.
 */
export function buildQuickEditPayload(
  original: PosCustomer,
  value: CustomerQuickEditValue,
): Partial<CreatePosCustomerRequest> {
  const before = quickEditValueFrom(original);
  const isJuridica = value.person_type === 'JURIDICA';
  const payload: Partial<CreatePosCustomerRequest> = {
    first_name: isJuridica ? '' : text(value.first_name),
    last_name: isJuridica ? '' : text(value.last_name),
  };

  if (value.person_type !== before.person_type) {
    payload.person_type = value.person_type || null;
  }
  if (isJuridica && (payload.person_type || text(value.legal_name) !== before.legal_name)) {
    payload.legal_name = text(value.legal_name);
  }

  const type = text(value.identity.documentType);
  const rawNumber = text(value.identity.documentNumber);
  const number = type === 'NIT' ? nitBase(rawNumber) : rawNumber;
  if (type !== before.identity.documentType || number !== before.identity.documentNumber) {
    payload.document_type = type || undefined;
    payload.document_number = number || undefined;
    payload.verification_digit = quickEditVerificationDigit(value.identity);
  }

  const email = text(value.email);
  if (email && email.toLowerCase() !== before.email.toLowerCase()) payload.email = email;

  const phone = text(value.phone);
  if (phone !== before.phone) payload.phone = phone;

  if (value.tax_regime !== before.tax_regime) payload.tax_regime = value.tax_regime || null;
  if (value.is_withholding_agent !== before.is_withholding_agent) {
    payload.is_withholding_agent = value.is_withholding_agent;
  }
  return payload;
}

/** Errores por campo del formulario (solo las claves con error). */
export type CustomerQuickEditErrors = Partial<
  Record<'first_name' | 'last_name' | 'legal_name' | 'document' | 'email' | 'phone', string>
>;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validación del formulario con las reglas del módulo de Clientes: par
 * tipo↔número obligatorio, formato del catálogo `DOCUMENT_TYPES`, persona
 * jurídica solo con NIT, nombre y apellido de al menos 2 letras, teléfono de al
 * menos 7 y correo bien escrito.
 *
 * Apellido, documento, correo y teléfono se validan solo si cambiaron: una ficha
 * antigua con un dato vacío o fuera de formato no debe impedir corregir otro.
 * Vaciar uno ya guardado se avisa: el servidor toma correo y documento vacíos
 * como «sin cambio», y sin teléfono o apellido la ficha queda inválida para el
 * módulo de Clientes.
 */
export function quickEditErrors(
  original: PosCustomer,
  value: CustomerQuickEditValue,
): CustomerQuickEditErrors {
  const before = quickEditValueFrom(original);
  const errors: CustomerQuickEditErrors = {};
  const isJuridica = value.person_type === 'JURIDICA';

  if (isJuridica) {
    if (!text(value.legal_name)) errors.legal_name = 'Escribe la razón social.';
  } else {
    const personChanged = value.person_type !== before.person_type;
    const firstName = text(value.first_name);
    const lastName = text(value.last_name);
    if (!firstName) {
      errors.first_name = 'Escribe el nombre.';
    } else if (
      (personChanged || firstName !== before.first_name) &&
      firstName.length < NAME_MIN_LENGTH
    ) {
      errors.first_name = `El nombre debe tener al menos ${NAME_MIN_LENGTH} letras.`;
    }
    if (personChanged || lastName !== before.last_name) {
      if (!lastName) errors.last_name = 'Escribe el apellido.';
      else if (lastName.length < NAME_MIN_LENGTH) {
        errors.last_name = `El apellido debe tener al menos ${NAME_MIN_LENGTH} letras.`;
      }
    }
  }

  const type = text(value.identity.documentType);
  const number = text(value.identity.documentNumber);
  const documentChanged =
    type !== before.identity.documentType || number !== before.identity.documentNumber;
  if (documentChanged || value.person_type !== before.person_type) {
    const message = documentError(type, number, !!before.identity.documentNumber, isJuridica);
    if (message) errors.document = message;
  }

  const email = text(value.email);
  if (email !== before.email) {
    if (!email) errors.email = 'El correo no se puede dejar vacío; escribe el nuevo.';
    else if (!EMAIL_PATTERN.test(email)) errors.email = 'Escribe un correo válido.';
  }

  const phone = text(value.phone);
  if (phone !== before.phone) {
    if (!phone) errors.phone = 'El teléfono no se puede dejar vacío; escribe el nuevo.';
    else if (!QUICK_EDIT_PHONE_PATTERN.test(phone)) {
      errors.phone = 'El teléfono solo admite números, espacios y los signos + # * - ( ).';
    } else if (phone.length < PHONE_MIN_LENGTH) {
      errors.phone = `El teléfono debe tener al menos ${PHONE_MIN_LENGTH} caracteres.`;
    }
  }
  return errors;
}

function documentError(
  type: string,
  number: string,
  hadDocument: boolean,
  isJuridica: boolean,
): string {
  if (!type && !number) {
    return hadDocument ? 'El documento no se puede dejar vacío; escribe el nuevo.' : '';
  }
  const { typeRequired } = customerDocumentRequirement(type, number);
  if (typeRequired) return 'Elige el tipo de documento.';
  if (!number) return 'Escribe el número de documento.';
  if (isJuridica && type !== 'NIT') return 'Una persona jurídica se identifica con NIT.';
  if (isSharedFinalConsumerCustomer({ document_number: number })) {
    return 'Ese número es el del «Consumidor final» compartido; usa el documento del cliente.';
  }
  const option = findDocumentType(type);
  if (option && (number.length > option.maxLength || !option.regex.test(number))) {
    return `Número inválido para ${option.label}.`;
  }
  return '';
}

/**
 * Mensaje del error de guardado. Un 409 de conflicto trae del servidor el
 * campo exacto («…con este correo…» / «…con este documento…»): se muestra tal
 * cual en vez del genérico de documento del traductor de Clientes.
 */
export function quickEditErrorMessage(error: unknown): string {
  const body = (error as { error?: { error_code?: unknown; message?: unknown } } | null)?.error;
  if (body?.error_code === 'SYS_CONFLICT_001' && typeof body.message === 'string' && body.message.trim()) {
    return body.message.trim();
  }
  return translateCustomerError(
    error,
    'No se pudo actualizar el cliente. Revisa los datos e intenta de nuevo.',
  );
}

/**
 * Mensaje del fallo parcial: los datos principales quedaron guardados y la
 * dirección de facturación no. Dice la causa real (p. ej. un 403 por falta de
 * permiso) en vez de mandar a revisar una dirección que puede estar bien.
 */
export function quickEditAddressErrorMessage(error: unknown): string {
  const reason = translateCustomerError(
    error,
    'Revisa la dirección e intenta de nuevo.',
  ).trim();
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  return `Se guardaron los datos del cliente, pero no la dirección de facturación. ${sentence}`;
}

/** Dirección guardada → valor inicial de `app-address-form-fields`. */
export function addressPayloadFrom(address: PosCustomerAddress | null | undefined): AddressPayload | null {
  if (!address) return null;
  const coordinate = (v: number | string | null | undefined): number | null =>
    v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
  return {
    address_line1: address.address_line1 ?? null,
    address_line2: address.address_line2 ?? null,
    city: address.city ?? null,
    state_province: address.state_province ?? null,
    country_code: address.country_code ?? null,
    postal_code: address.postal_code ?? null,
    phone_number: address.phone_number ?? null,
    latitude: coordinate(address.latitude),
    longitude: coordinate(address.longitude),
    municipality_code: address.municipality_code ?? null,
  };
}

/**
 * `AddressPayload` → DTO de `POST|PATCH /store/addresses` (mismo mapeo que
 * `customer-modal.mapAddressToDto`).
 *
 * La dirección de facturación es la fila `type='billing'`: es la que leen la
 * factura electrónica (`acquirer-address.resolver`, fiscal antes que envío) y
 * el perfil del cliente (`billing_address`). Una nueva NO se marca principal:
 * `POST /store/addresses` con `is_primary` desmarca todas las demás del
 * cliente, también la de envío; el backend ya elige la billing más reciente.
 */
export function quickEditBillingAddressDto(
  payload: AddressPayload,
  customerId: number,
  isNew: boolean,
): CustomerAddressPayload {
  const dto: CustomerAddressPayload = {
    address_line_1: payload.address_line1 ?? '',
    city: payload.city ?? '',
    state: payload.state_province ?? '',
    country: payload.country_code ?? '',
  };
  if (isNew) {
    dto.type = 'billing';
    dto.customer_id = customerId;
    if (payload.address_line2) dto.address_line_2 = payload.address_line2;
  } else {
    // Al editar, una segunda línea borrada viaja como '' para que
    // `AddressesService.update` la deje en NULL; omitirla conservaba la vieja.
    dto.address_line_2 = payload.address_line2 ?? '';
  }
  // `postal_code` vacío no se envía: `AddressesService.update` solo escribe un
  // valor no vacío, así que borrarlo desde aquí no tiene efecto en servidor.
  if (payload.postal_code) dto.postal_code = payload.postal_code;
  if (payload.municipality_code) dto.municipality_code = payload.municipality_code;
  return dto;
}

/**
 * Fila guardada (respuesta de `/store/addresses`) → `billing_address` del
 * cliente del carrito. Lo que el servidor no devuelva sale de lo tecleado.
 */
export function billingAddressFromSaved(
  saved: Record<string, unknown> & { id: number },
  payload: AddressPayload,
): PosCustomerAddress {
  const pick = <T>(key: string, fallback: T): T =>
    saved[key] !== undefined && saved[key] !== null ? (saved[key] as T) : fallback;
  return {
    id: saved.id,
    address_line1: pick('address_line1', payload.address_line1 ?? ''),
    address_line2: pick<string | undefined>('address_line2', payload.address_line2 ?? undefined),
    city: pick('city', payload.city ?? ''),
    state_province: pick<string | undefined>('state_province', payload.state_province ?? undefined),
    postal_code: pick<string | undefined>('postal_code', payload.postal_code ?? undefined),
    country_code: pick('country_code', payload.country_code ?? 'CO'),
    municipality_code: pick<string | null>('municipality_code', payload.municipality_code ?? null),
    type: 'billing',
    is_primary: pick('is_primary', false),
  };
}

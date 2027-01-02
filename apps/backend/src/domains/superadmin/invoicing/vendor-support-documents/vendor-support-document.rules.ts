import { Prisma } from '@prisma/client';

import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PLATFORM_TIMEZONE } from '../../../../common/constants/platform-fiscal.constants';
import { localDateString } from '../../../../common/utils/store-timezone.util';
import { computeNitDv } from '../../../../common/utils/nit.util';
import { dianCountryName } from '../../../store/invoicing/providers/dian-direct/constants/dian-country-names';
import { resolveDianMunicipality } from '../../../store/invoicing/providers/dian-direct/constants/dian-geography';
import {
  dianAmount,
  dianLineExtension,
  dianLineExtensionTotal,
} from '../../../store/invoicing/utils/dian-money.util';
import { hasColombianPostalCode } from '../../../store/invoicing/utils/support-document-precheck.util';
import { CreateVendorSupportDocumentDto } from './dto/create-vendor-support-document.dto';

const NIT = '31';
const FOREIGN_NIT = '50';
const MISSING_POSTAL_CODE =
  'Escribe el código postal del proveedor (6 dígitos): la DIAN lo exige para un residente en Colombia.';
/** Lo que cabe en las columnas `Decimal(18,4)`. */
const MAX_TOTAL = 1e14;

/**
 * Residente en Colombia ⇔ se identifica con NIT (tabla 16.2.1 del anexo). Un
 * extranjero no residente puede tener su dirección en Colombia.
 */
export const isResidentVendor = (doc: {
  vendor_document_type?: string | null;
}): boolean => doc.vendor_document_type === NIT;

export interface VendorSupportItem {
  description: string;
  quantity: number;
  unit_price: number;
}

export function invalidDocument(message: string, details?: object): never {
  throw new VendixHttpException(
    ErrorCodes.INVOICING_VALIDATE_001,
    message,
    details as Record<string, unknown> | undefined,
  );
}

/**
 * Base e IVA de cada línea con la misma aritmética que declara el XML, para
 * que lo guardado, lo contabilizado y lo enviado a la DIAN sean iguales.
 */
export function vendorSupportLines(
  items: VendorSupportItem[],
  tax_rate: Prisma.Decimal.Value,
) {
  return items.map((item) => {
    const line = {
      quantity: String(item.quantity),
      unit_price: dianAmount(item.unit_price),
      discount_amount: '0.00',
    };
    const base = new Prisma.Decimal(dianLineExtension(line));
    const tax = base.times(tax_rate).dividedBy(100).toDecimalPlaces(2);
    return { ...line, description: item.description, base, tax };
  });
}

export function vendorSupportTotals(
  items: VendorSupportItem[],
  tax_rate: Prisma.Decimal.Value,
) {
  const lines = vendorSupportLines(items, tax_rate);
  const subtotal = new Prisma.Decimal(dianLineExtensionTotal(lines));
  const tax_amount = lines.reduce(
    (sum, line) => sum.plus(line.tax),
    new Prisma.Decimal(0),
  );
  return { subtotal, tax_amount, total: subtotal.plus(tax_amount) };
}

const calendarDate = (value: string) =>
  new Date(`${value.slice(0, 10)}T00:00:00.000Z`);

const text = (value?: string | null) => value?.trim() || null;

/** Valida el documento completo y lo devuelve como columnas de la tabla. */
export function buildVendorSupportColumns(
  dto: CreateVendorSupportDocumentDto,
  now: Date = new Date(),
) {
  const is_nit = dto.vendor_document_type === NIT;
  // DSAJ21: un no residente puede tener letras en su documento.
  const number = is_nit
    ? dto.vendor_nit.replace(/[.\s]/g, '').replace(/-\d$/, '')
    : dto.vendor_nit.replace(/[.\s-]/g, '').toUpperCase();
  if (!(is_nit ? /^\d+$/ : /^[A-Z\d]+$/).test(number)) {
    invalidDocument(
      is_nit
        ? 'El NIT del proveedor solo puede tener números.'
        : 'El documento del proveedor solo puede tener letras y números.',
    );
  }
  const vendor_name = text(dto.vendor_name);
  const vendor_address = text(dto.vendor_address);
  const invoice_number = text(dto.invoice_number);
  if (!vendor_name || !vendor_address || !invoice_number) {
    invalidDocument(
      'Completa el nombre y la dirección del proveedor y la referencia de la compra.',
    );
  }

  const dv = is_nit ? computeNitDv(number) : null;
  if (is_nit && dto.vendor_nit_dv && dto.vendor_nit_dv !== dv) {
    invalidDocument(
      `El dígito de verificación del NIT ${number} debe ser ${dv}.`,
    );
  }

  if (!dianCountryName(dto.vendor_country_code)) {
    invalidDocument('Selecciona el país del proveedor.');
  }
  const in_colombia = dto.vendor_country_code === 'CO';
  if (in_colombia && dto.vendor_document_type === FOREIGN_NIT) {
    invalidDocument(
      'Con dirección en Colombia usa el NIT del RUT del proveedor o su documento de extranjero.',
    );
  }
  if (is_nit && !in_colombia) {
    invalidDocument(
      'Un proveedor del exterior no usa NIT colombiano: elige «NIT de otro país» o su documento.',
    );
  }
  const municipality = in_colombia
    ? resolveDianMunicipality({ city_code: dto.vendor_city_code })
    : null;
  if (in_colombia && !municipality) {
    invalidDocument('Selecciona la ciudad del proveedor.');
  }
  if (!in_colombia && !text(dto.vendor_city_name)) {
    invalidDocument('Escribe la ciudad del proveedor.');
  }
  // DSAJ73 (rechazo): en Colombia el código postal tiene 6 dígitos.
  const postal_code = text(dto.vendor_postal_code);
  // DSAJ08a (rechazo): a un residente se le exige.
  if (is_nit && !postal_code) invalidDocument(MISSING_POSTAL_CODE);
  if (in_colombia && postal_code && !hasColombianPostalCode(postal_code)) {
    invalidDocument('El código postal en Colombia tiene 6 dígitos.');
  }

  const issue = dto.issue_date.slice(0, 10);
  if (issue > localDateString(now, PLATFORM_TIMEZONE)) {
    invalidDocument('La fecha de la compra no puede ser futura.');
  }
  const on_credit = dto.payment_form === '2';
  const due = dto.due_date?.slice(0, 10);
  if (on_credit && !due) {
    invalidDocument('Indica la fecha de vencimiento del crédito.');
  }
  if (on_credit && due! < issue) {
    invalidDocument('El vencimiento no puede ser anterior a la compra.');
  }

  const items = dto.items.map((item) => ({
    description: item.description.trim(),
    quantity: Number(item.quantity),
    unit_price: Number(item.unit_price),
  }));
  if (items.some((item) => !item.description)) {
    invalidDocument('Escribe la descripción de cada ítem.');
  }
  const totals = vendorSupportTotals(items, dto.tax_rate);
  if (totals.subtotal.lessThanOrEqualTo(0)) {
    invalidDocument('El valor de la compra debe ser mayor que cero.');
  }
  if (totals.total.greaterThanOrEqualTo(MAX_TOTAL)) {
    invalidDocument('El valor de la compra es demasiado alto. Revísalo.');
  }

  return {
    vendor_document_type: dto.vendor_document_type,
    vendor_nit: number,
    vendor_nit_dv: dv,
    vendor_name: vendor_name!,
    vendor_person_type: dto.vendor_person_type,
    vendor_country_code: dto.vendor_country_code,
    vendor_department_code: municipality?.department_code ?? null,
    vendor_department_name:
      municipality?.department_name ?? text(dto.vendor_department_name),
    vendor_city_code: municipality?.code ?? null,
    vendor_city_name: municipality?.name ?? text(dto.vendor_city_name),
    vendor_address: vendor_address!,
    vendor_postal_code: postal_code,
    vendor_email: text(dto.vendor_email),
    invoice_number: invoice_number!,
    issue_date: calendarDate(issue),
    items: items as unknown as Prisma.InputJsonValue,
    tax_rate: new Prisma.Decimal(dto.tax_rate),
    ...totals,
    currency: 'COP',
    payment_form: dto.payment_form,
    payment_means_code: dto.payment_means_code,
    due_date: on_credit ? calendarDate(due!) : null,
    account_code: dto.account_code,
    description: text(dto.description),
  };
}

/** DSAJ08a: los guardados antes de exigirlo pueden no tenerlo. */
export function assertVendorPostalCode(doc: {
  vendor_document_type?: string | null;
  vendor_postal_code?: string | null;
}): void {
  if (
    isResidentVendor(doc) &&
    !hasColombianPostalCode(doc.vendor_postal_code)
  ) {
    invalidDocument(MISSING_POSTAL_CODE);
  }
}

/** Los documentos anteriores a QUI-1377 no tienen los datos del proveedor. */
export function hasCompleteVendorData(doc: {
  vendor_document_type?: string | null;
  vendor_person_type?: string | null;
  vendor_country_code?: string | null;
  vendor_city_name?: string | null;
  vendor_address?: string | null;
  items?: unknown;
  payment_form?: string | null;
  payment_means_code?: string | null;
}): boolean {
  return Boolean(
    doc.vendor_document_type &&
      doc.vendor_person_type &&
      doc.vendor_country_code &&
      doc.vendor_city_name &&
      doc.vendor_address &&
      doc.payment_form &&
      doc.payment_means_code &&
      Array.isArray(doc.items) &&
      doc.items.length,
  );
}

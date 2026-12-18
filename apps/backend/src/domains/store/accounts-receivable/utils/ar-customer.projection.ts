import { Prisma } from '@prisma/client';
import { customerDisplayName } from '../../../../common/helpers/customer-display-name.helper';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { storeAddressWhere } from '../../customers/store-address-where';

/**
 * QUI-1113 (FQ8) — Datos del deudor que la cartera necesita para cobrar:
 * nombre (razón social para personas jurídicas), documento, contacto y la
 * dirección principal. Antes solo se leía `first_name + last_name`, así que un
 * cliente jurídico (solo `legal_name`) salía «—» en la lista y el detalle.
 * La dirección es la de la tienda de la sesión o una sin tienda.
 */
export const arCustomerSelect = () => ({
  id: true,
  first_name: true,
  last_name: true,
  legal_name: true,
  email: true,
  phone: true,
  document_type: true,
  document_number: true,
  verification_digit: true,
  addresses: {
    where: storeAddressWhere(RequestContextService.getStoreId()),
    orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
    take: 1,
    select: {
      address_line1: true,
      address_line2: true,
      city: true,
      state_province: true,
      phone_number: true,
    },
  },
}) satisfies Prisma.usersSelect;

export type ArCustomerRow = Prisma.usersGetPayload<{ select: ReturnType<typeof arCustomerSelect> }>;

export interface ArCustomerView {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  document_type: string | null;
  document_number: string | null;
  verification_digit: string | null;
  address: {
    line: string;
    city: string;
    state_province: string | null;
  } | null;
}

export function projectArCustomer(customer: ArCustomerRow | null | undefined): ArCustomerView | null {
  if (!customer) return null;
  const address = customer.addresses?.[0];
  return {
    id: customer.id,
    name: customerDisplayName(customer),
    email: customer.email,
    // Sin teléfono en la ficha: el de su dirección principal también sirve para cobrar.
    phone: customer.phone || address?.phone_number || null,
    document_type: customer.document_type ?? null,
    document_number: customer.document_number ?? null,
    verification_digit: customer.verification_digit ?? null,
    address: address
      ? {
          line: [address.address_line1, address.address_line2].filter((p) => p?.trim()).join(', '),
          city: address.city,
          state_province: address.state_province ?? null,
        }
      : null,
  };
}

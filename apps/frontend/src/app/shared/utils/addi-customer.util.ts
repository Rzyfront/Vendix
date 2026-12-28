/** QUI-1406 · Data Addi asks for to evaluate the purchase. */
export interface AddiCustomer {
  document_number: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  address: string;
  city: string;
}

export type AddiCustomerDraft = Partial<Record<keyof AddiCustomer, string | null>>;

export const ADDI_CUSTOMER_FIELDS: ReadonlyArray<{
  key: keyof AddiCustomer;
  label: string;
  type: 'text' | 'email' | 'tel';
  numeric: boolean;
  maxlength: number;
}> = [
  { key: 'document_number', label: 'Cédula de ciudadanía', type: 'text', numeric: true, maxlength: 14 },
  { key: 'phone', label: 'Celular', type: 'tel', numeric: true, maxlength: 20 },
  { key: 'first_name', label: 'Nombres', type: 'text', numeric: false, maxlength: 100 },
  { key: 'last_name', label: 'Apellidos', type: 'text', numeric: false, maxlength: 100 },
  { key: 'email', label: 'Correo', type: 'email', numeric: false, maxlength: 150 },
  { key: 'city', label: 'Ciudad', type: 'text', numeric: false, maxlength: 100 },
  { key: 'address', label: 'Dirección', type: 'text', numeric: false, maxlength: 200 },
];

const clean = (value: string | null | undefined): string => (value ?? '').trim();
const digits = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '');

/** What is missing or wrong, by field; same rules as the server. */
export function addiCustomerErrors(draft: AddiCustomerDraft): Partial<Record<keyof AddiCustomer, string>> {
  const errors: Partial<Record<keyof AddiCustomer, string>> = {};
  if (!/^\d{5,10}$/.test(digits(draft.document_number))) {
    errors.document_number = 'Escribe un número de cédula válido';
  }
  if (!/^(57)?3\d{9}$/.test(digits(draft.phone))) {
    errors.phone = 'Escribe un celular colombiano de 10 dígitos';
  }
  if (!clean(draft.first_name)) errors.first_name = 'Escribe tus nombres';
  if (!clean(draft.last_name)) errors.last_name = 'Escribe tus apellidos';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean(draft.email))) errors.email = 'Escribe un correo válido';
  if (!clean(draft.city)) errors.city = 'Escribe tu ciudad';
  if (!clean(draft.address)) errors.address = 'Escribe tu dirección';
  return errors;
}

/** The data ready to send, or null while something is missing. */
export function readyAddiCustomer(draft: AddiCustomerDraft): AddiCustomer | null {
  if (Object.keys(addiCustomerErrors(draft)).length > 0) return null;
  return {
    document_number: digits(draft.document_number),
    phone: digits(draft.phone),
    first_name: clean(draft.first_name),
    last_name: clean(draft.last_name),
    email: clean(draft.email),
    city: clean(draft.city),
    address: clean(draft.address),
  };
}

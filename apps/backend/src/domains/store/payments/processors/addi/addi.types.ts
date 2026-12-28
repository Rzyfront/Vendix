export enum AddiEnvironment {
  SANDBOX = 'SANDBOX',
  PRODUCTION = 'PRODUCTION',
}

/** Keys of one Addi merchant account, decrypted. */
export interface AddiConfig {
  client_id: string;
  client_secret: string;
  /** Public name of the merchant in Addi: its minimum and maximum hang from it. */
  ally_slug: string;
  /** Basic Auth credentials Addi sends with its notices. */
  callback_user: string;
  callback_password: string;
  environment: AddiEnvironment;
}

export interface AddiAllyConfig {
  minAmount?: number;
  maxAmount?: number;
  isActiveAlly?: boolean;
}

/** Who asks for the credit. Addi checks this person's identity. */
export interface AddiCustomer {
  document_number: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  address: string;
  city: string;
}

export interface AddiItem {
  sku: string;
  name: string;
  quantity: number;
  unit_price: number;
  tax: number;
}

export interface AddiApplicationRequest {
  /** Our reference: Addi gives it back in its notice. The same one never charges twice. */
  reference: string;
  amount: number;
  shipping_amount: number;
  tax_amount: number;
  items: AddiItem[];
  customer: AddiCustomer;
  callback_url: string;
  redirect_url: string;
}

/** Body of Addi's notice, as it documents it. */
export interface AddiNotice {
  orderId?: string;
  applicationId?: string;
  approvedAmount?: string | number;
  currency?: string;
  status?: string;
  statusTimestamp?: string | number;
}

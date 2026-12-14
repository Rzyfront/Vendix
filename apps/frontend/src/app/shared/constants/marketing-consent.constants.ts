import { signal } from '@angular/core';

/**
 * QUI-1217 · The two customer permissions asked wherever a customer is created
 * or edited (admin, POS, checkout, sign-up, import). One wording for every
 * screen. Stored as `contact_consent` / `smart_ads_consent` on the customer
 * payload; the backend keeps the full history.
 *
 * Decision 7C (Rafael): customers with no answer count as accepted, so new
 * forms start with both permissions ON. This only drives what the toggle
 * shows: a toggle nobody touched is not sent, so the customer stays «sin
 * dato» and the backend switch `UNKNOWN_CONSENT_COUNTS_AS` keeps deciding.
 */
export const MARKETING_CONSENT_DEFAULT = true;

/**
 * A permission toggle that remembers whether the person changed it. Only a
 * changed toggle is sent (`payload()`): an untouched one leaves the saved
 * value as is, so an unsubscribed customer is never opted back in by a
 * pre-checked box.
 */
export class ConsentToggle {
  readonly value = signal(MARKETING_CONSENT_DEFAULT);
  readonly touched = signal(false);

  /** The person flipped the toggle. */
  set(value: boolean): void {
    this.value.set(value);
    this.touched.set(true);
  }

  /** Shows a saved (or default) value without counting it as an answer. */
  reset(value: boolean = MARKETING_CONSENT_DEFAULT): void {
    this.value.set(value);
    this.touched.set(false);
  }

  /** The answer to send, or `undefined` when the person did not change it. */
  payload(): boolean | undefined {
    return this.touched() ? this.value() : undefined;
  }
}

export const MARKETING_CONSENT_COPY = {
  contact: {
    label: 'Permiso para comunicarnos contigo',
    description:
      'Entérate primero de ofertas, lanzamientos y beneficios por WhatsApp, SMS o correo. Te das de baja cuando quieras respondiendo BAJA.',
  },
  smartAds: {
    label: 'Publicidad inteligente a tu medida',
    description:
      'Usamos sistemas inteligentes para mostrarte lo que de verdad te interesa y menos publicidad que no te sirve.',
  },
} as const;

/** Form payload fields shared by every customer form. */
export interface MarketingConsentPayload {
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
}

/** Where the permission was captured (`consent_source` on admin/POS forms). */
export type CustomerConsentSource = 'customer_form' | 'pos' | 'import';

/** Labels of `crm_consent_events.source` for the CRM history. */
export const CONSENT_SOURCE_LABELS: Record<string, string> = {
  checkout: 'Checkout de la tienda en línea',
  customer_register: 'Registro en la tienda en línea',
  customer_form: 'Formulario de clientes',
  pos: 'Punto de venta',
  import: 'Importación',
  crm_profile: 'Ficha CRM',
  whatsapp_keyword: 'Respondió una palabra de baja por WhatsApp',
  whatsapp_button: 'Botón de baja de la plantilla de WhatsApp',
  unsubscribe_link: 'Enlace de baja',
};

/** Labels of `crm_consent_events.consent`. */
export const CONSENT_KIND_LABELS: Record<string, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Correo',
  ai_ads: 'Publicidad inteligente',
};

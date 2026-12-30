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

export const MARKETING_CONSENT_COPY = {
  contact: {
    label: 'Permiso para comunicarnos contigo',
    description:
      'Entérate primero de ofertas, lanzamientos y beneficios por WhatsApp, SMS o correo. Te das de baja cuando quieras respondiendo BAJA.',
    /** Staff forms (admin, POS): the cashier records the customer's answer. */
    staffDescription:
      'El cliente acepta recibir ofertas y novedades por WhatsApp, SMS o correo. Puede darse de baja cuando quiera.',
  },
  smartAds: {
    label: 'Publicidad inteligente a tu medida',
    description:
      'Usamos sistemas inteligentes para mostrarte lo que de verdad te interesa y menos publicidad que no te sirve.',
    staffDescription:
      'El cliente acepta que usemos sistemas inteligentes para ajustar la publicidad que recibe.',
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
  bulk_edit: 'Edición masiva',
  loyalty_signup: 'Tarjeta de fidelidad',
};

/** Labels of `crm_consent_events.consent`. */
export const CONSENT_KIND_LABELS: Record<string, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Correo',
  ai_ads: 'Publicidad inteligente',
};

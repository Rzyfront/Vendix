/**
 * QUI-1256: the phone or the email of a customer changed, or an existing
 * customer of the organization joined the store. Emitted once the write is
 * committed; carries ids only, the listener re-reads the customer.
 *
 * Not `customer.updated`: that one sends the customer the «Actualizamos tus
 * datos» email.
 */
export const CUSTOMER_CONTACT_CHANGED = 'customer.contact_changed';

export interface CustomerContactChangedEvent {
  store_id: number;
  customer_id: number;
}

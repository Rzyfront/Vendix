/**
 * QUI-1543 — cierre del pedido: el cliente pasa al WhatsApp de la tienda UNA
 * sola vez. Volver atrás desde WhatsApp o recargar deja ver el pedido.
 *
 * `orderKey` es el token público del invitado o el id de la orden de cuenta.
 */
const SENT_PREFIX = 'vx_order_whatsapp_sent_';
const ADDI_PREFIX = 'vx_order_addi_started_';

function read(key: string): boolean {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

function write(key: string): void {
  try {
    localStorage.setItem(key, '1');
  } catch {
    /* almacenamiento no disponible: el pedido sigue igual */
  }
}

export const wasSentToWhatsapp = (orderKey: string): boolean => read(SENT_PREFIX + orderKey);
export const markSentToWhatsapp = (orderKey: string): void => write(SENT_PREFIX + orderKey);

/** El pago con Addi salió desde esta compra: al aprobarse, el pedido se cierra igual que los demás. */
export const startedAddiHere = (orderKey: string): boolean => read(ADDI_PREFIX + orderKey);
export const markAddiStarted = (orderKey: string): void => write(ADDI_PREFIX + orderKey);

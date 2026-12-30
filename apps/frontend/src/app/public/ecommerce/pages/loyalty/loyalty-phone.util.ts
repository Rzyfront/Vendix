/** QUI-1492 · Lo que este teléfono recuerda de la tarjeta. Cada tienda tiene su dominio: no se mezclan. */
const CARD_KEY = 'vendix_loyalty_card';
const OFFER_KEY = 'vendix_loyalty_offer_closed';
const ORDERS_KEY = 'vendix_loyalty_orders';
const OFFER_REST_MS = 30 * 24 * 60 * 60 * 1000;
const ORDERS_KEPT = 20;

/** Sin almacenamiento (modo privado, bloqueado) la página funciona igual, sin recordar. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Nada que hacer: no se recuerda.
  }
}

/** El enlace de la tarjeta activada aquí sin entrar con una cuenta. */
export const rememberedCard = (): string | null => read(CARD_KEY);
export const rememberCard = (token: string): void => write(CARD_KEY, token);
export const forgetCard = (token: string): void => {
  if (rememberedCard() === token) write(CARD_KEY, null);
};

/** Cerró la franja, o ya activó la tarjeta: no vuelve en 30 días. */
export const closeOffer = (now = Date.now()): void => write(OFFER_KEY, String(now));
export const isOfferClosed = (now = Date.now()): boolean => {
  const closed_at = Number(read(OFFER_KEY));
  return closed_at > 0 && now - closed_at < OFFER_REST_MS;
};

/** Los pedidos desde los que ya se activó una tarjeta: no se le vuelve a ofrecer en ellos. */
const usedOrders = (): string[] => (read(ORDERS_KEY) ?? '').split(',').filter(Boolean);
export const isOrderUsed = (order: string): boolean => usedOrders().includes(order);
export const markOrderUsed = (order: string): void =>
  write(ORDERS_KEY, [...usedOrders().filter((row) => row !== order), order].slice(-ORDERS_KEPT).join(','));

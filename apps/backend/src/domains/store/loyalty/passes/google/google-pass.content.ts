import { formatMoney, formatNumber } from '../../../documents/templates/template-tokens';
import type { CardBenefit, CardProgress, storeReward } from '../../cards/loyalty-cards.service';
import type { PassNotice } from '../pass-platform';

/** Una base copiada a otro ambiente nunca escribe sobre las tarjetas de producción. */
const environment = (): string =>
  (process.env.NODE_ENV ?? '').replace(/\W/g, '') || 'development';

/** §10.2 — una clase por programa: si Google rechaza una, los demás comercios siguen. */
export const googleClassId = (issuer_id: string, program_public_id: string): string =>
  `${issuer_id}.vdx_${environment()}_${program_public_id}`;

export const googleObjectId = (issuer_id: string, card_public_id: string): string =>
  `${issuer_id}.vdx_${environment()}_card_${card_public_id}`;

export interface GoogleClassInput {
  id: string;
  store_name: string;
  title: string;
  logo_url: string;
  background: string | null;
}

export const googleClass = ({ id, store_name, title, logo_url, background }: GoogleClassInput) => ({
  id,
  issuerName: store_name,
  programName: title,
  programLogo: {
    sourceUri: { uri: logo_url },
    contentDescription: { defaultValue: { language: 'es-419', value: store_name } },
  },
  // Vacío borra el que tenía: Google vuelve a elegirlo por el logo.
  hexBackgroundColor: background && /^#[0-9a-f]{6}$/i.test(background) ? background : null,
  // Es personal: sirve en los equipos de una sola cuenta.
  multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
});

export interface GoogleObjectInput {
  id: string;
  class_id: string;
  /** El nombre que escribió quien activó ESTE enlace. */
  holder_name: string | null;
  scan_code: string;
  verified: boolean;
  progress: CardProgress;
  /** Lo que se gana en la sede donde se activó, igual que en el enlace. */
  goal: ReturnType<typeof storeReward>;
  /** Último día para sumar sellos (`YYYY-MM-DD`), en la hora de la tienda dueña. */
  ends_on: string | null;
  store: { name: string; timezone: string; currency: string; hostname: string | null };
}

/** Google dibuja hasta diez textos; con más premios basta ver los que vencen primero. */
const MAX_REWARDS = 5;
const MAX_BENEFITS = 2;

/**
 * Lo que se ve en la billetera. Nunca lleva `notifyPreference`: sin él, cambiar el
 * avance no suena (avisar es de `fidelidad-avisos`). Tampoco el enlace de la tarjeta,
 * que es su única llave.
 */
export function googleObject(input: GoogleObjectInput) {
  const { progress, goal, ends_on, store } = input;
  const { version, stamps, rewards, paused } = progress;
  const benefits = progress.benefits.slice(0, MAX_BENEFITS);
  const text = (id: string, header: string, body: string) => ({ id, header, body });
  return {
    id: input.id,
    classId: input.class_id,
    state: 'ACTIVE',
    accountName: shortName(input.holder_name),
    loyaltyPoints: { label: 'Sellos', balance: { string: `${stamps} de ${version.stamps_required}` } },
    barcode: { type: 'QR_CODE', value: input.scan_code, alternateText: input.scan_code },
    textModulesData: [
      ...benefits.map((benefit, index) =>
        text(`beneficio_${index + 1}`, benefitTitle(benefit), benefitText(benefit, store.timezone)),
      ),
      ...rewards.slice(0, MAX_REWARDS - benefits.length).map((reward, index) =>
        text(
          `premio_${index + 1}`,
          'Premio listo',
          [
            rewardText(reward, store.currency),
            reward.reserved
              ? 'apartado en una compra en curso'
              : reward.expires_at && `hasta el ${dayText(reward.expires_at, store.timezone)}`,
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      ),
      text('meta', 'Al completar la tarjeta', rewardText(goal, store.currency)),
      // Sirve antes y después de ese día: Google no vuelve a pintar el pase cuando llega.
      ...(ends_on
        ? [text('fin', 'Último día para sumar sellos', `${dateText(ends_on)}. Los premios ganados valen hasta su fecha.`)]
        : []),
      ...(paused ? [text('pausa', 'Tu tarjeta está en pausa', 'Pregunta en la tienda.')] : []),
      ...(input.verified
        ? []
        : [text('confirmar', 'Muéstrala en la caja', 'Una vez, para ver todos tus sellos.')]),
    ],
    linksModuleData: store.hostname
      ? { uris: [{ id: 'tienda', uri: `https://${store.hostname}/`, description: store.name }] }
      : null,
  };
}

const benefitTitle = ({ kind, coupon_code }: CardBenefit): string =>
  kind === 'coupon' ? `Cupón ${coupon_code ?? ''}`.trim() : 'Doble sello';

/** Siempre con su fecha: Google no vuelve a pintar el pase cuando el beneficio termina. */
const benefitText = ({ message, ends_at, store_name, timezone }: CardBenefit, fallback: string): string =>
  [message, store_name, ends_at && `hasta el ${momentText(ends_at, timezone ?? fallback)}`].filter(Boolean).join(' · ');

const momentText = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('es-CO', {
    day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true, timeZone,
  }).format(date);

/** La tarjeta dejó de valer: pasa a «vencidas» y Google olvida el nombre y el avance. */
export const googleExpiredObject = {
  state: 'EXPIRED',
  accountName: null,
  loyaltyPoints: null,
  barcode: null,
  textModulesData: [],
  linksModuleData: null,
  messages: [],
};

/** Un mensaje del objeto. `TEXT_AND_NOTIFY` es lo único que hace sonar el teléfono. */
export const googleMessage = ({ id, title, body, until }: PassNotice) => ({
  id,
  header: title,
  body,
  messageType: 'TEXT_AND_NOTIFY',
  displayInterval: { end: { date: until.toISOString() } },
});

/** «Laura Gómez» → «Laura G.» */
export function shortName(name: string | null): string | null {
  const [first, second] = (name ?? '').trim().split(/\s+/);
  if (!first) return null;
  return second ? `${first} ${[...second][0].toUpperCase()}.` : first;
}

/** Las mismas frases de la página de la tarjeta (`loyalty-text.util.ts`). */
export function rewardText(
  reward: { type: string; name: string | null; value: number | null; max_discount: number | null },
  currency: string,
): string {
  const value = reward.value ?? 0;
  switch (reward.type) {
    case 'percent':
      return `${formatNumber(value)} % de descuento${reward.max_discount ? ` (hasta ${formatMoney(reward.max_discount, currency)})` : ''}`;
    case 'fixed':
      return `${formatMoney(value, currency)} de descuento`;
    case 'store_credit':
      return `${formatMoney(value, currency)} de saldo a favor`;
    default:
      return `${reward.name ?? 'Producto'} gratis`;
  }
}

/** `2027-07-31` → «31 de julio de 2027»: ya viene en la hora de la tienda. */
const dateText = (day: string): string =>
  new Intl.DateTimeFormat('es-CO', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));

export const dayText = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'long', timeZone }).format(date);

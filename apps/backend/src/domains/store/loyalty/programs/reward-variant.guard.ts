import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { LOYALTY_PLATFORM_SETTINGS_KEY } from '../loyalty.constants';
import { allows, parseLoyaltyPlatform } from '../settings/loyalty-platform';

/**
 * El único premio de un programa que «Termina» al completar, ganado o adelantado por
 * una campaña: esas tarjetas no van a ganar nada más.
 */
export const FINISHED_CARD_REWARD = {
  source: { in: ['cycle', 'campaign'] },
  status: { not: 'voided' },
  program_version: { on_complete: 'stop' },
} satisfies Prisma.loyalty_rewardsWhereInput;

interface RewardVariant {
  id: number;
  name?: string | null;
  sku?: string | null;
}

interface VariantOf {
  variant_id: number;
  /** La tienda del producto y la que creó la tarjeta: la misma si no es compartida. */
  store_id: number;
  owner_store_id: number;
}

interface LiveRewards extends VariantOf {
  /** Se ganó con esta presentación. Si no, se ganó en otra sede y aquí se entrega con ella. */
  earned: boolean;
  rewards: number;
}

interface RewardUse extends VariantOf {
  /** Es el premio de hoy, también en un borrador que la tienda pueda ver. */
  is_current: boolean;
  /** La presentación es de la tienda que creó la tarjeta. */
  is_owner: boolean;
  /** Tarjetas que todavía van a ganarla. */
  cards: number;
}

/**
 * Suelta las presentaciones que se van a borrar de las reglas de fidelidad que ya nadie
 * necesita. Si una es el premio de hoy o la gana una tarjeta en curso, no deja seguir:
 * sin ella, el premio pasaría a ser cualquier presentación del producto.
 *
 * Donde Vendix no ofrece la función no hay pantalla para cambiar el premio: se deja quitar.
 * Devuelve el aviso de los premios ya ganados y sin reclamar, o `null` si no quedan.
 *
 * SQL directo: `tx` puede traer el filtro por tienda, y quien llama ya comprobó que las
 * presentaciones son suyas.
 */
export async function releaseRewardVariants(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  variants: RewardVariant[],
  now = new Date(),
): Promise<string | null> {
  if (!variants.length) return null;
  const ids = Prisma.join(variants.map(({ id }) => id));
  const uses = await tx.$queryRaw<RewardUse[]>(Prisma.sql`
    WITH uses AS (
      SELECT v.id AS version_id, v.program_id, v.reward_variant_id AS variant_id, NULL::int AS store_id
        FROM loyalty_program_versions v
       WHERE v.reward_variant_id IN (${ids})
      UNION
      SELECT v.id, v.program_id, i.variant_id, i.store_id
        FROM loyalty_program_store_items i
        JOIN loyalty_program_versions v ON v.id = i.version_id
        JOIN loyalty_program_stores s
          ON s.program_id = v.program_id AND s.store_id = i.store_id AND s.active
       WHERE i.variant_id IN (${ids})
    )
    SELECT u.variant_id, u.store_id IS NULL AS is_owner, p.owner_store_id,
           COALESCE(u.store_id, p.owner_store_id) AS store_id, p.current_version_id = u.version_id AS is_current, c.cards
      FROM uses u
      JOIN loyalty_programs p ON p.id = u.program_id
     CROSS JOIN LATERAL (
       SELECT COUNT(*)::int AS cards
         FROM loyalty_accounts a
        WHERE a.cycle_version_id = u.version_id
          AND a.status <> 'closed'
          AND NOT EXISTS (
            SELECT 1
              FROM loyalty_rewards r
              JOIN loyalty_program_versions rv ON rv.id = r.program_version_id
             WHERE r.account_id = a.id AND r.source IN ('cycle', 'campaign') AND r.status <> 'voided'
               AND rv.on_complete = 'stop')
     ) c
     WHERE p.status <> 'ended'
       AND (p.ends_at IS NULL OR p.ends_at > ${now})
       AND (p.current_version_id = u.version_id OR c.cards > 0)
       -- El borrador de una tienda que hoy usa otra tarjeta no se ve: no hay dónde cambiarlo.
       AND NOT (p.status = 'draft' AND EXISTS (
         SELECT 1
           FROM loyalty_program_stores s
           JOIN loyalty_programs r ON r.id = s.program_id
          WHERE s.store_id = p.owner_store_id AND s.active
            AND r.status <> 'ended' AND (r.ends_at IS NULL OR r.ends_at > ${now})))
     ORDER BY is_current DESC, u.variant_id`);

  const live = await tx.$queryRaw<LiveRewards[]>(Prisma.sql`
    WITH claims AS (
      SELECT r.id AS reward_id, r.variant_id, d.store_id, true AS earned
        FROM loyalty_rewards r
        JOIN product_variants v ON v.id = r.variant_id
        JOIN products d ON d.id = v.product_id
       WHERE r.variant_id IN (${ids})
      UNION
      -- El equivalente de una sede que entrega los premios: la regla de keepsRewards.
      SELECT r.id, i.variant_id, i.store_id, false
        FROM loyalty_program_store_items i
        JOIN loyalty_program_versions v ON v.id = i.version_id
        JOIN loyalty_programs p ON p.id = v.program_id
        JOIN loyalty_program_stores s
          ON s.program_id = p.id AND s.store_id = i.store_id AND (s.active OR s.left_at >= p.ends_at)
        JOIN loyalty_rewards r ON r.program_version_id = v.id
       WHERE i.role = 'reward' AND i.variant_id IN (${ids})
    ), live AS (
      SELECT DISTINCT ON (r.id) c.variant_id, c.store_id, c.earned, p.owner_store_id
        FROM claims c
        JOIN loyalty_rewards r ON r.id = c.reward_id
        JOIN loyalty_accounts a ON a.id = r.account_id
        JOIN loyalty_programs p ON p.id = a.program_id
       WHERE r.status IN ('available', 'reserved')
         AND (r.expires_at IS NULL OR r.expires_at > ${now})
       ORDER BY r.id, c.earned DESC, c.variant_id
    )
    SELECT variant_id, store_id, owner_store_id, earned, COUNT(*)::int AS rewards
      FROM live
     GROUP BY variant_id, store_id, owner_store_id, earned
     ORDER BY variant_id`);

  const offered = await whereOffered(tx, [...uses, ...live]);
  const needed = uses.filter(offered);
  const [first] = needed;
  if (first) {
    throw new VendixHttpException(
      ErrorCodes.LOYALTY_REWARD_VARIANT_IN_USE,
      refusal(nameOf(variants, first.variant_id), first, needed),
    );
  }

  // En un borrador que quedó guardado se vuelve a escoger el premio al retomarlo.
  await tx.$executeRaw(Prisma.sql`
    UPDATE loyalty_program_versions v
       SET reward_variant_id = NULL,
           reward_product_id = CASE WHEN p.status = 'draft' THEN NULL ELSE v.reward_product_id END
      FROM loyalty_programs p
     WHERE p.id = v.program_id AND v.reward_variant_id IN (${ids})`);
  // Sin presentación, una sede o un premio ya ganado valdrían por cualquiera del producto. Sin
  // producto descuentan `fallback_value`: también el apartado o usado, que puede volver.
  await tx.$executeRaw(Prisma.sql`DELETE FROM loyalty_program_store_items WHERE variant_id IN (${ids})`);
  await tx.$executeRaw(Prisma.sql`UPDATE loyalty_rewards SET product_id = NULL WHERE variant_id IN (${ids})`);
  return liveNotice(variants, live.filter(offered));
}

/** La función está disponible en la tienda del producto y en la que creó la tarjeta. */
async function whereOffered(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  rows: VariantOf[],
): Promise<(row: VariantOf) => boolean> {
  if (!rows.length) return () => false;
  const stores = [...new Set(rows.flatMap(({ store_id, owner_store_id }) => [store_id, owner_store_id]))];
  const [switches] = await tx.$queryRaw<Array<{ platform: unknown; blocked: number[] }>>(Prisma.sql`
    SELECT (SELECT value FROM platform_settings WHERE key = ${LOYALTY_PLATFORM_SETTINGS_KEY}) AS platform,
           ARRAY(SELECT store_id FROM store_loyalty_settings
                  WHERE blocked AND store_id IN (${Prisma.join(stores)})) AS blocked`);
  const platform = parseLoyaltyPlatform(switches?.platform);
  const open = (id: number) => platform.enabled && allows(platform, id) && !switches.blocked.includes(id);
  return ({ store_id, owner_store_id }) => open(store_id) && open(owner_store_id);
}

function nameOf(variants: RewardVariant[], id: number): string {
  const variant = variants.find((row) => row.id === id);
  return `«${variant?.name || variant?.sku || `#${id}`}»`;
}

function liveNotice(variants: RewardVariant[], live: LiveRewards[]): string | null {
  const count = (earned: boolean) => {
    const rows = live.filter((row) => row.earned === earned);
    return {
      total: rows.reduce((sum, { rewards }) => sum + rewards, 0),
      names: [...new Set(rows.map(({ variant_id }) => nameOf(variants, variant_id)))].join(', '),
    };
  };
  const [own, others] = [count(true), count(false)];
  const notices: string[] = [];
  if (own.total === 1) {
    notices.push(`Queda 1 premio de fidelidad sin reclamar de ${own.names}. El cliente lo sigue viendo con ese nombre y en la caja descuenta lo que valía al ganarlo.`);
  } else if (own.total > 1) {
    notices.push(`Quedan ${own.total} premios de fidelidad sin reclamar de ${own.names}. Los clientes los siguen viendo con ese nombre y en la caja descuentan lo que valían al ganarlos.`);
  }
  if (others.total === 1) {
    notices.push(`Queda 1 premio de fidelidad ganado en otra sede que aquí se entrega con ${others.names}. En la caja descontará lo que valía al ganarlo.`);
  } else if (others.total > 1) {
    notices.push(`Quedan ${others.total} premios de fidelidad ganados en otras sedes que aquí se entregan con ${others.names}. En la caja descontarán lo que valían al ganarlos.`);
  }
  return notices.join(' ') || null;
}

function refusal(name: string, first: RewardUse, uses: RewardUse[]): string {
  if (first.is_current) {
    return first.is_owner
      ? `${name} es el premio de tu tarjeta de fidelidad. Cámbialo primero en Marketing › Fidelidad.`
      : `${name} es el premio de la tarjeta de fidelidad que comparte tu tienda. La tienda que la creó debe cambiarlo primero.`;
  }
  const cards = uses
    .filter(({ variant_id }) => variant_id === first.variant_id)
    .reduce((sum, use) => sum + use.cards, 0);
  return cards === 1
    ? `Hay 1 tarjeta de fidelidad en curso que gana ${name}. Podrás quitarla cuando se complete o termine el programa.`
    : `Hay ${cards} tarjetas de fidelidad en curso que ganan ${name}. Podrás quitarla cuando se completen o termine el programa.`;
}

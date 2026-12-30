import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

/** Tarjetas que ya se completaron y no empiezan otra: no van a ganar nada más. */
export const FINISHED_CARD_REWARD = {
  source: 'cycle',
  status: { not: 'voided' },
  program_version: { on_complete: 'stop' },
} satisfies Prisma.loyalty_rewardsWhereInput;

interface RewardVariant {
  id: number;
  name?: string | null;
  sku?: string | null;
}

interface RewardUse {
  variant_id: number;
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
 * SQL directo: `tx` puede traer el filtro por tienda, y quien llama ya comprobó que las
 * presentaciones son suyas.
 */
export async function releaseRewardVariants(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  variants: RewardVariant[],
  now = new Date(),
): Promise<void> {
  if (!variants.length) return;
  const ids = Prisma.join(variants.map(({ id }) => id));
  const uses = await tx.$queryRaw<RewardUse[]>(Prisma.sql`
    WITH uses AS (
      SELECT v.id AS version_id, v.program_id, v.reward_variant_id AS variant_id, TRUE AS is_owner
        FROM loyalty_program_versions v
       WHERE v.reward_variant_id IN (${ids})
      UNION
      SELECT v.id, v.program_id, i.variant_id, FALSE
        FROM loyalty_program_store_items i
        JOIN loyalty_program_versions v ON v.id = i.version_id
        JOIN loyalty_program_stores s
          ON s.program_id = v.program_id AND s.store_id = i.store_id AND s.active
       WHERE i.variant_id IN (${ids})
    )
    SELECT u.variant_id, u.is_owner, p.current_version_id = u.version_id AS is_current, c.cards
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
             WHERE r.account_id = a.id AND r.source = 'cycle' AND r.status <> 'voided'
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

  const [first] = uses;
  if (first) {
    const variant = variants.find(({ id }) => id === first.variant_id);
    const name = `«${variant?.name || variant?.sku || `#${first.variant_id}`}»`;
    throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_VARIANT_IN_USE, refusal(name, first, uses));
  }

  // En un borrador que quedó guardado se vuelve a escoger el premio al retomarlo.
  await tx.$executeRaw(Prisma.sql`
    UPDATE loyalty_program_versions v
       SET reward_variant_id = NULL,
           reward_product_id = CASE WHEN p.status = 'draft' THEN NULL ELSE v.reward_product_id END
      FROM loyalty_programs p
     WHERE p.id = v.program_id AND v.reward_variant_id IN (${ids})`);
  await tx.$executeRaw(
    Prisma.sql`UPDATE loyalty_program_store_items SET variant_id = NULL WHERE variant_id IN (${ids})`,
  );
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

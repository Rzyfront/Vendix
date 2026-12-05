import type { PartnerApiKey, PartnerKeyEnvironment } from '../interfaces/partner.interface';

/** P26 = A: everything of a test key is marked like this, never mixed with production. */
export const TEST_KEY_LABEL = 'Prueba · sin validez fiscal';

export const KEY_ENVIRONMENT_LABEL: Record<PartnerKeyEnvironment, string> = {
  live: 'Producción',
  test: TEST_KEY_LABEL,
};

/** What a test key does (DECISIONES 01:10: «La api de prueba solo emite mockups»). */
export const TEST_KEY_NOTICE =
  'Las llaves de prueba solo devuelven documentos simulados: sin numeración, sin envío a la DIAN y sin validez fiscal.';

export type KeyState = 'active' | 'revoked' | 'expired';

export const KEY_STATE_LABEL: Record<KeyState, string> = {
  active: 'Activa',
  revoked: 'Revocada',
  expired: 'Expirada',
};

export function keyState(row: Pick<PartnerApiKey, 'revoked_at' | 'expires_at'>, now = Date.now()): KeyState {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && new Date(row.expires_at).getTime() <= now) return 'expired';
  return 'active';
}

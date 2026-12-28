/** Presentation only: tokens one message is worth (R26: 50 M ≈ 250). */
export const AI_TOKENS_PER_MESSAGE = 200_000;

/** 350000 → «unos 2 mensajes», 320000 → «1 mensaje y medio» (same text as the API). */
export function approxAiMessagesText(tokens: number): string {
  const halves = Math.round((Math.max(0, tokens) / AI_TOKENS_PER_MESSAGE) * 2);
  if (halves < 1) return 'menos de medio mensaje';
  if (halves === 1) return 'medio mensaje';
  const whole = Math.floor(halves / 2);
  const half = halves % 2 === 1 ? ' y medio' : '';
  return whole === 1 ? `1 mensaje${half}` : `unos ${whole} mensajes${half}`;
}

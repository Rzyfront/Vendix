/**
 * Timing, frames and copy for the animated floating Vex button.
 *
 * Everything that sets the rhythm lives here so the cadence can be tuned in one
 * place and the spec can drive it without magic numbers.
 */

/**
 * Animation frames, in playback order. Index 0 is the resting pose; the last
 * one is the greeting (waving) pose that carries the bubble. Every frame shares
 * the same crop so the crossfade never makes the figure jump.
 */
export const VEX_FAB_FRAMES: readonly string[] = [
  'assets/vex/fab/vex-1.webp',
  'assets/vex/fab/vex-2.webp',
  'assets/vex/fab/vex-3.webp',
  'assets/vex/fab/vex-4.webp',
  'assets/vex/fab/vex-5.webp',
  'assets/vex/fab/vex-saludo.webp',
];

/** Index of the greeting pose inside `VEX_FAB_FRAMES`. */
export const VEX_FAB_GREETING_FRAME = VEX_FAB_FRAMES.length - 1;

/** How long each frame stays before crossfading into the next one. */
export const VEX_FAB_FRAME_MS = 700;

/** Duration of the opacity crossfade between two frames. */
export const VEX_FAB_CROSSFADE_MS = 300;

/** Lower bound of the random wait between two greeting cycles (5 min). */
export const VEX_FAB_CYCLE_MIN_MS = 5 * 60 * 1000;

/** Upper bound of the random wait between two greeting cycles (10 min). */
export const VEX_FAB_CYCLE_MAX_MS = 10 * 60 * 1000;

/** How long the greeting bubble stays on screen before closing by itself. */
export const VEX_FAB_BUBBLE_MS = 7_000;

/** Route of the dedicated Vex view the button and the bubble open. */
export const VEX_FAB_ROUTE = '/admin/vex';

/**
 * Static catalogue of short help lines Vex offers when it waves — deliberately
 * not model-generated, same reasoning as the old Vexi greetings: a decorative
 * line must not spend a model call. Keep them to one short sentence: the bubble
 * caps at `min(240px, 100vw - 24px)`.
 */
export const VEX_FAB_GREETINGS: readonly string[] = [
  '¿Te ayudo con algo de tu tienda?',
  '¿Quieres un resumen de cómo van las ventas?',
  '¿Reviso qué productos están por agotarse?',
  'Si algo no cuadra, pregúntame y lo busco.',
  'Puedo explicarte cualquier cifra del panel.',
  '¿Miramos qué productos se están moviendo más?',
  '¿Te preparo un informe rápido del día?',
  '¿Reviso si hay pedidos pendientes por despachar?',
  'Pídeme crear un producto y lo dejo listo.',
  '¿Revisamos los gastos de esta semana?',
  'Estoy aquí cuando me necesites.',
  '¿Te cuento quiénes son tus mejores clientes?',
];

/**
 * Uniform random wait in `[VEX_FAB_CYCLE_MIN_MS, VEX_FAB_CYCLE_MAX_MS]`,
 * recomputed for every cycle so the greeting never lands on a fixed beat.
 */
export function nextVexFabCycleDelay(random: () => number = Math.random): number {
  return Math.round(
    VEX_FAB_CYCLE_MIN_MS +
      random() * (VEX_FAB_CYCLE_MAX_MS - VEX_FAB_CYCLE_MIN_MS),
  );
}

/**
 * Picks a greeting index different from `lastIndex` so the same line never
 * shows twice in a row. Uses a single random draw over the remaining lines
 * instead of a retry loop, so a stuck `random()` cannot spin forever.
 */
export function pickVexFabGreeting(
  lastIndex: number,
  random: () => number = Math.random,
): number {
  const total = VEX_FAB_GREETINGS.length;
  if (lastIndex < 0 || lastIndex >= total) {
    return Math.min(total - 1, Math.floor(random() * total));
  }
  const offset = 1 + Math.min(total - 2, Math.floor(random() * (total - 1)));
  return (lastIndex + offset) % total;
}

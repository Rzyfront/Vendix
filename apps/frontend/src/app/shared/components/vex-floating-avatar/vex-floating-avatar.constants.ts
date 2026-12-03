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

// ── Dragging ───────────────────────────────────────────────────────────────
// The button moves exactly like the old Vexi dock (`vexi-dock.component.ts` +
// `vexi-dock-position.service.ts`): every number below is that dock's, except
// the size, which stays the `3.5rem` box of #1524/#1525 at every breakpoint.

/**
 * Side of the button's box in CSS pixels: the `3.5rem` tap target at the app's
 * 16px root. It is the geometry the position is clamped and snapped with, so it
 * must stay equal to the `.vex-fab__anchor` / `.vex-floating-avatar` size.
 */
export const VEX_FAB_SIZE_PX = 56;

/** Clearance from every viewport edge (same as the Vexi dock's `EDGE_MARGIN`). */
export const VEX_FAB_EDGE_MARGIN_PX = 12;

/**
 * Distance from the right and bottom edges before the first drag: the `1rem`
 * offset the button had while it was fixed, so its resting spot does not move.
 */
export const VEX_FAB_DEFAULT_OFFSET_PX = 16;

/**
 * Travel past this many pixels turns a press into a drag (Vexi's
 * `DRAG_THRESHOLD_PX`). Below it the press is still a tap and opens Vex.
 */
export const VEX_FAB_DRAG_THRESHOLD_PX = 8;

/**
 * Glide back to the nearest side after a drag. Must match the transition on
 * `.vex-fab__anchor--settling` (Vexi's `SETTLE_MS`).
 */
export const VEX_FAB_SETTLE_MS = 300;

/** Landing shake. Matches the `vex-fab-wobble` keyframes (Vexi's `WOBBLE_MS`). */
export const VEX_FAB_WOBBLE_MS = 200;

/**
 * The landing shake starts this long before the glide ends, so it reads as
 * caused by the landing instead of appended to it (Vexi's `WOBBLE_LEAD_MS`).
 */
export const VEX_FAB_WOBBLE_LEAD_MS = 50;

/**
 * Own storage key for the remembered position, `{"x":number,"y":number}` in CSS
 * pixels. Never the old dock's `vendix_vexi_dock_position`.
 */
export const VEX_FAB_POSITION_STORAGE_KEY = 'vendix_vex_fab_position';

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

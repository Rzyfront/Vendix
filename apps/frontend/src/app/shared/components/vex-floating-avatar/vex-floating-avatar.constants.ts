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

// ── Size ───────────────────────────────────────────────────────────────────
// Phones and tablets keep the `3.5rem` box of #1524/#1525; on desktop the whole
// button (box and figure) is 10 % bigger. The cut is Tailwind's `lg`, the same
// one the Vexi dock uses (`vexi-dock-position.service.ts`, TABLET_MAX_WIDTH
// 1023), so both floating buttons change size on the same boundary.
//
// These numbers are the single source of the button's geometry: the position
// service clamps and snaps with `vexFabSizeFor()`, and the component paints
// the box and the figure from that same service (`--vex-fab-size`,
// `--vex-fab-figure-*`). The styles carry no media query of their own, so the
// painted box and the box the magnet reserves cannot drift apart.

/**
 * Side of the button's box on phones and tablets, in CSS pixels: the `3.5rem`
 * tap target at the app's 16px root.
 */
export const VEX_FAB_SIZE_PX = 56;

/** Figure inside that box on phones and tablets (the frames' own crop). */
export const VEX_FAB_FIGURE_WIDTH_PX = 36;
export const VEX_FAB_FIGURE_HEIGHT_PX = 52;

/** First viewport width that counts as desktop (Tailwind's `lg`). */
export const VEX_FAB_DESKTOP_MIN_WIDTH_PX = 1024;

/** How much bigger the whole button is on desktop. */
export const VEX_FAB_DESKTOP_SCALE = 1.1;

export interface VexFabFigureSize {
  width: number;
  height: number;
}

/** Scale of the button for a viewport width: 1 below desktop. */
function vexFabScaleFor(viewportWidth: number): number {
  return viewportWidth >= VEX_FAB_DESKTOP_MIN_WIDTH_PX
    ? VEX_FAB_DESKTOP_SCALE
    : 1;
}

/**
 * Side of the button's box for a viewport width, in CSS pixels: 56 on phones
 * and tablets, 62 on desktop. Every bound of the position is computed from it.
 */
export function vexFabSizeFor(viewportWidth: number): number {
  return Math.round(VEX_FAB_SIZE_PX * vexFabScaleFor(viewportWidth));
}

/**
 * Figure inside the box for a viewport width: 36×52 on phones and tablets,
 * 40×57 on desktop. Same factor and same rounding as `vexFabSizeFor()`, so the
 * figure grows exactly as much as its box.
 */
export function vexFabFigureFor(viewportWidth: number): VexFabFigureSize {
  const scale = vexFabScaleFor(viewportWidth);
  return {
    width: Math.round(VEX_FAB_FIGURE_WIDTH_PX * scale),
    height: Math.round(VEX_FAB_FIGURE_HEIGHT_PX * scale),
  };
}

// ── Dragging ───────────────────────────────────────────────────────────────
// The button moves exactly like the old Vexi dock (`vexi-dock.component.ts` +
// `vexi-dock-position.service.ts`): every number below is that dock's; the
// size per breakpoint lives in the section above.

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
 * Own storage key for the remembered position,
 * `{"x":number,"y":number,"side":"left"|"right"}` in CSS pixels. `side` decides
 * the edge on every later placement; a value saved without it (before it was
 * stored) is read too, deducing the side from `x`. Never the old dock's
 * `vendix_vexi_dock_position`.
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

/**
 * QUI-971 (ronda 4, regla del 3-dic): overlap layout of one calendar day
 * column, generic by item kind.
 *
 * - Every item is drawn at its real time: `top` and `height` are never moved.
 * - When items overlap, the shorter one is painted ON TOP of the longer one
 *   (paint order by duration, longest at the bottom).
 * - An item drawn over another one is indented to the right and runs to the
 *   column's right edge, so every item below keeps a visible, clickable strip
 *   on its left along its whole height (Google Calendar pattern). When the
 *   item on top would cover the text band of the one below, the indent is
 *   wider so that text stays readable.
 *
 * Guarantee: an item only gets painted over by items whose `left` is
 * strictly greater than its own, so no item is ever 100 % covered.
 *
 * The layout only needs geometry and a duration, so bookings today and other
 * kinds (tasks, scheduled orders) later share it.
 */

/** One item of a day column, before layout. Geometry in % of the column. */
export interface CalendarLayoutInput {
  /** Stable id, unique in the column (e.g. `booking:09:00-10:00`). */
  key: string;
  /** Top of the box: the item's real start on this day. */
  top: number;
  /** Height of the box: its real span, or its content when that is taller. */
  height: number;
  /** Full duration in minutes (multi-day aware). Shorter items go on top. */
  durationMinutes: number;
  /** Height of the band at the top of the box that holds its text. */
  headerHeight: number;
}

/** Horizontal placement and paint order of one item. */
export interface CalendarLayoutBox {
  /** Offset from the column's left edge (%). */
  left: number;
  /** Width (%); the box always runs to the column's right edge. */
  width: number;
  /** Paint order in the column, 1 = bottom. */
  layer: number;
  /** True when the item is drawn over at least one other item. */
  overlapsBelow: boolean;
}

export interface CalendarLayoutOptions {
  /** Indent of an item drawn over the body of another one (%). */
  indentPercent: number;
  /** Indent when it would cover the text band of the item below (%). */
  headerIndentPercent: number;
  /** Narrowest width an indented item may get (%). */
  minWidthPercent: number;
}

export const DEFAULT_CALENDAR_LAYOUT: CalendarLayoutOptions = {
  indentPercent: 12,
  headerIndentPercent: 50,
  minWidthPercent: 25,
};

const EPSILON = 1e-6;
const COLUMN_PERCENT = 100;

const bottomOf = (item: CalendarLayoutInput) => item.top + Math.max(item.height, 0);

/** True when the two boxes share some vertical range. */
export function boxesOverlap(a: CalendarLayoutInput, b: CalendarLayoutInput): boolean {
  return a.top < bottomOf(b) - EPSILON && b.top < bottomOf(a) - EPSILON;
}

/**
 * Longest first; among equal durations, lower lane first (`overlapLanes`),
 * then earlier, then taller, then key: deterministic bottom-to-top order.
 */
function paintOrder(
  a: CalendarLayoutInput,
  b: CalendarLayoutInput,
  laneA: number,
  laneB: number,
): number {
  return (
    b.durationMinutes - a.durationMinutes ||
    laneA - laneB ||
    a.top - b.top ||
    b.height - a.height ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/**
 * Lays out the items of one day column. Returns each item with its box, in
 * the input order.
 */
export function layoutCalendarItems<T extends CalendarLayoutInput>(
  items: readonly T[],
  options: CalendarLayoutOptions = DEFAULT_CALENDAR_LAYOUT,
): Array<T & CalendarLayoutBox> {
  const lane = overlapLanes(items);
  const order = items
    .map((_, index) => index)
    .sort((a, b) => paintOrder(items[a], items[b], lane[a], lane[b]));
  const layer = new Array<number>(items.length);
  order.forEach((index, position) => (layer[index] = position + 1));

  // Raw indent: one step past every overlapping item painted below; a wider
  // step when this item starts inside that item's text band.
  const rawLeft = new Array<number>(items.length).fill(0);
  const overlapsBelow = new Array<boolean>(items.length).fill(false);
  order.forEach((index, position) => {
    const item = items[index];
    for (const belowIndex of order.slice(0, position)) {
      const below = items[belowIndex];
      if (!boxesOverlap(below, item)) continue;
      const headerBottom = below.top + Math.min(Math.max(below.headerHeight, 0), Math.max(below.height, 0));
      const step = item.top < headerBottom - EPSILON ? options.headerIndentPercent : options.indentPercent;
      rawLeft[index] = Math.max(rawLeft[index], rawLeft[belowIndex] + step);
      overlapsBelow[index] = true;
    }
  });

  // Each group of overlapping items shrinks its indents together when the
  // deepest one would get narrower than `minWidthPercent`. Scaling keeps the
  // order of the indents, so the guarantee holds.
  const budget = COLUMN_PERCENT - options.minWidthPercent;
  const scale = new Array<number>(items.length).fill(1);
  for (const cluster of overlapClusters(items)) {
    const deepest = Math.max(...cluster.map((index) => rawLeft[index]));
    const factor = deepest > budget ? budget / deepest : 1;
    for (const index of cluster) scale[index] = factor;
  }

  return items.map((item, index) => {
    const left = rawLeft[index] * scale[index];
    return {
      ...item,
      left,
      width: COLUMN_PERCENT - left,
      layer: layer[index],
      overlapsBelow: overlapsBelow[index],
    };
  });
}

/**
 * QUI-971 (ronda 5, P2-2): greedy lane of each item (earliest start first,
 * lowest lane not taken by an overlapping item that already has one). Used
 * only to break ties between equal durations: in a chain of crossings (60 min
 * every 30 min) the items alternate lanes 0 / 1, so the ones in lane 0 sit at
 * the bottom without indent and those in lane 1 get a single indent, instead
 * of one more indent per link of the chain.
 */
function overlapLanes(items: readonly CalendarLayoutInput[]): number[] {
  const lanes = new Array<number>(items.length).fill(0);
  const byStart = items
    .map((_, index) => index)
    .sort(
      (a, b) =>
        items[a].top - items[b].top ||
        items[b].height - items[a].height ||
        (items[a].key < items[b].key ? -1 : items[a].key > items[b].key ? 1 : 0),
    );
  const placed: number[] = [];
  for (const index of byStart) {
    const taken = new Set(
      placed.filter((other) => boxesOverlap(items[other], items[index])).map((other) => lanes[other]),
    );
    let lane = 0;
    while (taken.has(lane)) lane++;
    lanes[index] = lane;
    placed.push(index);
  }
  return lanes;
}

/** Groups of items connected by overlaps (indices into `items`). */
function overlapClusters(items: readonly CalendarLayoutInput[]): number[][] {
  const parent = items.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      if (boxesOverlap(items[a], items[b])) parent[find(a)] = find(b);
    }
  }
  const clusters = new Map<number, number[]>();
  items.forEach((_, index) => {
    const root = find(index);
    const cluster = clusters.get(root);
    if (cluster) cluster.push(index);
    else clusters.set(root, [index]);
  });
  return [...clusters.values()];
}

/**
 * The guarantee, checked with plain rectangle geometry (independent of how
 * the layout was computed): keys of the items whose whole box is covered by
 * the boxes painted above them. Always `[]` for `layoutCalendarItems` output.
 */
export function fullyCoveredKeys(
  placed: ReadonlyArray<CalendarLayoutInput & CalendarLayoutBox>,
): string[] {
  const rectOf = (item: CalendarLayoutInput & CalendarLayoutBox) => ({
    x1: item.left,
    x2: item.left + item.width,
    y1: item.top,
    y2: item.top + Math.max(item.height, 0),
  });
  return placed
    .filter((target) => {
      const t = rectOf(target);
      if (t.x2 - t.x1 <= EPSILON || t.y2 - t.y1 <= EPSILON) return true;
      const above = placed
        .filter((other) => other !== target && other.layer > target.layer)
        .map(rectOf)
        .filter((r) => r.x1 < t.x2 && r.x2 > t.x1 && r.y1 < t.y2 && r.y2 > t.y1);
      const cuts = (lo: number, hi: number, edges: number[]) =>
        [...new Set([lo, hi, ...edges.filter((e) => e > lo && e < hi)])].sort((a, b) => a - b);
      const xs = cuts(t.x1, t.x2, above.flatMap((r) => [r.x1, r.x2]));
      const ys = cuts(t.y1, t.y2, above.flatMap((r) => [r.y1, r.y2]));
      // Every elementary cell of the target is inside some box above it.
      for (let i = 0; i < xs.length - 1; i++) {
        for (let j = 0; j < ys.length - 1; j++) {
          const x = (xs[i] + xs[i + 1]) / 2;
          const y = (ys[j] + ys[j + 1]) / 2;
          if (!above.some((r) => x > r.x1 && x < r.x2 && y > r.y1 && y < r.y2)) return false;
        }
      }
      return true;
    })
    .map((item) => item.key);
}

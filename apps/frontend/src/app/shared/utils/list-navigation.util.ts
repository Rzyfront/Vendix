/** Keyboard and placement helpers shared by the searchable dropdowns. */

/**
 * Index the arrow keys move to in a list, skipping disabled options; `null`
 * when the key does not move. `current` is -1 while nothing is highlighted.
 */
export function nextActiveIndex(
  key: string,
  current: number,
  options: readonly { disabled?: boolean }[],
): number | null {
  const step = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
  if (!step) return null;
  for (let index = current + step; index >= 0 && index < options.length; index += step) {
    if (!options[index].disabled) return index;
  }
  return Math.max(current, -1);
}

/** Keeps the highlighted option (`data-active`) in sight after the next paint. */
export function revealActiveOption(host: HTMLElement): void {
  requestAnimationFrame(() =>
    host.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' }),
  );
}

/** True when a panel of `height` px does not fit below `host` and there is more room above. */
export function opensUpward(host: HTMLElement | undefined, height: number): boolean {
  if (!host || typeof window === 'undefined') return false;
  const rect = host.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom;
  return below < height && rect.top > below;
}

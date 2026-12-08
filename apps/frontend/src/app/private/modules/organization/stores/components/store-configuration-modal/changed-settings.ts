/**
 * QUI-1196 r6 H3 · What the organization modal sends: inside each section it
 * changed, only the keys whose value differs from what it read. The server
 * merges by key, so a key another screen saved meanwhile (a notice flow's
 * `notifications.low_stock_alerts`) is never sent back with an old value.
 */
export function changedSettingKeys(
  read: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  sections: Iterable<string>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const section of sections) {
    const before = read[section];
    const after = current[section];
    if (!isPlainObject(after) || !isPlainObject(before)) {
      if (!sameValue(before, after)) patch[section] = after;
      continue;
    }
    const keys: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(after)) {
      if (!sameValue(before[key], value)) keys[key] = value;
    }
    if (Object.keys(keys).length) patch[section] = keys;
  }
  return patch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

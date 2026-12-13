const MAP = { a: 'fx:computed', b: 'fx:computed' };
// Not statically evaluable: the scan falls back to the runtime value.
export const COMPUTED_PERMS = Array.from(new Set(Object.values(MAP)));

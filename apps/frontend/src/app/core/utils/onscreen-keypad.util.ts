/**
 * «Teclado táctil» (`settings.pos.show_onscreen_keypad`): única regla de todos
 * los cobros. Sin guardar cuenta como activo, igual que lo muestra
 * Configuración: una terminal táctil sin teclado físico no lo pierde.
 */
export function isOnscreenKeypadEnabled(
  pos: { show_onscreen_keypad?: boolean | null } | null | undefined,
): boolean {
  return pos?.show_onscreen_keypad !== false;
}

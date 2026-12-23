/**
 * Single source of Spanish labels for role keys. Never render a raw role key
 * (e.g. `accountant`) in the UI: resolve it through `roleLabel`.
 */
const ROLE_LABELS: Readonly<Record<string, string>> = {
  super_admin: 'Super administrador',
  owner: 'Dueño',
  admin: 'Administrador',
  accountant: 'Contador',
  fiscal_supervisor: 'Supervisor fiscal',
  manager: 'Gerente',
  supervisor: 'Supervisor',
  employee: 'Empleado',
  cashier: 'Cajero',
  carrier: 'Transportista',
  waiter: 'Mesero',
  kitchen: 'Cocina',
  receptionist: 'Recepcionista',
  housekeeper: 'Camarera',
  customer: 'Cliente',
};

/** Spanish label of a role key; unknown keys are humanized (`my_role` -> `My role`). */
export function roleLabel(key: string | null | undefined): string {
  const raw = (key ?? '').trim();
  if (!raw) return '';
  const known = ROLE_LABELS[raw.toLowerCase()];
  if (known) return known;
  const words = raw.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

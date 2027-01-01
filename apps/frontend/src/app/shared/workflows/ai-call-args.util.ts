import { workflowCapability } from './contract/workflow-contract';

/** One argument of a call the AI asked to run, as the approver reads it. */
export interface AiCallArg {
  key: string;
  label: string;
  value: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const DELIVERY: Record<string, string> = { home_delivery: 'Domicilio', pickup: 'Recoge en la tienda' };

/** «2 x Hamburguesa (sin cebolla)»; the server adds the name to each line. */
function lineText(line: unknown): string {
  if (!isRecord(line)) return String(line);
  const rawName = typeof line['name'] === 'string' ? line['name'].trim() : '';
  const name = rawName || `Producto #${line['product_id']}`;
  const note = typeof line['notes'] === 'string' && line['notes'].trim() ? ` (${line['notes'].trim()})` : '';
  return `${line['quantity'] ?? 1} x ${name}${note}`;
}

/**
 * QUI-1547 · The data of a call that waits for approval: each one with the
 * label of its input, also the ones only the AI of a chat fills (the products
 * of an order, the variables of a template). An unknown key keeps its name.
 */
export function aiCallArgs(capability: string, args: Record<string, unknown> | null | undefined): AiCallArg[] {
  const cap = workflowCapability(capability);
  return Object.entries(args ?? {})
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => {
      const label = cap?.chat_inputs[key]?.label ?? cap?.inputs[key]?.label ?? key;
      const shape = cap?.chat_inputs[key]?.shape;
      if (shape === 'lines' && Array.isArray(value)) {
        return { key, label: 'Productos', value: value.map(lineText).join(', ') };
      }
      if (shape === 'values' && isRecord(value)) {
        return { key, label: 'Datos de la plantilla', value: Object.values(value).map(String).join(' · ') };
      }
      if (key === 'delivery_type') return { key, label: 'Entrega', value: DELIVERY[String(value)] ?? String(value) };
      return { key, label, value: isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : String(value) };
    })
    .filter((arg) => arg.value.trim() !== '');
}

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { WORKFLOW_TRIGGER_EVENTS } from '@common/workflows/contract';

/**
 * QUI-1252 · Every event the editor offers as a trigger has a producer: some
 * service writes it with `recordTriggerEvent(tx, '<event>', …)` inside its
 * domain transaction. An event without a producer would show in the library
 * and never start a flow.
 */

/** apps/backend/src */
const SRC = join(__dirname, '..', '..', '..', '..');
const CALL = /recordTriggerEvent\(\s*[^,()]+(?:\([^)]*\))?\s*,\s*['"]([a-z_]+\.[a-z_]+)['"]/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'testing' ? [] : sourceFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('QUI-1252 · productores de los eventos del catálogo', () => {
  const producers = new Map<string, string[]>();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(CALL)) {
      producers.set(match[1], [...(producers.get(match[1]) ?? []), file.slice(SRC.length + 1)]);
    }
  }

  it('cada evento del catálogo tiene al menos un servicio que lo emite', () => {
    const orphans = WORKFLOW_TRIGGER_EVENTS.filter((event) => !producers.has(event));
    expect(orphans).toEqual([]);
  });

  it('nadie emite un evento que no esté en el catálogo', () => {
    const unknown = [...producers.keys()].filter(
      (event) => !(WORKFLOW_TRIGGER_EVENTS as readonly string[]).includes(event),
    );
    expect(unknown).toEqual([]);
  });

  it('las ventas se emiten desde el POS, el panel y la tienda en línea', () => {
    const created = producers.get('order.created') ?? [];
    expect(created).toEqual(
      expect.arrayContaining([
        'domains/store/payments/payments.service.ts',
        'domains/store/orders/orders.service.ts',
        'domains/ecommerce/checkout/checkout.service.ts',
      ]),
    );
    expect(producers.get('order.paid')).toContain('domains/store/payments/payments.service.ts');
    expect(producers.get('whatsapp.message_received')).toContain(
      'domains/public/meta-whatsapp/inbound/meta-whatsapp-inbound.service.ts',
    );
  });
});

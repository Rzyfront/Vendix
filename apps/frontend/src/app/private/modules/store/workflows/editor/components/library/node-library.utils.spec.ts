import {
  EMPTY_LIBRARY_PREFS,
  LIBRARY_FAVORITES_KEY,
  LIBRARY_FAVORITES_MAX,
  LIBRARY_RECENTS_MAX,
  LIBRARY_RECENT_KEY,
  LOGIC_SWITCH_ID,
  LibraryItem,
  LibraryPrefs,
  LibraryStorage,
  buildLibrarySections,
  buildNodeLibrary,
  findLibraryItem,
  libraryItemMatches,
  libraryItemState,
  libraryStorageKey,
  normalizeSearchText,
  permissionLabel,
  readLibraryPrefs,
  recordRecent,
  toggleFavorite,
  writeLibraryPrefs,
} from './node-library.utils';
import { TRIGGER_ENTRIES } from './trigger-library.utils';

const library = buildNodeLibrary();

function memoryStorage(initial: Record<string, string> = {}): LibraryStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

const allowAll = { hasPermission: () => true, aiNodesEnabled: true, planLocked: () => false };

describe('node-library.utils · catalog (QUI-1225)', () => {
  it('lists step types, AI nodes, logic entries and every capability under its category', () => {
    const ids = library.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(findLibraryItem(library, 'form')?.category).toBe('steps');
    expect(findLibraryItem(library, 'ai:draft')?.category).toBe('ai');
    expect(findLibraryItem(library, 'cap:vendix.order.create')?.label).toBe('Vender');
    expect(findLibraryItem(library, 'cap:vendix.order.create')?.permission).toBeTruthy();
    expect(findLibraryItem(library, 'nope')).toBeNull();
  });

  it('«Lógica» holds Esperar, Repetir, Ramas en paralelo / Unir, Subflujo, Switch and Fin, in that order', () => {
    const logic = library.items.filter((i) => i.category === 'logic' && i.source !== 'capability').map((i) => i.label);
    expect(logic).toEqual([
      'Esperar',
      'Repetir',
      'Ramas en paralelo / Unir',
      'Subflujo',
      'Switch (varias condiciones)',
      'Fin',
    ]);
    expect(findLibraryItem(library, LOGIC_SWITCH_ID)?.source).toBe('switch');
  });

  it('QUI-1252: «Disparadores» is the first category and lists real trigger nodes (no note), grouped by area', () => {
    expect(library.categories[0].key).toBe('triggers');
    expect(library.categories[0].note).toBeUndefined();
    const triggers = library.items.filter((i) => i.category === 'triggers');
    expect(triggers.length).toBe(TRIGGER_ENTRIES.length);
    expect(triggers.every((i) => i.source === 'trigger' && i.id === `trigger:${i.ref}` && !!i.group)).toBeTrue();
    expect(findLibraryItem(library, 'trigger:event:whatsapp.message_received')).toEqual(
      jasmine.objectContaining({ label: 'Mensaje de WhatsApp recibido', group: 'WhatsApp', permission: null, planFeature: null }),
    );
    expect(findLibraryItem(library, 'trigger:manual')?.group).toBe('Generales');
    expect(libraryItemState(findLibraryItem(library, 'trigger:event:order.created')!, {
      hasPermission: () => false,
      aiNodesEnabled: false,
      planLocked: () => true,
    })).toEqual({ disabled: false, locked: false, reason: null });
  });

  it('QUI-1252: search finds the triggers by name, description or area', () => {
    const triggerIds = (query: string) =>
      buildLibrarySections(library, query, EMPTY_LIBRARY_PREFS)
        .find((s) => s.key === 'triggers')
        ?.items.map((i) => i.id) ?? [];
    expect(triggerIds('whatsapp')).toEqual(['trigger:event:whatsapp.message_received']);
    expect(triggerIds('venta pagada')).toEqual(['trigger:event:order.paid']);
    expect(triggerIds('ventas')).toEqual([
      'trigger:event:order.created',
      'trigger:event:order.paid',
      'trigger:event:order.status_changed',
    ]);
    expect(triggerIds('correo')).toContain('trigger:email');
    expect(triggerIds('stock bajo')).toEqual(['trigger:event:stock.low']);
  });
});

describe('node-library.utils · Agente de WhatsApp (QUI-1215)', () => {
  const section = () => buildLibrarySections(library, '', EMPTY_LIBRARY_PREFS).find((s) => s.key === 'whatsapp_agent');

  it('shows the category «Agente de WhatsApp» with «Responder con IA», handoff and end turn', () => {
    expect(library.categories.find((c) => c.key === 'whatsapp_agent')?.label).toBe('Agente de WhatsApp');
    expect(section()?.items.map((i) => i.id)).toEqual([
      'ai_agent',
      'cap:vendix.whatsapp.handoff',
      'cap:vendix.whatsapp.end_turn',
    ]);
    expect(findLibraryItem(library, 'ai_agent')?.label).toBe('Responder con IA');
    expect(findLibraryItem(library, 'cap:vendix.whatsapp.handoff')?.label).toBe('Pasar el chat a una persona');
    expect(findLibraryItem(library, 'cap:vendix.whatsapp.end_turn')?.label).toBe('Terminar el turno de la IA');
  });

  it('«Responder con IA» follows the plan switch «Nodos de IA en flujos» like the AI nodes', () => {
    const item = findLibraryItem(library, 'ai_agent') as LibraryItem;
    expect(item.aiNode).toBeTrue();
    expect(libraryItemState(item, { ...allowAll, aiNodesEnabled: false }).locked).toBeTrue();
  });

  it('never lists the read tools (node === false) as canvas nodes', () => {
    for (const key of [
      'vendix.catalog.search_products',
      'vendix.customer.orders_status',
      'vendix.customer.bookings_status',
      'vendix.customer.balance',
    ]) {
      expect(findLibraryItem(library, `cap:${key}`)).withContext(key).toBeNull();
    }
  });
});

describe('node-library.utils · search', () => {
  it('ignores case and accents', () => {
    expect(normalizeSearchText('  Facturación  ')).toBe('facturacion');
    const item = findLibraryItem(library, 'cap:vendix.expense.create') as LibraryItem;
    expect(libraryItemMatches(item, 'Contabilidad', 'GASTO')).toBeTrue();
    expect(libraryItemMatches(item, 'Contabilidad', 'contabilidád')).toBeTrue();
    expect(libraryItemMatches(item, 'Contabilidad', 'nómina')).toBeFalse();
    expect(libraryItemMatches(item, 'Contabilidad', 'contabilidad')).toBeTrue();
  });

  it('matches by name, by description or by category label, all words required', () => {
    const item = findLibraryItem(library, 'cap:vendix.expense.create') as LibraryItem;
    expect(libraryItemMatches(item, 'Contabilidad', 'crear gasto')).toBeTrue();
    expect(libraryItemMatches(item, 'Contabilidad', 'pendiente aprobación')).toBeTrue();
    expect(libraryItemMatches(item, 'Contabilidad', 'gasto zzz')).toBeFalse();
  });

  it('while searching shows only matching categories, flat-grouped, without recents or favorites', () => {
    const prefs: LibraryPrefs = { recents: ['cap:vendix.expense.create'], favorites: ['cap:vendix.expense.create'] };
    const sections = buildLibrarySections(library, 'gasto', prefs);
    expect(sections.some((s) => s.virtual)).toBeFalse();
    expect(sections.every((s) => s.items.length > 0)).toBeTrue();
    expect(sections.flatMap((s) => s.items).some((i) => i.id === 'cap:vendix.expense.create')).toBeTrue();
    expect(buildLibrarySections(library, 'zzzz-no-existe', prefs)).toEqual([]);
  });

  it('a category label query brings the whole category', () => {
    const sections = buildLibrarySections(library, 'contabilidad', EMPTY_LIBRARY_PREFS);
    expect(sections.map((s) => s.key)).toContain('accounting');
  });
});

describe('node-library.utils · sections', () => {
  it('without a query orders favorites, recents and then the categories, skipping the empty ones', () => {
    const prefs: LibraryPrefs = { recents: ['wait', 'ghost-id'], favorites: ['cap:vendix.order.create'] };
    const sections = buildLibrarySections(library, '', prefs);
    expect(sections.slice(0, 3).map((s) => s.key)).toEqual([LIBRARY_FAVORITES_KEY, LIBRARY_RECENT_KEY, 'triggers']);
    expect(sections[1].items.map((i) => i.id)).toEqual(['wait']);
    expect(sections.find((s) => s.key === 'steps')?.items.length).toBeGreaterThan(0);
    expect(sections.filter((s) => !s.virtual).every((s) => s.items.length > 0 || !!s.note)).toBeTrue();
  });

  it('hides «Favoritos» and «Recientes» when empty', () => {
    const keys = buildLibrarySections(library, '', EMPTY_LIBRARY_PREFS).map((s) => s.key);
    expect(keys).not.toContain(LIBRARY_FAVORITES_KEY);
    expect(keys).not.toContain(LIBRARY_RECENT_KEY);
  });
});

describe('node-library.utils · disabled reasons', () => {
  const sell = findLibraryItem(library, 'cap:vendix.order.create') as LibraryItem;
  const llm = findLibraryItem(library, 'ai:draft') as LibraryItem;

  it('is usable with the permission, or for an owner via hasPermission', () => {
    expect(libraryItemState(sell, allowAll)).toEqual({ disabled: false, locked: false, reason: null });
  });

  it('without the permission it is disabled and names the missing permission in readable Spanish', () => {
    const state = libraryItemState(sell, { ...allowAll, hasPermission: () => false });
    expect(state.disabled).toBeTrue();
    expect(state.reason).toBe('Te falta el permiso «Crear órdenes de venta».');
  });

  it('an AI node without the plan switch is locked (click opens the paywall), not disabled', () => {
    const state = libraryItemState(llm, { ...allowAll, aiNodesEnabled: false });
    expect(state.disabled).toBeFalse();
    expect(state.locked).toBeTrue();
    expect(state.reason).toContain('Requiere el plan');
  });

  it('a node whose plan feature is locked is locked with the plan reason', () => {
    const item: LibraryItem = { ...sell, permission: null, planFeature: 'auto_accounting' };
    const state = libraryItemState(item, { ...allowAll, planLocked: (f) => f === 'auto_accounting' });
    expect(state).toEqual({ disabled: false, locked: true, reason: 'Requiere un plan que incluya esta función.' });
  });
});

describe('node-library.utils · recents and favorites', () => {
  it('keeps the last 6 inserted, newest first, without repeats', () => {
    let prefs = EMPTY_LIBRARY_PREFS;
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) prefs = recordRecent(prefs, id);
    expect(prefs.recents).toEqual(['g', 'f', 'e', 'd', 'c', 'b']);
    expect(prefs.recents.length).toBe(LIBRARY_RECENTS_MAX);
    expect(recordRecent(prefs, 'd').recents).toEqual(['d', 'g', 'f', 'e', 'c', 'b']);
  });

  it('toggles favorites and bounds them', () => {
    let prefs = toggleFavorite(EMPTY_LIBRARY_PREFS, 'x');
    expect(prefs.favorites).toEqual(['x']);
    expect(toggleFavorite(prefs, 'x').favorites).toEqual([]);
    for (let i = 0; i < LIBRARY_FAVORITES_MAX + 5; i++) prefs = toggleFavorite(prefs, `n${i}`);
    expect(prefs.favorites.length).toBe(LIBRARY_FAVORITES_MAX);
  });

  it('persists per user and store under vendix.workflows.library.<storeId>.<userId>', () => {
    const key = libraryStorageKey(5, 9);
    expect(key).toBe('vendix.workflows.library.5.9');
    const storage = memoryStorage();
    writeLibraryPrefs(storage, key, { recents: ['wait'], favorites: ['form'] });
    expect(readLibraryPrefs(storage, key)).toEqual({ recents: ['wait'], favorites: ['form'] });
    expect(readLibraryPrefs(storage, libraryStorageKey(5, 10))).toEqual(EMPTY_LIBRARY_PREFS);
  });

  it('tolerates a corrupt value, junk ids, a missing storage and a storage that throws', () => {
    const key = libraryStorageKey(1, 1);
    expect(readLibraryPrefs(memoryStorage({ [key]: '{not json' }), key)).toEqual(EMPTY_LIBRARY_PREFS);
    const junk = memoryStorage({ [key]: JSON.stringify({ recents: ['a', 3, null, 'a'], favorites: 'x' }) });
    expect(readLibraryPrefs(junk, key)).toEqual({ recents: ['a'], favorites: [] });
    expect(readLibraryPrefs(null, key)).toEqual(EMPTY_LIBRARY_PREFS);
    const broken: LibraryStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(readLibraryPrefs(broken, key)).toEqual(EMPTY_LIBRARY_PREFS);
    expect(() => writeLibraryPrefs(broken, key, EMPTY_LIBRARY_PREFS)).not.toThrow();
  });

  it('reads at most the bound even if the stored list is longer', () => {
    const key = libraryStorageKey(1, 1);
    const long = Array.from({ length: 20 }, (_, i) => `i${i}`);
    const storage = memoryStorage({ [key]: JSON.stringify({ recents: long, favorites: [] }) });
    expect(readLibraryPrefs(storage, key).recents.length).toBe(LIBRARY_RECENTS_MAX);
  });
});

describe('node-library.utils · permission labels (QUI-1225 · H6)', () => {
  it('names the permissions of the catalog nodes in Spanish, never as the technical key', () => {
    expect(permissionLabel('store:orders:create')).toBe('Crear órdenes de venta');
    expect(permissionLabel('store:accounts_receivable:payment')).toBe('Cobrar cartera');
    const keys = new Set(library.items.map((i) => i.permission).filter((p): p is string => !!p));
    for (const key of keys) {
      expect(permissionLabel(key)).not.toContain(':');
    }
  });

  it('derives a readable label for an unknown key', () => {
    expect(permissionLabel('store:whatsapp_agents:manage')).toBe('Administrar (whatsapp agents)');
    expect(permissionLabel('store:loyalty:redeem')).toBe('Loyalty redeem');
  });
});

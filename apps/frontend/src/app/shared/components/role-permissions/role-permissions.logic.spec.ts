import { PERMISSION_CATALOG } from '../../constants/permission-catalog/permission-catalog';
import { PERMISSION_MODULES } from '../../constants/permission-catalog/permission-modules';
import { RECOMMENDED_PANEL_ORDER } from '../../constants/panel-order';
import {
  type PermissionCard,
  type RolePermissionItem,
  applyShortcut,
  buildPermissionCards,
  filterThemes,
  leftOutOfView,
  levelOf,
  permissionChanges,
  searchTerms,
} from './role-permissions.logic';

const ITEMS: RolePermissionItem[] = [...PERMISSION_CATALOG.keys()].map((name, index) => ({
  id: index + 1,
  name,
}));

const search = (cards: PermissionCard[], query: string): string[] =>
  cards.flatMap((card) =>
    filterThemes(card, searchTerms(query), () => true).flatMap(({ rows }) =>
      rows.map(({ label }) => label),
    ),
  );

describe('permisos de un rol por módulo (QUI-1393)', () => {
  const cards = buildPermissionCards(ITEMS);
  const card = (key: string) => cards.find((found) => found.key === key)!;

  it('muestra cada permiso una sola vez y sin «Otros» cuando todos están clasificados', () => {
    const ids = cards.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect([...ids].sort((a, b) => a - b)).toEqual(ITEMS.map(({ id }) => id));
    expect(card('other')).toBeUndefined();
    expect(cards.slice(0, 2).map(({ label }) => label)).toEqual(['Punto de Venta', 'Órdenes']);
  });

  it('las tarjetas siguen el orden recomendado del menú (T99)', () => {
    const menu = RECOMMENDED_PANEL_ORDER.map(({ key }) => key);
    const shown = PERMISSION_MODULES.map(({ key }) => key as string).filter((key) => menu.includes(key));
    expect(shown).toEqual(menu.filter((key) => shown.includes(key)));
  });

  it('uno desconocido sale en «Otros» con su descripción, delicado y nunca «solo ver»', () => {
    const [other] = buildPermissionCards([
      { id: 9, name: 'store:nuevo:read', description: 'Ver algo nuevo' },
      { id: 10, name: 'store:raro:read' },
    ]);
    expect(other.label).toBe('Otros');
    expect(other.rows.map(({ label }) => label)).toEqual(['Ver algo nuevo', 'store:raro:read']);
    expect(other.rows.every(({ viewOnly, sensitive }) => !viewOnly && sensitive)).toBe(true);
    expect(applyShortcut(other.rows, 'view', new Set()).size).toBe(0);
  });

  it('los atajos dejan cada nivel, sin tocar permisos de otras tarjetas ni los ocultos', () => {
    const { rows } = card('orders');
    const outside = [card('pos').rows[0].id, 99999];
    for (const level of ['view', 'all', 'none'] as const) {
      const next = applyShortcut(rows, level, new Set([rows[0].id, ...outside]));
      expect(levelOf(rows, next)).toBe(level);
      expect(outside.every((id) => next.has(id))).toBe(true);
    }
    const view = applyShortcut(rows, 'view', new Set());
    expect(rows.filter(({ id }) => view.has(id)).every(({ viewOnly }) => viewOnly)).toBe(true);
    const act = rows.find(({ viewOnly }) => !viewOnly)!;
    expect(levelOf(rows, new Set([...view, act.id]))).toBe('custom');
  });

  it('«Solo ver» enciende las listas principales y dice cuáles «Ver…» deja por fuera', () => {
    const idOf = (name: string) => ITEMS.find((item) => item.name === name)!.id;
    const viewOf = (key: string) => applyShortcut(card(key).rows, 'view', new Set());
    expect(viewOf('orders').has(idOf('store:orders:read'))).toBe(true);
    expect(viewOf('products').has(idOf('store:products:read'))).toBe(true);
    expect(viewOf('reports').has(idOf('store:analytics:read'))).toBe(true);
    expect(viewOf('finance').has(idOf('invoicing:read'))).toBe(true);
    expect(leftOutOfView(card('customers').rows).map(({ label }) => label)).toEqual([
      'Ver clientes y atender la fila',
      'Ver la bandeja y marcar mensajes como leídos',
    ]);
    expect(leftOutOfView(card('products').rows)).toEqual([]);
  });

  it('un permiso bloqueado no cambia con ningún atajo', () => {
    const { rows } = buildPermissionCards([
      { id: 1, name: 'store:payments:view' },
      { id: 2, name: 'store:orders:order_flow:create', locked: true },
    ])[0];
    expect([...applyShortcut(rows, 'none', new Set([1, 2]))]).toEqual([2]);
    expect([...applyShortcut(rows, 'all', new Set())]).toEqual([1]);
  });

  it('busca con palabras comunes, sin tildes y en plural', () => {
    const refunds = search(cards, 'devolver');
    expect(refunds).toContain('Cobrar, entregar, cancelar órdenes y devolver dinero');
    expect(refunds).toContain('Crear devoluciones de productos');
    expect(search(cards, 'ORDENES')).toContain('Cobrar, entregar, cancelar órdenes y devolver dinero');
    for (const query of ['cobrar', 'precios', 'devolución', 'cancelar órdenes', 'devolver el dinero'])
      expect(search(cards, query).length).withContext(query).toBeGreaterThan(0);
    expect(search(cards, 'zzz')).toEqual([]);
  });

  it('aprobar transferencias sale entre los delicados y ver las cajas dice que incluye el resumen', () => {
    const rows = cards.flatMap((card) => card.rows);
    const sensitive = rows.filter((row) => row.sensitive).map(({ label }) => label);
    expect(sensitive).toContain('Aprobar, despachar, recibir o cancelar transferencias');
    expect(rows.map(({ label }) => label)).toContain('Ver y descargar cajas y turnos, con su resumen de IA');
  });

  it('solo manda lo que cambió', () => {
    expect(permissionChanges(new Set([1, 2]), new Set([2, 3]))).toEqual({
      toAdd: [3],
      toRemove: [1],
    });
    expect(permissionChanges(new Set([1, 2]), new Set([2, 1]))).toEqual({
      toAdd: [],
      toRemove: [],
    });
  });
});

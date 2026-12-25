import { readFileSync } from 'fs';
import { join } from 'path';
import { RECOMMENDED_PANEL_ORDER } from './panel-order';

const REPO_ROOT = join(__dirname, '../../../../..');

describe('panel-order (QUI-1392)', () => {
  it('las copias de backend y frontend son idénticas', () => {
    const [backend, frontend] = [
      'apps/backend/src/common/access/panel-order.ts',
      'apps/frontend/src/app/shared/constants/panel-order.ts',
    ].map((path) => readFileSync(join(REPO_ROOT, path)));
    expect(frontend.equals(backend)).toBe(true);
  });

  it('no repite módulos ni submódulos dentro de un módulo', () => {
    const keys = RECOMMENDED_PANEL_ORDER.map((node) => node.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { children = [] } of RECOMMENDED_PANEL_ORDER) {
      expect(new Set(children).size).toBe(children.length);
    }
  });

  it('sigue el orden acordado, con los módulos de industria después de Órdenes', () => {
    expect(RECOMMENDED_PANEL_ORDER.map((node) => node.key)).toEqual([
      'dashboard',
      'pos',
      'orders',
      'restaurant_ops',
      'manufacturing',
      'memberships',
      'hospitality',
      'products',
      'customers',
      'inventory',
      'dispatch',
      'ecommerce',
      'marketing',
      'finance',
      'reports',
      'analytics',
      'documents',
      'flows',
      'help',
      'settings',
    ]);
  });
});

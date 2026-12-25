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

  it('sigue el orden que fijó Rafael (T99), con los módulos de industria después de Marketing', () => {
    expect(RECOMMENDED_PANEL_ORDER.map((node) => node.key)).toEqual([
      'dashboard',
      'pos',
      'orders',
      'products',
      'customers',
      'inventory',
      'dispatch',
      'finance',
      'ecommerce',
      'marketing',
      'memberships',
      'manufacturing',
      'hospitality',
      'restaurant_ops',
      'documents',
      'flows',
      'reports',
      'analytics',
      'help',
      'settings',
    ]);
  });
});

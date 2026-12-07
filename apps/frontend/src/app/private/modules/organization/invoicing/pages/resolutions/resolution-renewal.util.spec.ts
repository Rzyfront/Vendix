import type { OrgResolutionRow } from '../../services/org-invoicing.service';
import {
  renewalCandidates,
  renewalOptionLabel,
  renewalState,
  suggestedPredecessor,
} from './resolution-renewal.util';

const NOW = new Date('2026-12-06T12:00:00Z');

function row(overrides: Partial<OrgResolutionRow>): OrgResolutionRow {
  return {
    id: 1,
    resolution_number: '18764000001',
    prefix: 'FE',
    range_from: 1,
    range_to: 1000,
    current_number: 10,
    valid_from: '2026-01-01',
    valid_to: '2027-12-31',
    is_active: true,
    document_type: 'sales_invoice',
    establishment_store_ids: [3],
    establishments: [{ store_name: 'Centro' }],
    ...overrides,
  };
}

describe('resolution-renewal.util (QUI-1141)', () => {
  describe('renewalState', () => {
    it('detecta vencida, agotada, por vencer, casi agotada, inactiva y vigente', () => {
      expect(renewalState(row({ valid_to: '2026-11-30' }), NOW)).toBe('expired');
      expect(renewalState(row({ current_number: 1000 }), NOW)).toBe('exhausted');
      expect(renewalState(row({ valid_to: '2026-12-20' }), NOW)).toBe('expiring');
      expect(renewalState(row({ current_number: 950 }), NOW)).toBe('low_range');
      expect(renewalState(row({ is_active: false }), NOW)).toBe('inactive');
      expect(renewalState(row({}), NOW)).toBe('current');
    });
  });

  describe('suggestedPredecessor', () => {
    it('propone la resolución agotada del mismo tipo que tiene tiendas', () => {
      const old = row({ id: 1, current_number: 1000, establishment_store_ids: [3, 4] });
      const pos = row({ id: 2, document_type: 'pos_equivalent', current_number: 1000 });
      expect(suggestedPredecessor([pos, old], 'sales_invoice', NOW)?.id).toBe(1);
    });

    it('una resolución vigente nunca se propone sola (puede ser para otra tienda)', () => {
      expect(suggestedPredecessor([row({ id: 5 })], 'sales_invoice', NOW)).toBeNull();
    });

    it('con varias vigentes no adivina', () => {
      const rows = [row({ id: 1 }), row({ id: 2, establishment_store_ids: [4] })];
      expect(suggestedPredecessor(rows, 'sales_invoice', NOW)).toBeNull();
    });

    it('ignora resoluciones sin tiendas asignadas y otros tipos', () => {
      const rows = [
        row({ id: 1, establishment_store_ids: [], current_number: 1000 }),
        row({ id: 2, document_type: 'support_document' }),
      ];
      expect(suggestedPredecessor(rows, 'sales_invoice', NOW)).toBeNull();
    });
  });

  it('ordena primero las que necesitan renovación y, entre ellas, la más reciente', () => {
    const rows = [
      row({ id: 1 }),
      row({ id: 2, valid_to: '2026-12-10' }),
      row({ id: 3, valid_to: '2026-12-25' }),
    ];
    expect(renewalCandidates(rows, 'sales_invoice', NOW).map((r) => r.id)).toEqual([3, 2, 1]);
  });

  it('con historial propone la que se está renovando, no la más antigua', () => {
    const r2024 = row({ id: 1, valid_to: '2025-12-31', establishment_store_ids: [3] });
    const r2025 = row({
      id: 2,
      valid_to: '2027-06-30',
      current_number: 1000,
      establishment_store_ids: [3, 4],
    });
    const proposed = suggestedPredecessor([r2024, r2025], 'sales_invoice', NOW);
    expect(proposed?.id).toBe(2);
    expect(proposed?.establishment_store_ids).toEqual([3, 4]);
  });

  it('no propone una vencida cuyas tiendas ya renovó otra vigente (alta para otra tienda)', () => {
    const oldA = row({ id: 1, valid_to: '2026-06-30', establishment_store_ids: [3, 4] });
    const renewedB = row({ id: 2, valid_to: '2028-06-30', establishment_store_ids: [3, 4] });
    expect(suggestedPredecessor([oldA, renewedB], 'sales_invoice', NOW)).toBeNull();
  });

  it('propone la vencida si alguna de sus tiendas sigue sin resolución vigente', () => {
    const oldA = row({ id: 1, valid_to: '2026-06-30', establishment_store_ids: [3, 4] });
    const partialB = row({ id: 2, valid_to: '2028-06-30', establishment_store_ids: [3] });
    const otherType = row({ id: 3, document_type: 'pos', establishment_store_ids: [4] });
    expect(
      suggestedPredecessor([oldA, partialB, otherType], 'sales_invoice', NOW)?.id,
    ).toBe(1);
  });

  it('nunca propone una resolución archivada', () => {
    const archived = row({ id: 1, is_active: false, archived_at: '2026-10-01' });
    expect(suggestedPredecessor([archived], 'sales_invoice', NOW)).toBeNull();
    expect(renewalCandidates([archived], 'sales_invoice', NOW)).toEqual([]);
  });

  it('la etiqueta muestra prefijo, número, tiendas y estado, sin ids', () => {
    const label = renewalOptionLabel(
      row({ current_number: 1000, establishments: [{ store_name: 'Centro' }, { store_name: 'Norte' }] }),
      NOW,
    );
    expect(label).toBe('FE · 18764000001 — Centro, Norte — agotada');
  });
});

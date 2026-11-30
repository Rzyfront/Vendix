import {
  isRecipeLive,
  pickLiveRecipeForTarget,
  resolveProductionRecipeState,
} from './production-recipe-state.util';

describe('production-recipe-state.util', () => {
  describe('isRecipeLive', () => {
    it('returns true only when is_active=true and status is active (or omitted)', () => {
      expect(isRecipeLive({ is_active: true, status: 'active' })).toBe(true);
      expect(isRecipeLive({ is_active: true })).toBe(true);
      expect(isRecipeLive({ is_active: false, status: 'active' })).toBe(false);
      expect(isRecipeLive({ is_active: true, status: 'archived' })).toBe(false);
      expect(isRecipeLive({ is_active: true, status: 'draft' })).toBe(false);
      expect(isRecipeLive({ is_active: false, status: 'archived' })).toBe(false);
      expect(isRecipeLive(null)).toBe(false);
    });
  });

  describe('resolveProductionRecipeState', () => {
    it('returns missing when no recipes exist for the product', () => {
      expect(resolveProductionRecipeState([], 50, null)).toBe('missing');
      expect(resolveProductionRecipeState([], null, null)).toBe('missing');
    });

    it('returns ok for a coherent active base recipe', () => {
      expect(
        resolveProductionRecipeState(
          [{ id: 1, product_id: 50, product_variant_id: null, is_active: true, status: 'active' }],
          50,
          null,
        ),
      ).toBe('ok');
    });

    it('counts incoherent status=active with is_active=false as inactive (never ok)', () => {
      expect(
        resolveProductionRecipeState(
          [{ id: 1, product_id: 50, product_variant_id: null, is_active: false, status: 'active' }],
          50,
          null,
        ),
      ).toBe('inactive');
    });

    it('counts is_active=true with status=archived or draft as inactive', () => {
      expect(
        resolveProductionRecipeState(
          [{ id: 1, product_id: 50, product_variant_id: null, is_active: true, status: 'archived' }],
          50,
          null,
        ),
      ).toBe('inactive');
      expect(
        resolveProductionRecipeState(
          [{ id: 1, product_id: 50, product_variant_id: null, is_active: true, status: 'draft' }],
          50,
          null,
        ),
      ).toBe('inactive');
    });

    it('evaluates variant recipes independently without borrowing a sibling variant recipe', () => {
      const recipes = [
        { id: 1, product_id: 50, product_variant_id: 101, is_active: true, status: 'active' },
        { id: 2, product_id: 50, product_variant_id: 102, is_active: false, status: 'active' },
      ];
      expect(resolveProductionRecipeState(recipes, 50, 101)).toBe('ok');
      expect(resolveProductionRecipeState(recipes, 50, 102)).toBe('inactive');
      expect(resolveProductionRecipeState(recipes, 50, 103)).toBe('missing');
    });

    it('falls back to base recipe when a variant has no variant-specific recipe', () => {
      const recipes = [
        { id: 1, product_id: 50, product_variant_id: null, is_active: true, status: 'active' },
      ];
      expect(resolveProductionRecipeState(recipes, 50, 101)).toBe('ok');
    });
  });

  describe('pickLiveRecipeForTarget', () => {
    it('ignores incoherent recipes and prefers exact variant over base', () => {
      const recipes = [
        { id: 1, product_id: 50, product_variant_id: null, is_active: true, status: 'active' },
        { id: 2, product_id: 50, product_variant_id: 101, is_active: false, status: 'active' },
        { id: 3, product_id: 50, product_variant_id: 102, is_active: true, status: 'active' },
      ];
      expect(pickLiveRecipeForTarget(recipes, 50, 102)?.id).toBe(3);
      // Variant 101 has its own explicitly inactive recipe — never falls back to base.
      expect(pickLiveRecipeForTarget(recipes, 50, 101)).toBeUndefined();
      // Variant 103 has no own recipe — falls back to live base recipe.
      expect(pickLiveRecipeForTarget(recipes, 50, 103)?.id).toBe(1);
    });
  });
});

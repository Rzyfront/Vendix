import { DialogService } from '../components/dialog/dialog.service';
import {
  buildStoreSlugChangeConfirm,
  confirmStoreSlugChange,
  detectStoreSlugChange,
} from './store-slug-change-confirm';

/**
 * QUI-1149 — antes de cambiar el slug de la tienda se confirma con el impacto:
 * enlaces viejos, app instalada y QR impresos, y si hay redirección desde el
 * slug anterior.
 */
describe('store-slug-change-confirm (QUI-1149)', () => {
  describe('detectStoreSlugChange', () => {
    it('devuelve el cambio cuando el slug nuevo es distinto al guardado', () => {
      expect(detectStoreSlugChange('tienda-nueva', 'tienda-vieja')).toEqual({
        from: 'tienda-vieja',
        to: 'tienda-nueva',
      });
    });

    it('no hay nada que confirmar si el slug no cambió (ni con espacios)', () => {
      expect(detectStoreSlugChange('tienda-vieja', 'tienda-vieja')).toBeNull();
      expect(detectStoreSlugChange(' tienda-vieja ', 'tienda-vieja')).toBeNull();
    });

    it('no hay nada que confirmar sin slug nuevo o sin slug guardado', () => {
      expect(detectStoreSlugChange(undefined, 'tienda-vieja')).toBeNull();
      expect(detectStoreSlugChange('', 'tienda-vieja')).toBeNull();
      expect(detectStoreSlugChange('tienda-nueva', null)).toBeNull();
      expect(detectStoreSlugChange('tienda-nueva', '')).toBeNull();
    });
  });

  describe('buildStoreSlugChangeConfirm', () => {
    const data = buildStoreSlugChangeConfirm({
      from: 'tienda-vieja',
      to: 'tienda-nueva',
    });

    it('nombra el slug anterior y el nuevo', () => {
      expect(data.title).toBe('¿Cambiar el slug de la tienda?');
      expect(data.message).toContain('<strong>tienda-vieja</strong>');
      expect(data.message).toContain('<strong>tienda-nueva</strong>');
    });

    it('lista el impacto: enlaces viejos, app instalada y QR impresos', () => {
      expect(data.message).toContain('Enlaces viejos:');
      expect(data.message).toContain('deja de servir para iniciar sesión');
      expect(data.message).toContain('App instalada:');
      expect(data.message).toContain('QR impresos:');
    });

    it('dice que no hay redirección y recomienda reimprimir lo que lleve el slug anterior', () => {
      expect(data.message).toContain('No hay redirección desde el slug anterior');
      expect(data.message).toContain('vuelve a imprimirlo');
    });

    it('confirmar es una acción destacada y cancelar no cambia nada', () => {
      expect(data.confirmText).toBe('Cambiar slug');
      expect(data.cancelText).toBe('Cancelar');
      expect(data.confirmVariant).toBe('danger');
    });

    it('escapa el HTML de un slug heredado', () => {
      const unsafe = buildStoreSlugChangeConfirm({
        from: '<img src=x onerror=alert(1)>',
        to: 'tienda-nueva',
      });
      expect(unsafe.message).not.toContain('<img');
      expect(unsafe.message).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });
  });

  describe('confirmStoreSlugChange', () => {
    it('abre la confirmación con el impacto y devuelve la respuesta', async () => {
      const confirm = jasmine
        .createSpy('confirm')
        .and.returnValue(Promise.resolve(false));
      const dialog = { confirm } as unknown as DialogService;
      const change = { from: 'tienda-vieja', to: 'tienda-nueva' };

      const answer = await confirmStoreSlugChange(dialog, change);

      expect(answer).toBeFalse();
      expect(confirm).toHaveBeenCalledOnceWith(
        buildStoreSlugChangeConfirm(change),
        { size: 'md' },
      );
    });
  });
});

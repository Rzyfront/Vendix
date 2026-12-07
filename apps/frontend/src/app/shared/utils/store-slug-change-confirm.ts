import type {
  ConfirmData,
  DialogService,
} from '../components/dialog/dialog.service';
import { normalizeStoreSlug } from './store-slug.util';

/**
 * QUI-1149 — before a store slug changes, the owner confirms a dialog that
 * lists what stops working: old links, the installed app and printed QR codes.
 *
 * Vendix keeps no redirect from a previous slug (stores only persist the
 * current `slug`), so the dialog says so and recommends reprinting. If a
 * redirect is ever added, this is the single place to update the copy.
 */
export interface StoreSlugChange {
  from: string;
  to: string;
}

/**
 * The slug change to confirm, or `null` when there is nothing to confirm:
 * no new slug, no persisted slug, or the same slug (ignoring surrounding
 * spaces, same comparison as `isUnchangedStoreSlug`).
 */
export function detectStoreSlugChange(
  value: unknown,
  original: string | null | undefined,
): StoreSlugChange | null {
  const to = normalizeStoreSlug(value);
  const from = normalizeStoreSlug(original);
  if (!to || !from || to === from) return null;
  return { from, to };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Dialog copy: rendered with `innerHTML`, so both slugs are escaped. */
export function buildStoreSlugChangeConfirm(
  change: StoreSlugChange,
): ConfirmData {
  const from = `<strong>${escapeHtml(change.from)}</strong>`;
  const to = `<strong>${escapeHtml(change.to)}</strong>`;
  return {
    title: '¿Cambiar el slug de la tienda?',
    message: [
      `El slug pasará de ${from} a ${to}. Esto deja de funcionar con el slug anterior:`,
      '',
      `• <strong>Enlaces viejos:</strong> el slug ${from} deja de servir para iniciar sesión en la tienda y para los enlaces que ya compartiste.`,
      '• <strong>App instalada:</strong> quien instaló la app de la tienda debe volver a entrar con el slug nuevo.',
      '• <strong>QR impresos:</strong> los códigos QR que llevan el slug anterior dejan de abrir la tienda.',
      '',
      `No hay redirección desde el slug anterior. Si tienes impreso algo con ${from} (QR, volantes, menús), vuelve a imprimirlo con ${to}.`,
    ].join('<br>'),
    confirmText: 'Cambiar slug',
    cancelText: 'Cancelar',
    confirmVariant: 'danger',
  };
}

/** Opens the impact confirmation; resolves `true` only when accepted. */
export function confirmStoreSlugChange(
  dialog: DialogService,
  change: StoreSlugChange,
): Promise<boolean> {
  return dialog.confirm(buildStoreSlugChangeConfirm(change), { size: 'md' });
}

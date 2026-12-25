import type { ImportConfirmNotice } from '../../services/apply.api';

const STORAGE_KEY = 'vendix.imports.confirm-notices';

/**
 * The notices of «Cargar» come once, in its answer: this tab keeps them so
 * «Cargando» and «Listo» still say them after a reload.
 */
export function rememberConfirmNotices(publicId: string, notices: readonly ImportConfirmNotice[]): void {
  try {
    if (notices.length === 0) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ public_id: publicId, notices }));
  } catch {
    // Without storage the download of the original still says it was deleted.
  }
}

export function recallConfirmNotices(publicId: string): ImportConfirmNotice[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as {
      public_id?: unknown;
      notices?: unknown;
    } | null;
    if (saved?.public_id !== publicId || !Array.isArray(saved.notices)) return [];
    return (saved.notices as Partial<ImportConfirmNotice>[]).filter(
      (notice): notice is ImportConfirmNotice => typeof notice?.code === 'string' && typeof notice.message === 'string',
    );
  } catch {
    return [];
  }
}

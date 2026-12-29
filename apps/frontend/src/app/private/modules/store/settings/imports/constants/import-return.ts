import type { Params, UrlTree } from '@angular/router';

/** Absolute base path of «Importación inteligente» (ODD §14.2). */
export const IMPORTS_BASE_ROUTE = '/admin/settings/imports';

/** History route: where «Volver» goes without a valid return. */
export const IMPORTS_HISTORY_ROUTE = `${IMPORTS_BASE_ROUTE}/history`;

/** «Datos del sistema anterior» (ODD §18.5). */
export const IMPORTS_ARCHIVE_ROUTE = `${IMPORTS_BASE_ROUTE}/archive`;

/**
 * Back arrow of «Historial» without a valid return: the settings page the
 * importer hangs from (the F0 shell used the same route), so the arrow never
 * points at the page the person is already on.
 */
export const IMPORTS_SETTINGS_ROUTE = '/admin/settings/general';

/**
 * `?return=` of the importer (ODD §2.4 and §14.2): the list the person came
 * from, so the back arrow and «Volver a <módulo>» take them back to it as they
 * left it.
 *
 * Only the path and the query params of this list travel. Free text (`search`
 * and any other param) never does: it can carry personal data and would be
 * stored in the importer context on the server.
 */
export const IMPORT_RETURN_QUERY_ALLOWLIST: readonly string[] = ['status', 'type', 'tab', 'page'];

/** Only panel routes; the rest falls back to the importer history. */
export const IMPORT_RETURN_PREFIX = '/admin/';

const IMPORT_RETURN_MAX_LENGTH = 512;

/** Back route already split for `router.navigate` (never a raw string). */
export interface ImportReturnTarget {
  route: string;
  queryParams: Params;
}

/**
 * A valid return starts with `/admin/`, has no `//` nor `\` (protocol-relative
 * or backslash tricks), no scheme, no control characters and is short. Anything
 * else (`//evil.com`, `https://evil.com`, `javascript:alert(1)`) is discarded.
 */
export function isValidImportReturn(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.length > IMPORT_RETURN_MAX_LENGTH) return false;
  if (!value.startsWith(IMPORT_RETURN_PREFIX)) return false;
  if (value.includes('//') || value.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const path = value.split(/[?#]/, 1)[0];
  return !path.includes(':');
}

/** Keeps only the allowed query params, as plain strings. */
export function pickImportReturnParams(params: Params): Params {
  const picked: Params = {};
  for (const key of IMPORT_RETURN_QUERY_ALLOWLIST) {
    const value: unknown = params[key];
    if (typeof value === 'string' && value.length > 0) picked[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) picked[key] = String(value);
  }
  return picked;
}

const primaryPath = (tree: UrlTree, encode = false): string => {
  const segments = tree.root.children['primary']?.segments ?? [];
  return '/' + segments.map((segment) => (encode ? encodeURIComponent(segment.path) : segment.path)).join('/');
};

/**
 * Builds the `return` value from the current list URL (already parsed with
 * `router.parseUrl`): its path plus only the allowed query params. `null` when
 * the result is not a valid panel route.
 */
export function buildImportReturn(tree: UrlTree): string | null {
  // Encoded again: a segment with `?` or `#` must not split the value.
  const path = primaryPath(tree, true);
  const params = pickImportReturnParams(tree.queryParams);
  const query = new URLSearchParams(params as Record<string, string>).toString();
  const value = query ? `${path}?${query}` : path;
  return isValidImportReturn(value) ? value : null;
}

/**
 * Splits a valid return into route and query params (the shell passes them to
 * `app-sticky-header` as `backRoute` / `backQueryParams`, because a `?` inside
 * `[routerLink]` would be encoded). `null` when the value is not valid.
 */
export function parseImportReturn(
  value: unknown,
  parseUrl: (url: string) => UrlTree,
): ImportReturnTarget | null {
  if (!isValidImportReturn(value)) return null;
  let tree: UrlTree;
  try {
    tree = parseUrl(value);
  } catch {
    return null;
  }
  const route = primaryPath(tree);
  if (!isValidImportReturn(route)) return null;
  return { route, queryParams: pickImportReturnParams(tree.queryParams) };
}

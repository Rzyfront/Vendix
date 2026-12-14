import { IMPORT_TARGET_PERMISSIONS, importCanLoad } from '../../contracts/imports-contract';

/**
 * Where «Llevar al asistente» goes (u3-16, §5.3 «Entrega sin escritura»,
 * §14.4 «Barra fija»). Pure: no I/O, so the run view can use it.
 *
 * Routes are the real ones of `store_admin.routes.ts`: POP is a child of
 * `inventory` and dispatch notes a child of `orders` (the ODD named
 * `/admin/inventory/dispatch-notes`, which does not exist).
 */
export const DOCUMENT_LINES_ASSISTANT_ROUTES = {
  purchase_orders: '/admin/inventory/pop',
  dispatch_notes: '/admin/orders/dispatch-notes',
} as const;

export type DocumentLinesAssistant = keyof typeof DOCUMENT_LINES_ASSISTANT_ROUTES;

const [PO_CREATE, DISPATCH_CREATE] = IMPORT_TARGET_PERMISSIONS.document_lines.load_any_of!.map((list) => list[0]);

/** `store:imports:use` aside, may `permissions` take document lines (POP or Remisiones, §5.5)? */
export function canTakeDocumentLines(permissions: readonly string[]): boolean {
  return importCanLoad('document_lines', 'document_lines', permissions);
}

/** Path of `import_runs.context.return` (the list the person came from), if any. */
function returnPath(context: unknown): string | null {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  const value = (context as Record<string, unknown>).return;
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  return value.split(/[?#]/)[0];
}

/**
 * The assistant of the run: the module the person came from when they may
 * create there (Remisiones, by `context.return`), else POP, else Remisiones.
 * `null` when they can create neither document.
 */
export function documentLinesAssistant(
  context: unknown,
  permissions: readonly string[],
  isSuperAdmin = false,
): DocumentLinesAssistant | null {
  const canPo = isSuperAdmin || permissions.includes(PO_CREATE);
  const canDispatch = isSuperAdmin || permissions.includes(DISPATCH_CREATE);
  const from = returnPath(context);
  if (canDispatch && from?.startsWith(DOCUMENT_LINES_ASSISTANT_ROUTES.dispatch_notes)) return 'dispatch_notes';
  if (canPo) return 'purchase_orders';
  return canDispatch ? 'dispatch_notes' : null;
}

/** `?import_run=<public_id>&table=<table_id>` on the assistant's list. */
export function documentLinesHandoffUrl(
  assistant: DocumentLinesAssistant,
  publicId: string,
  tableId: string,
): string {
  const query = new URLSearchParams({ import_run: publicId, table: tableId });
  return `${DOCUMENT_LINES_ASSISTANT_ROUTES[assistant]}?${query.toString()}`;
}

/**
 * `tables[].delivery` and `handoff_url` of `ImportRunView` for a table of
 * document lines; `{}` for any other target. The URL is only for the author
 * who may create the document (the hand-off endpoints are author-only).
 */
export function documentLinesDeliveryView(
  table: { table_id: string; target: string | null },
  run: { public_id: string; context: unknown },
  viewer: { is_author: boolean; permissions: readonly string[]; is_super_admin?: boolean },
): { delivery?: 'assistant'; handoff_url?: string } {
  if (table.target !== 'document_lines') return {};
  const assistant = viewer.is_author
    ? documentLinesAssistant(run.context, viewer.permissions, !!viewer.is_super_admin)
    : null;
  return {
    delivery: 'assistant',
    ...(assistant ? { handoff_url: documentLinesHandoffUrl(assistant, run.public_id, table.table_id) } : {}),
  };
}

import type {
  ImportRevertNode,
  ImportRevertPreview,
  ImportRevertRecords,
  RevertBlockReason,
} from '../../../../../../../shared/constants/imports-contract';

/** Data for the specs of «Deshacer». Only spec files import it; it never reaches a bundle. */
export const importRevertPreviewFixture = (patch: Partial<ImportRevertPreview> = {}): ImportRevertPreview => ({
  to_revert: 398,
  blocked: [],
  blocked_total: 0,
  already_reverted: 0,
  dragged: [],
  soft_dependencies: [],
  missing_permissions: [],
  unavailable: 0,
  unavailable_by_module: [],
  unrecognised: 0,
  notices: [],
  ...patch,
});

/** What the server says of one module, in records. */
export const importRevertRecordsFixture = (
  target: ImportRevertNode,
  patch: Partial<ImportRevertRecords> = {},
): ImportRevertRecords => ({ target, reverted: 0, blocked: 0, approval: 0, failed: 0, gone: 0, with_stock: 0, ...patch });

export const importRevertBlockedFixture = (
  count: number,
  revert_reason: RevertBlockReason = 'used_downstream',
): ImportRevertPreview['blocked'] =>
  Array.from({ length: count }, (_, index) => ({
    file_name: 'productos_siigo.xlsx',
    locator: `Hoja1, fila ${index + 2}`,
    label: `Camisa ${index + 1}`,
    revert_reason,
  }));

import { BULK_SELECTION_STATE_OPTIONS } from './bulk-selection-panel.component';

/**
 * QUI-1097 — «Archivado» = eliminado.
 *
 * Como dueño de tienda en Productos → Edición masiva, quiero que el filtro «Estado» del panel
 * de selección solo ofrezca Todos, Activo e Inactivo, para no ver ni seleccionar productos
 * eliminados.
 */
describe('BulkSelectionPanelComponent · Archivado = eliminado (QUI-1097)', () => {
  it('the state filter never offers Archivado', () => {
    expect(BULK_SELECTION_STATE_OPTIONS.map((o) => o.value)).toEqual([
      '',
      'active',
      'inactive',
    ]);
    expect(BULK_SELECTION_STATE_OPTIONS.map((o) => o.label)).toEqual([
      'Todos los estados',
      'Activo',
      'Inactivo',
    ]);
  });
});

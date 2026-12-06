import { ProductCreatePageComponent } from './product-create-page.component';

/**
 * QUI-1097 — Como dueño de tienda en Productos → Editar producto, quiero que el selector de
 * estado no ofrezca «Archivado», para que archivar solo se haga con el botón Archivar (baja de
 * inventario, revisión de reservas y auditoría). Un producto ya archivado se sigue mostrando
 * como archivado.
 */
interface StateOptionsFlow {
  stateButtonOptionsFor(currentState: string | null | undefined): { value: string; label: string }[];
}

describe('ProductCreatePageComponent · opciones del selector de estado (QUI-1097)', () => {
  const page = Object.create(ProductCreatePageComponent.prototype) as StateOptionsFlow;
  const values = (state: string | null | undefined) =>
    page.stateButtonOptionsFor(state).map((o) => o.value);

  it('offers only active and inactive when creating a product', () => {
    expect(values(null)).toEqual(['active', 'inactive']);
  });

  it('offers only active and inactive when editing an active or inactive product', () => {
    expect(values('active')).toEqual(['active', 'inactive']);
    expect(values('inactive')).toEqual(['active', 'inactive']);
  });

  it('keeps showing an already archived product as archived', () => {
    expect(values('archived')).toEqual(['active', 'inactive', 'archived']);
  });
});

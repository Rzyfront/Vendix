import { ComponentFixture, TestBed } from '@angular/core/testing';
import { InventoryMovement, MovementType } from '../../../interfaces';
import { MovementListComponent } from './movement-list.component';

const movement = (
  movement_type: MovementType,
  from_location_id?: number,
  to_location_id?: number,
): InventoryMovement => ({
  id: 1,
  organization_id: 1,
  product_id: 10,
  from_location_id,
  to_location_id,
  movement_type,
  quantity: 20,
});

describe('MovementListComponent movement direction display', () => {
  let fixture: ComponentFixture<MovementListComponent>;
  let component: MovementListComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MovementListComponent],
    })
      .overrideComponent(MovementListComponent, { set: { template: '' } })
      .compileComponents();

    fixture = TestBed.createComponent(MovementListComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('movements', []);
    fixture.detectChanges();
  });

  it('formats positive adjustments as inbound and negative adjustments as outbound', () => {
    expect(
      component.formatQuantity(20, movement('adjustment', undefined, 5)),
    ).toBe('+20');
    expect(
      component.quantityColor(movement('adjustment', undefined, 5)),
    ).toBe('var(--color-success)');

    expect(component.formatQuantity(20, movement('adjustment', 5))).toBe('-20');
    expect(component.quantityColor(movement('adjustment', 5))).toBe(
      'var(--color-error, #ef4444)',
    );
  });

  it('formats transfers as inbound and preserves the historical type fallback', () => {
    expect(component.formatQuantity(20, movement('transfer', 5, 7))).toBe('+20');
    expect(component.quantityColor(movement('transfer', 5, 7))).toBe(
      'var(--color-success)',
    );

    expect(
      component.formatQuantity(20, movement('stock_out', undefined, 5)),
    ).toBe('-20');
    expect(component.quantityColor(movement('stock_out', undefined, 5))).toBe(
      'var(--color-error, #ef4444)',
    );
  });

  it('keeps the no-item fallback as positive and success-colored', () => {
    expect(component.formatQuantity(20)).toBe('+20');
    expect(component.quantityColor()).toBe('var(--color-success)');
  });

  // Hallazgo demo 11-nov (T6): los consumos de receta salían como «consumption».
  it('traduce los tipos de la suite de restaurante y los consumos restan stock', () => {
    expect(component.getTypeLabel('consumption')).toBe('Consumo de insumos');
    expect(component.getTypeLabel('production')).toBe('Producción');
    expect(component.formatQuantity(3, movement('consumption'))).toBe('-3');
    expect(component.formatQuantity(3, movement('production'))).toBe('+3');
  });

  it('la tarjeta muestra el tipo de movimiento, no «[object Object]»', () => {
    const subtitle = component.cardConfig.subtitleTransform!;
    expect(subtitle(movement('stock_in'))).toBe('Entrada');
    expect(subtitle(movement('consumption'))).toBe('Consumo de insumos');
  });

  it('QUI-1367: la fila trae el número de orden y el motivo en palabras claras', () => {
    fixture.componentRef.setInput('movements', [
      {
        ...movement('return', undefined, 5),
        reason: 'REUSO-INSUMO: orden #1 ítem #2',
        origin: {
          type_label: 'Cancelación',
          reason_label: 'Producto cancelado, vuelve al inventario',
          order_number: 'POS-1',
        },
      },
      { ...movement('stock_in', undefined, 5), reason: 'Compra local' },
    ]);
    const [cancelled, plain] = component.rows();
    expect(cancelled.order_label).toBe('POS-1');
    expect(cancelled.reason_label).toBe('Producto cancelado, vuelve al inventario');
    expect(component.cardConfig.badgeTransform!(cancelled.badge_type)).toBe('Cancelación');
    expect(plain.reason_label).toBe('Compra local');

    const orderField = component.cardConfig.detailKeys!.find((f) => f.key === 'order_label')!;
    expect(orderField.show!(cancelled)).toBeTrue();
    expect(orderField.show!(plain)).toBeFalse();
  });
});

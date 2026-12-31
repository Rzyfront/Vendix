import { ManufacturingPlant } from '../../../interfaces';
import {
  createPlantPayload,
  managerName,
  plantFormError,
  plantFormValue,
  plantCountsLabel,
  plantProductIds,
  plantProductOptions,
  toId,
  toIds,
  updatePlantPayload,
} from './plant-form.util';

/** QUI-1013 — the "Nueva planta / Editar planta" form. */
describe('plant-form.util (QUI-1013)', () => {
  const saved: ManufacturingPlant = {
    id: 4,
    store_id: 1,
    name: 'Camisas',
    input_location_id: 11,
    output_location_id: 12,
    manager_user_id: 7,
    is_active: true,
  };

  it('starts empty for a new plant and with the saved values when editing', () => {
    expect(plantFormValue(null)).toEqual({
      name: '',
      code: '',
      input_location_id: null,
      output_location_id: null,
      manager_user_id: null,
      user_ids: [],
      product_ids: null,
    });
    expect(plantFormValue(saved)).toEqual({
      name: 'Camisas',
      code: '',
      input_location_id: 11,
      output_location_id: 12,
      manager_user_id: 7,
      user_ids: [],
      product_ids: null,
    });
  });

  it('asks for the name and both locations; the manager is optional', () => {
    const ok = { name: 'Pantalones', input_location_id: 11, output_location_id: '12', manager_user_id: '' };
    expect(plantFormError(ok)).toBeNull();
    expect(plantFormError({ ...ok, name: '   ' })).toBe('Escribe el nombre de la planta');
    expect(plantFormError({ ...ok, name: 'x'.repeat(101) })).toBe('El nombre admite hasta 100 caracteres');
    expect(plantFormError({ ...ok, input_location_id: null })).toBe('Elige la bodega de insumos');
    expect(plantFormError({ ...ok, output_location_id: '' })).toBe('Elige la bodega de producto terminado');
  });

  it('creates with numeric ids, a trimmed name and no manager when none is chosen', () => {
    expect(
      createPlantPayload({ name: ' Zapatos ', input_location_id: '11', output_location_id: 12, manager_user_id: '' }),
    ).toEqual({ name: 'Zapatos', input_location_id: 11, output_location_id: 12, manager_user_id: null });
  });

  it('an edit sends only what changed', () => {
    expect(updatePlantPayload(saved, plantFormValue(saved))).toEqual({});
    expect(
      updatePlantPayload(saved, { ...plantFormValue(saved), name: 'Camisas premium', output_location_id: '13' }),
    ).toEqual({ name: 'Camisas premium', output_location_id: 13 });
  });

  it('clearing the manager sends null; a new manager sends its id', () => {
    expect(updatePlantPayload(saved, { ...plantFormValue(saved), manager_user_id: '' })).toEqual({
      manager_user_id: null,
    });
    expect(updatePlantPayload(saved, { ...plantFormValue(saved), manager_user_id: '9' })).toEqual({
      manager_user_id: 9,
    });
  });

  it('reads ids from the selectors and rejects anything else', () => {
    expect(toId('5')).toBe(5);
    expect(toId(5)).toBe(5);
    expect(toId('')).toBeNull();
    expect(toId(null)).toBeNull();
    expect(toId('0')).toBeNull();
    expect(toId('1.5')).toBeNull();
  });

  it('shows the manager by name', () => {
    expect(managerName({ first_name: 'Ana', last_name: 'Ríos' })).toBe('Ana Ríos');
    expect(managerName({ first_name: 'Ana', last_name: null })).toBe('Ana');
    expect(managerName(null)).toBeNull();
    expect(managerName({ first_name: null, last_name: null })).toBeNull();
  });

  it('the card says what the plant makes and who works in it', () => {
    expect(plantCountsLabel(8, 3)).toBe('8 productos · 3 personas');
    expect(plantCountsLabel(1, 1)).toBe('1 producto · 1 persona');
    expect(plantCountsLabel(0, 0)).toBe('0 productos · todo el equipo');
  });

  describe('QUI-1532 — código y qué produce', () => {
    const products = [
      { id: 5, name: 'Pan', production_plant_id: 4 },
      { id: 6, name: 'Salsa', production_plant_id: 9 },
      { id: 7, name: 'Masa', production_plant_id: null },
    ];
    const base = { name: 'Zapatos', input_location_id: 11, output_location_id: 12, manager_user_id: '' };

    it('the code is optional, in upper case, and clearing it sends null', () => {
      expect(createPlantPayload({ ...base, code: ' pan ' }).code).toBe('PAN');
      expect('code' in createPlantPayload({ ...base, code: ' ' })).toBe(false);
      expect(plantFormError({ ...base, code: 'x'.repeat(21) })).toBe('El código admite hasta 20 caracteres');
      const coded = { ...saved, code: 'CAM' };
      expect(updatePlantPayload(coded, { ...plantFormValue(coded), code: 'cam' })).toEqual({});
      expect(updatePlantPayload(coded, { ...plantFormValue(coded), code: '' })).toEqual({ code: null });
    });

    it('starts with what the plant makes and says which plant makes the rest', () => {
      expect(plantProductIds(saved, products)).toEqual([5]);
      expect(plantProductIds(null, products)).toEqual([]);
      expect(plantProductOptions(4, products, [{ id: 4, name: 'Camisas' }, { id: 9, name: 'Cocina' }])).toEqual([
        { value: 5, label: 'Pan' },
        { value: 6, label: 'Salsa', description: 'Cocina' },
        { value: 7, label: 'Masa' },
      ]);
    });

    it('sends the products only when they changed; a list that did not load never empties the plant', () => {
      expect(createPlantPayload({ ...base, product_ids: ['7', 5] }).product_ids).toEqual([5, 7]);
      expect('product_ids' in createPlantPayload({ ...base, product_ids: [] })).toBe(false);
      const value = plantFormValue(saved);
      expect(updatePlantPayload(saved, value, [5])).toEqual({});
      expect(updatePlantPayload(saved, { ...value, product_ids: ['5'] }, [5])).toEqual({});
      expect(updatePlantPayload(saved, { ...value, product_ids: [5, 6] }, [5])).toEqual({ product_ids: [5, 6] });
      expect(updatePlantPayload(saved, { ...value, product_ids: [] }, [5])).toEqual({ product_ids: [] });
    });
  });

  describe('QUI-1013 fase 2 — personas con acceso', () => {
    const withUsers: ManufacturingPlant = {
      ...saved,
      users: [
        { id: 9, first_name: 'Ana', last_name: 'Ruiz' },
        { id: 3, first_name: 'Luis', last_name: null },
      ],
      user_count: 2,
    };

    it('edits with the current people and sends user_ids only when the set changes', () => {
      expect(plantFormValue(withUsers).user_ids).toEqual([9, 3]);
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: ['3', 9] })).toEqual({});
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: [3] })).toEqual({
        user_ids: [3],
      });
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: [] })).toEqual({
        user_ids: [],
      });
    });

    it('creates with the chosen people; without people sends no user_ids', () => {
      const base = { name: 'Zapatos', input_location_id: 11, output_location_id: 12, manager_user_id: '' };
      expect(createPlantPayload({ ...base, user_ids: ['5', 2, 5] })).toEqual({
        name: 'Zapatos',
        input_location_id: 11,
        output_location_id: 12,
        manager_user_id: null,
        user_ids: [2, 5],
      });
      expect('user_ids' in createPlantPayload({ ...base, user_ids: [] })).toBe(false);
      expect(toIds(['x', 0, '4'])).toEqual([4]);
    });
  });
});

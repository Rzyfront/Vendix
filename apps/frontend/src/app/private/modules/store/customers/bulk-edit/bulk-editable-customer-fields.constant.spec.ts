import {
  BULK_CUSTOMER_EDITABLE_FIELDS,
  EMPTY_OPTION_VALUE,
  findBulkCustomerField,
  getBulkCustomerGroups,
  NO_OWNER_VALUE,
  NO_PRICE_TIER_VALUE,
} from './bulk-editable-customer-fields.constant';
import {
  buildChangesForm,
  coerceCustomerFieldValue,
} from './customers-bulk-edit-page.component';
import type { BulkEditableCustomerChanges } from './bulk-edit-customers.interface';

/**
 * El registro de campos es el espejo del contrato del backend. Si el espejo se
 * desvía, el `ValidationPipe` devuelve 400 para el lote ENTERO, así que estas
 * pruebas vigilan las dos formas de desviarse: un campo del contrato sin
 * entrada en el registro, y un valor que se envía cuando no debería.
 */
describe('bulk-editable-customer-fields registry', () => {
  const contractKeys: Array<keyof BulkEditableCustomerChanges> = [
    'first_name',
    'last_name',
    'legal_name',
    'phone',
    'person_type',
    'tax_regime',
    'is_withholding_agent',
    'ciiu_code',
    'fiscal_responsibilities',
    'price_tier_id',
    'tag_action',
    'segment_action',
    'source',
    'owner_user_id',
    'state',
    'consent_action',
  ];

  it('todo campo del contrato tiene exactamente una entrada en el registro', () => {
    const registryKeys = BULK_CUSTOMER_EDITABLE_FIELDS.map(
      (field) => field.key as string,
    );
    expect([...registryKeys].sort()).toEqual([...contractKeys].sort());
    expect(new Set(registryKeys).size).toBe(registryKeys.length);
  });

  it('los grupos cubren todos los campos y no repiten ninguno', () => {
    const grouped = getBulkCustomerGroups().flatMap((group) =>
      group.fields.map((field) => field.key as string),
    );
    expect([...grouped].sort()).toEqual([...contractKeys].sort());
  });

  it('el formulario crea un control por campo del contrato', () => {
    const form = buildChangesForm();
    for (const key of contractKeys) {
      expect(form.get(key as string)).toBeTruthy();
    }
  });
});

describe('coerceCustomerFieldValue', () => {
  const field = (key: string) => {
    const found = findBulkCustomerField(key);
    if (!found) throw new Error(`Campo sin registro: ${key}`);
    return found;
  };

  it('un texto en blanco no cambia nada; solo «Borrar en todos» limpia (QUI-1411)', () => {
    expect(coerceCustomerFieldValue(field('legal_name'), '   ')).toBeUndefined();
    expect(coerceCustomerFieldValue(field('phone'), '')).toBeUndefined();
    expect(coerceCustomerFieldValue(field('phone'), null)).toBeUndefined();
    expect(
      coerceCustomerFieldValue(field('phone'), EMPTY_OPTION_VALUE),
    ).toBeNull();
    expect(
      coerceCustomerFieldValue(field('first_name'), EMPTY_OPTION_VALUE),
    ).toBe('');
  });

  it('el texto se recorta antes de viajar', () => {
    expect(coerceCustomerFieldValue(field('first_name'), '  Ana ')).toBe('Ana');
  });

  it('un selector sin elegir no cambia nada; solo «Sin definir» borra (QUI-1411)', () => {
    expect(coerceCustomerFieldValue(field('tax_regime'), '')).toBeUndefined();
    expect(coerceCustomerFieldValue(field('state'), null)).toBeUndefined();
    expect(
      coerceCustomerFieldValue(field('source'), EMPTY_OPTION_VALUE),
    ).toBeNull();
    expect(
      coerceCustomerFieldValue(field('person_type'), EMPTY_OPTION_VALUE),
    ).toBeNull();
    expect(coerceCustomerFieldValue(field('person_type'), 'JURIDICA')).toBe(
      'JURIDICA',
    );
  });

  it('la tarifa traduce la sentinela «Sin tarifa» a null y el vacío a undefined', () => {
    expect(coerceCustomerFieldValue(field('price_tier_id'), null)).toBeUndefined();
    expect(coerceCustomerFieldValue(field('price_tier_id'), '')).toBeUndefined();
    expect(
      coerceCustomerFieldValue(field('price_tier_id'), NO_PRICE_TIER_VALUE),
    ).toBeNull();
    expect(coerceCustomerFieldValue(field('price_tier_id'), 7)).toBe(7);
  });

  it('el responsable: sin elegir no viaja y «Sin asignar» lo quita', () => {
    expect(coerceCustomerFieldValue(field('owner_user_id'), null)).toBeUndefined();
    expect(
      coerceCustomerFieldValue(field('owner_user_id'), NO_OWNER_VALUE),
    ).toBeNull();
    expect(coerceCustomerFieldValue(field('owner_user_id'), 9)).toBe(9);
  });

  it('registrar un permiso exige de dónde salió; retirarlo no (QUI-1411)', () => {
    const consent = (contact: string, smart_ads: string, origin: string) =>
      coerceCustomerFieldValue(field('consent_action'), {
        contact,
        smart_ads,
        origin,
      });
    expect(consent('keep', 'keep', 'Planilla de la feria')).toBeUndefined();
    expect(consent('grant', 'keep', '  ')).toBeUndefined();
    expect(consent('grant', 'revoke', ' Planilla de la feria ')).toEqual({
      contact: 'grant',
      smart_ads: 'revoke',
      origin: 'Planilla de la feria',
    });
    expect(consent('revoke', 'keep', '')).toEqual({ contact: 'revoke' });
  });

  it('una acción de etiquetas sin ids no viaja', () => {
    expect(
      coerceCustomerFieldValue(field('tag_action'), { mode: 'add', ids: [] }),
    ).toBeUndefined();
  });

  it('la acción de etiquetas deduplica y normaliza el modo', () => {
    expect(
      coerceCustomerFieldValue(field('tag_action'), {
        mode: 'remove',
        ids: [3, 3, '5', 0, null],
      }),
    ).toEqual({ mode: 'remove', ids: [3, 5] });

    expect(
      coerceCustomerFieldValue(field('tag_action'), {
        mode: 'cualquier-cosa',
        ids: [1],
      }),
    ).toEqual({ mode: 'add', ids: [1] });
  });

  it('las responsabilidades fiscales viajan como arreglo de strings', () => {
    expect(
      coerceCustomerFieldValue(field('fiscal_responsibilities'), ['O-13', 15]),
    ).toEqual(['O-13', '15']);
    expect(
      coerceCustomerFieldValue(field('fiscal_responsibilities'), []),
    ).toBeUndefined();
    expect(
      coerceCustomerFieldValue(
        field('fiscal_responsibilities'),
        EMPTY_OPTION_VALUE,
      ),
    ).toEqual([]);
  });

  it('el toggle siempre viaja como booleano', () => {
    expect(
      coerceCustomerFieldValue(field('is_withholding_agent'), true),
    ).toBe(true);
    expect(
      coerceCustomerFieldValue(field('is_withholding_agent'), undefined),
    ).toBe(false);
  });
});

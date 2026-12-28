import 'reflect-metadata';
import { getMetadataStorage } from 'class-validator';
import { UpdateCustomerDto } from './update-customer.dto';
import { BulkEditableCustomerChangesDto } from './bulk-edit-customers.dto';
import { UpdateCustomerCrmProfileDto } from '../crm/profile/dto/customer-crm.dto';

/**
 * QUI-1411 — Como encargado de clientes, quiero cambiar en bloque todo lo que
 * se configura en un cliente, para no abrirlos uno por uno.
 *
 * Si este spec falla es porque se agregó una opción al cliente sin decidir si
 * va en la edición masiva: agrégala a `BulkEditableCustomerChangesDto` (y a
 * `bulk-editable-customer-fields.constant.ts` en la pantalla), anótala en
 * `BY_ACTION`, o en `NOT_IN_BULK` con el motivo.
 */
const BY_ACTION: Record<string, keyof BulkEditableCustomerChangesDto> = {
  contact_consent: 'consent_action',
  smart_ads_consent: 'consent_action',
  consent_source: 'consent_action',
  consents: 'consent_action',
};

const NOT_IN_BULK: Record<string, string> = {
  email: 'Es único de cada cliente y con él entra a su cuenta.',
  document_number: 'Es único de cada cliente.',
  document_type: 'Va con el número de documento.',
  verification_digit: 'Va con el número de documento.',
  whatsapp_username: 'Es único de cada cliente.',
  stage_id: 'La etapa se mueve en cada oportunidad del tablero.',
};

const propertiesOf = (dto: new () => object): string[] =>
  getMetadataStorage()
    .getTargetValidationMetadatas(dto, '', true, false)
    .map((metadata) => metadata.propertyName);

describe('Edición masiva: cada opción del cliente está decidida (QUI-1411)', () => {
  const customer = new Set([
    ...propertiesOf(UpdateCustomerDto),
    ...propertiesOf(UpdateCustomerCrmProfileDto),
  ]);
  const bulk = new Set(propertiesOf(BulkEditableCustomerChangesDto));

  it('toda opción del cliente va en masa o dice por qué no', () => {
    expect(customer.size).toBeGreaterThan(15);
    const undecided = [...customer].filter(
      (key) =>
        !bulk.has(key) &&
        !(key in NOT_IN_BULK) &&
        !(key in BY_ACTION && bulk.has(BY_ACTION[key])),
    );
    expect(undecided).toEqual([]);
  });

  it('las listas no guardan opciones que ya no existen ni que se contradicen', () => {
    for (const key of [...Object.keys(NOT_IN_BULK), ...Object.keys(BY_ACTION)]) {
      expect(customer).toContain(key);
      expect(bulk).not.toContain(key);
    }
  });
});

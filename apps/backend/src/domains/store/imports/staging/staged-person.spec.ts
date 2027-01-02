import { RequestContextService } from '@common/context/request-context.service';
import { CustomersBulkImportHandler } from '../../bulk-import/handlers/customers-bulk-import.handler';
import { EmployeesBulkImportHandler } from '../../bulk-import/handlers/employees-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { ODD_NAME_CODE, isOddName, oddNameWarning, splitNameNotice, splitNamesFirst, splitSurnamesFirst } from '../../bulk-import/services/surnames-first';
import { DianPayrollProvider } from '../../payroll/providers/dian-payroll/dian-payroll.provider';
import { EmployeesImportTarget } from '../adapters/employees.import-target';
import { withDocumentRead, withPersonRead } from './staged-person';

/**
 * QUI-1471 · «Apellidos y nombres» y «Cédula de ciudadanía».
 *
 * Como dueño que trae su nómina de otro sistema, quiero que «PEREZ GOMEZ JUAN
 * CARLOS» quede con nombres «JUAN CARLOS» y apellidos «PEREZ GOMEZ», para que
 * la nómina electrónica lleve a cada persona con su primer apellido.
 *
 * Pasos en pantalla: Importador → subir «Empleados» con la columna «Apellidos
 * y nombres» → Revisar: «PEREZ GOMEZ JUAN» avisa cómo se guardará → Cargar →
 * Nómina → Empleados: los apellidos salen en su campo.
 */
const column = (header: string, field = 'full_name') => [{ header, field }];
const namesIn = (title: string, full_name: string, extra: Record<string, unknown> = {}) => {
  const { first_name, last_name } = withPersonRead({ full_name, ...extra }, column(title));
  return [first_name, last_name];
};

describe('nombre completo en una sola columna', () => {
  it.each(['Apellidos y nombres', 'Apellido y nombre', 'APELLIDOS Y NOMBRES', 'Apellidos, Nombres', 'Apellido(s) y Nombre(s)', 'Apellidos y nombres del empleado', 'Empleado (apellidos y nombres)'])('«%s»: la primera mitad son los apellidos', (title) => {
    expect(namesIn(title, 'PEREZ GOMEZ JUAN CARLOS')).toEqual(['JUAN CARLOS', 'PEREZ GOMEZ']);
  });

  it.each(['Nombres y apellidos', 'Nombre y apellido', 'Nombre completo', 'Empleado'])('«%s» respeta el orden del archivo', (title) => {
    expect(withPersonRead({ full_name: 'JUAN CARLOS PEREZ GOMEZ' }, column(title))).toEqual({ full_name: 'JUAN CARLOS PEREZ GOMEZ' });
  });

  it.each([
    ['PEREZ JUAN', { first_name: 'JUAN', last_name: 'PEREZ' }],
    ['PEREZ GOMEZ JUAN', { first_name: 'JUAN', last_name: 'PEREZ GOMEZ' }],
    ['PEREZ, JUAN CARLOS', { first_name: 'JUAN CARLOS', last_name: 'PEREZ' }],
    ['DE LA CRUZ PEREZ MARIA DEL CARMEN', { first_name: 'MARIA DEL CARMEN', last_name: 'DE LA CRUZ PEREZ' }],
    ['PEREZ', null],
    ['', null],
  ])('«%s»', (name, parts) => expect(splitSurnamesFirst(name)).toEqual(parts));

  it('solo avisa con una cantidad impar de palabras y sin coma', () => {
    const warned = (full_name: string) => oddNameWarning(withPersonRead({ full_name }, column('Apellidos y nombres')));
    expect(warned('PEREZ GOMEZ JUAN')).toContain('nombres «JUAN» y apellidos «PEREZ GOMEZ»');
    expect([warned('PEREZ GOMEZ JUAN CARLOS'), warned('PEREZ, JUAN CARLOS'), warned('PEREZ')]).toEqual([null, null, null]);
  });

  it('una empresa conserva su nombre entero', () => {
    for (const extra of [{ document_type: 'NIT' }, { document_number: '900.123.456-8' }, { document_number: '9001234568' }, { person_type: 'Persona jurídica' }]) {
      expect(namesIn('Apellidos y nombres', 'GRANOS ANDINOS DEL VALLE', extra)).toEqual([undefined, undefined]);
    }
    expect(namesIn('Apellidos y nombres', 'FERRETERIA ANDINA SAS')).toEqual([undefined, undefined]);
  });

  it('no toca los nombres que ya vienen aparte', () => {
    expect(namesIn('Apellidos y nombres', 'PEREZ GOMEZ JUAN CARLOS', { first_name: 'Juan' })).toEqual(['Juan', undefined]);
  });
});

describe('de la columna a la nómina', () => {
  const inStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated({ user_id: 5, organization_id: 11, store_id: 22, is_super_admin: false, is_owner: true, permissions: [] }, fn);

  it('Revisar avisa el nombre dudoso de un empleado, y solo ese', async () => {
    const prisma = { employees: { findMany: jest.fn().mockResolvedValue([]) }, import_staging_rows: { findMany: jest.fn().mockResolvedValue([]) }, stores: { findFirst: jest.fn().mockResolvedValue(null) } };
    const target = new EmployeesImportTarget({ ...prisma, withoutScope: () => prisma } as never, {} as never);
    const read = (full_name: string) =>
      (target as unknown as { parse(data: unknown, existing: null, today: string): { dto: Record<string, unknown>; issues: { code: string; severity?: string }[] } }).parse(
        withPersonRead({ full_name, document_number: '1090000900', base_salary: '2000000', hire_date: '2026-01-02' }, column('Apellidos y nombres')),
        null,
        '2026-12-31',
      );
    const [sure, odd] = await inStore(async () => [read('PEREZ GOMEZ JUAN CARLOS'), read('PEREZ GOMEZ JUAN')]);
    expect(sure.dto).toMatchObject({ first_name: 'JUAN CARLOS', last_name: 'PEREZ GOMEZ' });
    expect(sure.issues).toEqual([]);
    expect(odd.dto).toMatchObject({ first_name: 'JUAN', last_name: 'PEREZ GOMEZ' });
    expect(odd.issues).toEqual([expect.objectContaining({ field: 'full_name', code: ODD_NAME_CODE, severity: 'warning' })]);
  });

  it('la nómina electrónica toma «PEREZ» como primer apellido', () => {
    const [first_name, last_name] = namesIn('Apellidos y nombres', 'PEREZ GOMEZ JUAN CARLOS');
    const worker = (DianPayrollProvider.prototype as unknown as { mapWorkerData(item: unknown, employer: unknown): { last_name: string; second_last_name?: string; first_name: string } }).mapWorkerData.call(
      DianPayrollProvider.prototype,
      { first_name, last_name, earnings: {}, document_type: 'CC', document_number: '1090000900', base_salary: 2000000, contract_type: 'indefinite', hire_date: new Date('2026-01-02') },
      {},
    );
    expect(worker).toMatchObject({ last_name: 'PEREZ', second_last_name: 'GOMEZ', first_name: 'JUAN' });
  });

  it.each([
    ['employees', EmployeesBulkImportHandler],
    ['customers', CustomersBulkImportHandler],
  ] as const)('la carga masiva de %s los reparte igual', (entity, handler) => {
    const mapper = new BulkColumnMapperService();
    const raw = { 'Apellidos y nombres': 'PEREZ GOMEZ JUAN CARLOS', 'Cédula': '1090000900' };
    const { headerToField } = mapper.mapHeaders(entity, Object.keys(raw), [raw]);
    const row = mapper.applyMappingToRow(raw, headerToField);
    const split = (handler.prototype as unknown as { splitName(first?: string, last?: string, full?: string): unknown }).splitName(row.first_name, row.last_name, row.full_name);
    expect(split).toEqual({ firstName: 'JUAN CARLOS', lastName: 'PEREZ GOMEZ' });
  });
});

describe('tipo de documento escrito en palabras', () => {
  it.each([['Cédula de ciudadanía', 'CC'], ['C.C.', 'CC'], ['Cédula', 'CC'], ['Pasaporte', 'PA'], ['nit', 'NIT'], ['Carné', 'Carné']])('«%s» → %s', (written, code) => {
    expect(withPersonRead({ document_type: written }, [])).toEqual({ document_type: code });
  });
});

describe('QUI-1471 · nombre completo sin orden en el título', () => {
  it('se parte sin cortar «de la Cruz» y la fila dice cómo queda', () => {
    expect(splitNamesFirst('Juan de la Cruz Pérez')).toEqual({ first_name: 'Juan de la Cruz', last_name: 'Pérez' });
    expect(splitNamesFirst('Ana')).toEqual({ first_name: 'Ana', last_name: null });
    expect([isOddName('Ana Ruiz'), isOddName('Ana Pérez Gómez'), isOddName('María del Carmen Ruiz Soto')]).toEqual([false, true, false]);
    expect(splitNameNotice('Ana Pérez Gómez')).toBe('Se guardará con nombres «Ana Pérez» y apellidos «Gómez». Si no es así, escríbelo con una coma: «Apellidos, Nombres».');
    expect(splitNameNotice('Pérez Gómez, Ana')).toBeNull();
    const split = (CustomersBulkImportHandler.prototype as unknown as { splitName(first?: string, last?: string, full?: string): unknown }).splitName(undefined, undefined, 'Juan de la Cruz Pérez');
    expect(split).toEqual({ firstName: 'Juan de la Cruz', lastName: 'Pérez' });
  });
});

describe('el tipo de documento escrito junto al número (QUI-1471)', () => {
  const read = (document_number: string, written: string, extra: Record<string, unknown> = {}) => {
    const { document_type, document_number: number } = withDocumentRead({ document_number, ...extra }, () => written);
    return [document_type, number];
  };

  it.each([
    ['345678', 'CE 345678', 'CE', '345678'],
    ['345678', 'C.E. 345678', 'CE', '345678'],
    ['345678', 'CE345678', 'CE', '345678'],
    ['AB12345', 'PP AB12345', 'PA', 'AB12345'],
    ['AB12345', 'Pasaporte AB12345', 'PA', 'AB12345'],
    ['12AB345', 'Pasaporte 12AB345', 'PA', '12AB345'],
    ['1012345678', 'TI 1012345678', 'TI', '1012345678'],
    ['PPT 1234567', 'PPT 1234567', 'PPT', '1234567'],
    ['Cédula de extranjería 345678', 'Cédula de extranjería 345678', 'CE', '345678'],
  ])('«%s», escrito «%s», es %s %s', (number, written, type, expected) => {
    expect(read(number, written)).toEqual([type, expected]);
  });

  it.each([['52123456', '52123456'], ['52123456', 'CC 52123456'], ['900123456', 'NIT 900123456'], ['PA123456', 'PA123456'], ['FV-120', 'FV-120'], ['AB123456', 'AB123456'], ['ce7a1f2', 'ce7a1f2'], ['CE7A1F2', 'CE7A1F2']])(
    '«%s», escrito «%s», queda como lo lee cada módulo',
    (number, written) => expect(read(number, written)).toEqual([undefined, number]),
  );

  it('la columna «Tipo» manda', () => {
    expect(read('345678', 'CE 345678', { document_type: 'PPT' })).toEqual(['PPT', '345678']);
  });
});

describe('«Nombre cliente» y «Apellidos cliente» en la carga masiva (QUI-1471)', () => {
  const split = (full: string, last: string) =>
    (CustomersBulkImportHandler.prototype as unknown as { splitName(f?: string, l?: string, w?: string): unknown }).splitName(undefined, last, full);

  it('el apellido no se pierde ni se repite', () => {
    expect(split('Laura María', 'Gómez Ruiz')).toEqual({ firstName: 'Laura María', lastName: 'Gómez Ruiz' });
    expect(split('Laura Gómez', 'Gómez')).toEqual({ firstName: 'Laura', lastName: 'Gómez' });
  });
});

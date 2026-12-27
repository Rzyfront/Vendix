import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces';
import { create } from 'xmlbuilder2';
import {
  CUNE_ALGORITHM,
  DEFAULT_CURRENCY,
} from '../constants/nomina-codes';
import type {
  NominaDeduccionesData,
  NominaDevengadosData,
  NominaDocumentData,
} from '../interfaces/nomina-data.interface';

/**
 * Structure shared by `NominaIndividual` and `NominaIndividualDeAjuste`.
 *
 * Source: «Anexo Técnico Documento Soporte de Pago de Nómina Electrónica
 * V1.0» (Res. DIAN 000013 of 2021), numerals 3.1 and 3.2, and its XSD V1.0.6.
 * The XSD is a sequence: ORDER MATTERS, and a value in an attribute where the
 * XSD declares an element (or the reverse) is a rejection.
 */
export interface NominaSoftwareConfig {
  software_id: string;
  software_pin: string;
  nit: string;
  nit_dv: string;
  /** '1' production, '2' test. */
  environment: '1' | '2';
}

export interface NominaDocumentMeta {
  config: NominaSoftwareConfig;
  version: string;
  document_type: number;
  document_number: string;
  issue_date: string;
  issue_time: string;
  cune: string;
  software_sc: string;
}

type Attributes = Record<string, string>;

const EXT_NAMESPACE =
  'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2';

const money = (value: number) => value.toFixed(2);

/** URL of the annex, numeral 10: each environment has its own catalogue. */
function qrUrl(cune: string, environment: '1' | '2'): string {
  const host =
    environment === '1'
      ? 'catalogo-vpfe.dian.gov.co'
      : 'catalogo-vpfe-hab.dian.gov.co';
  return `https://${host}/document/searchqr?documentkey=${cune}`;
}

/**
 * Root with the namespaces of the annex and the empty `ext:ExtensionContent`
 * where the XAdES signature goes (the signer refuses a document without it).
 */
export function createNominaRoot(
  namespace: string,
  name: string,
): { doc: XMLBuilder; root: XMLBuilder } {
  const doc = create({ version: '1.0', encoding: 'UTF-8' });
  const root = doc
    .ele(namespace, name)
    .att('xmlns:xs', 'http://www.w3.org/2001/XMLSchema-instance')
    .att('xmlns:ds', 'http://www.w3.org/2000/09/xmldsig#')
    .att('xmlns:ext', EXT_NAMESPACE)
    .att('xmlns:xades', 'http://uri.etsi.org/01903/v1.3.2#')
    .att('xmlns:xades141', 'http://uri.etsi.org/01903/v1.4.1#')
    .att('xmlns:xsi', 'http://www.w3.org/2001/XMLSchema-instance')
    // Declared `required`, without prefix, by the XSD itself.
    .att('SchemaLocation', '')
    .att(
      'http://www.w3.org/2001/XMLSchema-instance',
      'xsi:schemaLocation',
      `${namespace} ${name}ElectronicaXSD.xsd`,
    );
  root
    .ele(EXT_NAMESPACE, 'ext:UBLExtensions')
    .ele(EXT_NAMESPACE, 'ext:UBLExtension')
    .ele(EXT_NAMESPACE, 'ext:ExtensionContent');
  return { doc, root };
}

export function appendPeriodo(parent: XMLBuilder, data: NominaDocumentData) {
  const attrs: Attributes = {
    FechaIngreso: data.period.hire_date,
    FechaLiquidacionInicio: data.period.settlement_start,
    FechaLiquidacionFin: data.period.settlement_end,
    TiempoLaborado: data.period.worked_time,
    FechaGen: data.period.generation_date,
  };
  if (data.worker.termination_date) {
    attrs.FechaRetiro = data.worker.termination_date;
  }
  parent.ele('Periodo').att(attrs);
}

/** From `NumeroSecuenciaXML` to `Empleador`: common to the three documents. */
export function appendIdentification(
  parent: XMLBuilder,
  data: NominaDocumentData,
  meta: NominaDocumentMeta,
  /** An «Eliminar» note declares neither worker, period nor currency. */
  deletion = false,
) {
  parent.ele('NumeroSecuenciaXML').att({
    ...(deletion ? {} : { CodigoTrabajador: data.worker.employee_code }),
    Prefijo: data.prefix,
    Consecutivo: data.consecutive,
    Numero: meta.document_number,
  });

  parent.ele('LugarGeneracionXML').att({
    Pais: data.location.country,
    DepartamentoEstado: data.location.department,
    MunicipioCiudad: data.location.city,
    Idioma: data.location.language,
  });

  // Own software: its owner is the employer.
  parent.ele('ProveedorXML').att({
    RazonSocial: data.employer.legal_name,
    NIT: meta.config.nit,
    DV: meta.config.nit_dv,
    SoftwareID: meta.config.software_id,
    SoftwareSC: meta.software_sc,
  });

  parent.ele('CodigoQR').txt(qrUrl(meta.cune, meta.config.environment));

  parent.ele('InformacionGeneral').att({
    Version: meta.version,
    Ambiente: meta.config.environment,
    TipoXML: String(meta.document_type),
    CUNE: meta.cune,
    EncripCUNE: CUNE_ALGORITHM,
    FechaGen: meta.issue_date,
    HoraGen: meta.issue_time,
    ...(deletion
      ? {}
      : { PeriodoNomina: data.payroll_period, TipoMoneda: DEFAULT_CURRENCY }),
  });

  if (data.notes) parent.ele('Notas').txt(data.notes);

  parent.ele('Empleador').att({
    RazonSocial: data.employer.legal_name,
    NIT: data.employer.nit,
    DV: data.employer.dv,
    Pais: data.employer.country,
    DepartamentoEstado: data.employer.department,
    MunicipioCiudad: data.employer.city,
    Direccion: data.employer.address,
  });
}

/** From `Trabajador` to `ComprobanteTotal`. */
export function appendPayment(parent: XMLBuilder, data: NominaDocumentData) {
  const { worker, payment } = data;
  const worker_attrs: Attributes = {
    TipoTrabajador: worker.worker_type,
    SubTipoTrabajador: worker.sub_type,
    AltoRiesgoPension: worker.high_risk_pension ? 'true' : 'false',
    TipoDocumento: worker.document_type,
    NumeroDocumento: worker.document_number,
    PrimerApellido: worker.last_name,
    // Required by the XSD even when the person has a single surname.
    SegundoApellido: worker.second_last_name ?? '',
    PrimerNombre: worker.first_name,
    LugarTrabajoPais: worker.work_country,
    LugarTrabajoDepartamentoEstado: worker.work_department,
    LugarTrabajoMunicipioCiudad: worker.work_city,
    LugarTrabajoDireccion: worker.work_address,
    SalarioIntegral: worker.integral_salary ? 'true' : 'false',
    TipoContrato: worker.contract_type,
    Sueldo: money(worker.salary),
    CodigoTrabajador: worker.employee_code,
  };
  if (worker.other_names) worker_attrs.OtrosNombres = worker.other_names;
  parent.ele('Trabajador').att(worker_attrs);

  parent.ele('Pago').att({ Forma: payment.form, Metodo: payment.method });

  const dates = parent.ele('FechasPagos');
  for (const date of payment.payment_dates) dates.ele('FechaPago').txt(date);

  appendDevengados(parent, data.earnings);
  appendDeducciones(parent, data.deductions);

  parent.ele('DevengadosTotal').txt(money(data.total_earnings));
  parent.ele('DeduccionesTotal').txt(money(data.total_deductions));
  parent.ele('ComprobanteTotal').txt(money(data.net_amount));
}

/** XSD group of each overtime/surcharge, in the order the XSD declares them. */
const OVERTIME_ELEMENTS = [
  'HED',
  'HEN',
  'HRN',
  'HEDDF',
  'HRDDF',
  'HENDF',
  'HRNDF',
] as const;
/** Names the payroll calculation stores for the surcharges. */
const OVERTIME_ALIASES: Record<string, string> = { RN: 'HRN', RDDF: 'HRDDF' };

const overtimeElement = (type: string): string => {
  const name = OVERTIME_ALIASES[type] ?? type;
  return (OVERTIME_ELEMENTS as readonly string[]).includes(name) ? name : 'HED';
};

/** `LicenciaMP` maternity/paternity, `LicenciaNR` unpaid, `LicenciaR` paid. */
const LICENSE_ELEMENTS = ['LicenciaMP', 'LicenciaR', 'LicenciaNR'] as const;
const licenseElement = (type: string): (typeof LICENSE_ELEMENTS)[number] => {
  const value = (type ?? '').toLowerCase();
  if (/matern|patern|^mp$|licenciamp/.test(value)) return 'LicenciaMP';
  if (/^no|^nr$|unpaid|licencianr/.test(value)) return 'LicenciaNR';
  return 'LicenciaR';
};

/** The XSD types these quantities as integers. */
const wholeDays = (value: number) => String(Math.round(value));

function appendDevengados(parent: XMLBuilder, earnings: NominaDevengadosData) {
  const node = parent.ele('Devengados');

  node.ele('Basico').att({
    DiasTrabajados: wholeDays(earnings.worked_days),
    SueldoTrabajado: money(earnings.base_salary),
  });

  const transport: Attributes = {};
  if (earnings.transport_subsidy) {
    transport.AuxilioTransporte = money(earnings.transport_subsidy);
  }
  if (earnings.travel_allowance_taxable) {
    transport.ViaticoManuAlojS = money(earnings.travel_allowance_taxable);
  }
  if (earnings.travel_allowance_non_taxable) {
    transport.ViaticoManuAlojNS = money(earnings.travel_allowance_non_taxable);
  }
  if (Object.keys(transport).length) node.ele('Transporte').att(transport);

  for (const name of OVERTIME_ELEMENTS) {
    const entries = (earnings.overtime ?? []).filter(
      (entry) => overtimeElement(entry.type) === name,
    );
    if (!entries.length) continue;
    const group = node.ele(`${name}s`);
    for (const entry of entries) {
      group.ele(name).att({
        Cantidad: String(entry.hours),
        Porcentaje: money(entry.percentage),
        Pago: money(entry.amount),
      });
    }
  }

  if (earnings.vacations?.length) {
    const group = node.ele('Vacaciones');
    for (const vacation of earnings.vacations) {
      group.ele('VacacionesComunes').att({
        FechaInicio: vacation.start_date,
        FechaFin: vacation.end_date,
        Cantidad: wholeDays(vacation.quantity),
        Pago: money(vacation.payment),
      });
    }
  }

  if (earnings.primas) {
    node.ele('Primas').att({
      Cantidad: wholeDays(earnings.primas.quantity),
      Pago: money(earnings.primas.payment),
      ...(earnings.primas.non_taxable_payment != null && {
        PagoNS: money(earnings.primas.non_taxable_payment),
      }),
    });
  }

  if (earnings.cesantias) {
    node.ele('Cesantias').att({
      Pago: money(earnings.cesantias.payment),
      Porcentaje: money(earnings.cesantias.percentage),
      PagoIntereses: money(earnings.cesantias.interest_payment),
    });
  }

  if (earnings.disabilities?.length) {
    const group = node.ele('Incapacidades');
    for (const disability of earnings.disabilities) {
      group.ele('Incapacidad').att({
        FechaInicio: disability.start_date,
        FechaFin: disability.end_date,
        Cantidad: wholeDays(disability.quantity),
        Tipo: String(disability.type),
        Pago: money(disability.payment),
      });
    }
  }

  if (earnings.licenses?.length) {
    const group = node.ele('Licencias');
    for (const name of LICENSE_ELEMENTS) {
      for (const license of earnings.licenses) {
        if (licenseElement(license.type) !== name) continue;
        group.ele(name).att({
          FechaInicio: license.start_date,
          FechaFin: license.end_date,
          Cantidad: wholeDays(license.quantity),
          ...(name !== 'LicenciaNR' && { Pago: money(license.payment) }),
        });
      }
    }
  }

  if (earnings.bonuses?.length) {
    const group = node.ele('Bonificaciones');
    for (const bonus of earnings.bonuses) {
      group.ele('Bonificacion').att({
        BonificacionS: money(bonus.taxable),
        BonificacionNS: money(bonus.non_taxable),
      });
    }
  }

  if (earnings.commissions != null && earnings.commissions > 0) {
    node.ele('Comisiones').ele('Comision').txt(money(earnings.commissions));
  }
}

function appendDeducciones(
  parent: XMLBuilder,
  deductions: NominaDeduccionesData,
) {
  const node = parent.ele('Deducciones');

  node.ele('Salud').att({
    Porcentaje: money(deductions.health_pct),
    Deduccion: money(deductions.health_amount),
  });
  node.ele('FondoPension').att({
    Porcentaje: money(deductions.pension_pct),
    Deduccion: money(deductions.pension_amount),
  });

  if (deductions.solidarity_fund_amount || deductions.subsistence_fund_amount) {
    const fund: Attributes = {};
    if (deductions.solidarity_fund_pct != null) {
      fund.Porcentaje = money(deductions.solidarity_fund_pct);
    }
    if (deductions.solidarity_fund_amount != null) {
      fund.DeduccionSP = money(deductions.solidarity_fund_amount);
    }
    if (deductions.subsistence_fund_pct != null) {
      fund.PorcentajeSub = money(deductions.subsistence_fund_pct);
    }
    if (deductions.subsistence_fund_amount != null) {
      fund.DeduccionSub = money(deductions.subsistence_fund_amount);
    }
    node.ele('FondoSP').att(fund);
  }

  if (deductions.advances) {
    node.ele('Anticipos').ele('Anticipo').txt(money(deductions.advances));
  }

  if (deductions.other_deductions?.length) {
    const group = node.ele('OtrasDeducciones');
    for (const other of deductions.other_deductions) {
      group.ele('OtraDeduccion').txt(money(other.amount));
    }
  }

  if (deductions.retention != null && deductions.retention > 0) {
    node.ele('RetencionFuente').txt(money(deductions.retention));
  }
}

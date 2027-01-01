import {
  ajustes,
  leido,
  lista,
  op,
  filas,
  type Campos,
  type Seccion, Rechazo } from '../mcp-config.types';
import {
  requirementsFor,
  type FiscalDocumentType,
} from '../../../invoicing/fiscal-document-requirements';
import { escribir, leerRuta } from '../mcp-config.text';

const CONEXION: Campos = {
  name: 'Nombre',
  operation_mode: 'Modo de operación',
};

const NUMERACION: Campos = {
  document_type: 'Tipo de documento',
  resolution_number: 'Número de resolución',
  resolution_date: 'Fecha de la resolución',
  prefix: 'Prefijo',
  range_from: 'Desde el número',
  range_to: 'Hasta el número',
  valid_from: 'Vigente desde',
  valid_to: 'Vigente hasta',
  is_active: 'Activa',
};

/** Se guarda como fracción (0,19) y se escribe en porcentaje (19). */
const TARIFA_IMPUESTO = {
  label: 'Tarifa (%)',
  leer: (actual: unknown) => {
    const rates = leerRuta(actual, 'tax_rates.rate');
    const rate = Array.isArray(rates) ? rates[0] : undefined;
    return rate === undefined || rate === null
      ? undefined
      : Math.round(Number(rate) * 1_000_000) / 10_000;
  },
};

const IMPUESTO: Campos = {
  name: 'Nombre',
  description: 'Descripción',
  tax_type: 'Impuesto',
  rate: TARIFA_IMPUESTO,
  is_inclusive: 'Incluido en el precio',
};

const CONCEPTO: Campos = {
  code: 'Código',
  name: 'Nombre',
  rate: 'Tarifa',
  min_uvt_threshold: 'Base mínima (UVT)',
  applies_to: 'Se aplica a',
  supplier_type_filter: 'Tipo de proveedor',
  withholding_type: 'Retención',
  account_code: 'Cuenta contable',
  is_active: 'Activo',
};

const AVISO_DIAN = 'Cambia cómo se envían tus documentos a la DIAN.';

export const facturacion: Seccion = {
  id: 'facturacion',
  label: 'Facturación e impuestos',
  fiscal: true,
  ajustes: {
    emision: ajustes('invoicing', 'Emisión de facturas', {
      'pos.auto_emit': 'Facturar sola cada venta del POS',
      'pos.on_failure': 'Si la factura falla',
      'ecommerce.auto_emit': 'Facturar sola cada venta en línea',
      'support_document.auto_emit': 'Documento soporte solo en cada compra',
      'aiu.regime': 'AIU: norma que se aplica',
      'aiu.contract_object': 'AIU: objeto del contrato',
      'aiu.enforce_minimum_base': 'AIU: exigir la base mínima',
      'aiu.minimum_base_percent': 'AIU: base mínima (%)',
    }),
    datos_fiscales: {
      label: 'Datos fiscales de la tienda (NIT, razón social, régimen y responsabilidades)',
      lee: 'GET store/settings/fiscal-data',
      en: 'fiscal_data',
      personal: true,
      cambios: {
        editar: op(
          'PATCH store/settings/fiscal-data',
          'Cambiar los datos fiscales de la tienda',
          {
            legal_name: 'Razón social',
            nit: 'NIT',
            nit_dv: 'Dígito de verificación',
            nit_type: 'Tipo de documento',
            person_type: 'Tipo de persona',
            tax_regime: 'Régimen',
            tax_responsibilities: 'Responsabilidades',
            tax_scheme: 'Impuesto que maneja',
            ciiu: 'Actividad económica (CIIU)',
            fiscal_address: 'Dirección fiscal',
            city: 'Ciudad',
            department: 'Departamento',
            country: 'País',
            municipality_code: 'Código del municipio',
            vat_periodicity: 'Cada cuánto declara IVA',
            is_withholding_agent: 'Agente retenedor',
            is_self_withholder: 'Autorretenedor',
          },
          { aviso: 'Salen en tus facturas desde la próxima. Deben ser iguales a los del RUT.' },
        ),
      },
    },
    conexion_dian: {
      label: 'Conexión con la DIAN',
      lee: 'GET store/invoicing/dian-config',
      uno: 'GET store/invoicing/dian-config/:id',
      ve: {
        nit: 'NIT',
        configuration_type: 'Para qué documentos es',
        environment: 'Ambiente',
        is_default: 'Predeterminada',
        enablement_status: 'Habilitación',
        test_set_id: 'Set de pruebas',
      },
      personal: true,
      cambios: {
        crear: op('POST store/invoicing/dian-config', 'Crear una conexión con la DIAN', {
          ...CONEXION,
          nit: 'NIT',
          configuration_type: 'Para qué documentos es',
        }, {
          aviso:
            'El certificado, su contraseña y el PIN del software los pone la persona en Facturación › DIAN.',
        }),
        editar: op(
          'PATCH store/invoicing/dian-config/:id',
          'Cambiar la conexión con la DIAN',
          CONEXION,
          { aviso: AVISO_DIAN },
        ),
        predeterminar: op(
          'PATCH store/invoicing/dian-config/:id/set-default',
          'Dejar como predeterminada la conexión con la DIAN',
          undefined,
          { aviso: AVISO_DIAN },
        ),
        probar: op(
          'POST store/invoicing/dian-config/:id/test-connection',
          'Probar la conexión con la DIAN',
        ),
        pasar_a_produccion: op(
          'POST store/invoicing/dian-config/:id/promote-to-production',
          'Pasar a producción la conexión con la DIAN',
          undefined,
          { aviso: 'Desde ese momento las facturas son reales y llegan a la DIAN.' },
        ),
        eliminar: op(
          'DELETE store/invoicing/dian-config/:id',
          'Eliminar la conexión con la DIAN',
          undefined,
          { aviso: 'Sin una conexión no se pueden emitir esos documentos.' },
        ),
      },
      nota: 'El NIT sale de `datos_fiscales`: se cambia allá.',
    },
    numeraciones: {
      label: 'Numeraciones de la DIAN',
      lee: 'GET store/invoicing/resolutions',
      uno: 'GET store/invoicing/resolutions/:id',
      nombre: ['prefix', 'resolution_number'],
      ve: { current_number: 'Último número usado' },
      cambios: {
        crear: op('POST store/invoicing/resolutions', 'Crear una numeración', NUMERACION, {
          aviso: 'Debe ser igual a la que autorizó la DIAN.',
          no_si: ({ document_type = 'sales_invoice' }) =>
            requirementsFor(document_type as FiscalDocumentType)?.accepts_technical_key
              ? 'Esa numeración lleva la clave técnica de la DIAN, que es un secreto. La persona la crea en Facturación › Numeraciones, o Vendix la trae de la DIAN. Después se puede cambiar por aquí.'
              : undefined,
        }),
        editar: op(
          'PATCH store/invoicing/resolutions/:id',
          'Cambiar la numeración',
          NUMERACION,
          { aviso: 'Debe ser igual a la que autorizó la DIAN.' },
        ),
        archivar: op(
          'POST store/invoicing/resolutions/:id/archive',
          'Archivar la numeración',
          { replacement_prefix: 'Prefijo que la reemplaza' },
          { aviso: 'No se vuelve a usar para facturar.' },
        ),
        eliminar: op('DELETE store/invoicing/resolutions/:id', 'Eliminar la numeración'),
      },
    },
    recepcion_documentos: {
      label: 'Recepción de facturas de proveedores por correo',
      lee: 'GET store/invoicing/received-documents/email-reception/configuration',
      ve: { configured: 'Configurada' },
      cambios: {
        editar: op(
          'PATCH store/invoicing/received-documents/email-reception/configuration',
          'Cambiar la recepción de facturas por correo',
          { enabled: 'Recibir facturas por correo' },
          {
            exige: ['enabled'],
            // Si alguien la cambió mientras tanto, la ruta lo rechaza.
            cuerpo: (datos, _id, actual) => {
              const expected_version = leerRuta(actual, 'version');
              if (!expected_version) {
                throw new Rechazo(
                  'La recepción por correo no está activada. La persona la activa en Facturación › Recepción de documentos, donde acepta las condiciones.',
                );
              }
              return { ...datos, expected_version };
            },
          },
        ),
      },
    },
    perfiles_factura: {
      label: 'Perfiles de factura',
      lee: 'GET store/invoicing/profiles',
      uno: 'GET store/invoicing/profiles/:id',
      ve: { state: 'Estado', is_default: 'Predeterminado' },
      cambios: {
        crear: op('POST store/invoicing/profiles', 'Crear un perfil de factura', {
          name: 'Nombre',
          operation_type: 'Tipo de operación',
          config: leido('Configuración', 'current_config'),
        }),
        editar: op('PATCH store/invoicing/profiles/:id', 'Cambiar el perfil de factura', {
          name: 'Nombre',
          operation_type: 'Tipo de operación',
          config: leido('Configuración', 'current_config'),
        }),
        predeterminar: op(
          'POST store/invoicing/profiles/:id/set-default',
          'Dejar como predeterminado el perfil de factura',
        ),
        activar: op('POST store/invoicing/profiles/:id/activate', 'Activar el perfil de factura'),
        desactivar: op(
          'POST store/invoicing/profiles/:id/deactivate',
          'Desactivar el perfil de factura',
        ),
        eliminar: op('DELETE store/invoicing/profiles/:id', 'Eliminar el perfil de factura'),
      },
      nota: '`config` se reemplaza entera: envíala completa, como viene en la lectura del perfil (`id`).',
    },
    impuestos: {
      label: 'Impuestos de venta',
      lee: 'GET store/taxes',
      uno: 'GET store/taxes/:id',
      cambios: {
        crear: op('POST store/taxes', 'Crear un impuesto', IMPUESTO, {
          fijo: { type: 'percentage' },
        }),
        editar: op('PATCH store/taxes/:id', 'Cambiar el impuesto', IMPUESTO, {
          aviso: 'Cambia lo que se cobra en los productos que lo usan.',
        }),
        eliminar: op('DELETE store/taxes/:id', 'Enviar a la papelera el impuesto'),
      },
      nota: 'Un impuesto eliminado se recupera en Datos, ajuste `impuestos_eliminados`.',
    },
    retenciones: {
      label: 'Conceptos de retención',
      lee: 'GET store/withholding-tax/concepts',
      cambios: {
        crear: op('POST store/withholding-tax/concepts', 'Crear un concepto de retención', CONCEPTO),
        editar: op('PUT store/withholding-tax/concepts/:id', 'Cambiar el concepto de retención', CONCEPTO, {
          aviso: 'Si cambia a qué se aplica, la cuenta contable puede cambiar con él.',
        }),
        desactivar: op(
          'DELETE store/withholding-tax/concepts/:id',
          'Desactivar el concepto de retención',
        ),
      },
    },
    uvt: {
      label: 'Valor de la UVT por año',
      lee: 'GET store/withholding-tax/uvt-values',
      clave: 'year',
      nombre: ['year'],
      ve: { official_value_cop: 'Valor oficial' },
      cambios: {
        crear: op('POST store/withholding-tax/uvt-values', 'Poner el valor de la UVT', {
          year: 'Año',
          value_cop: 'Valor',
        }),
        quitar: op(
          'DELETE store/withholding-tax/uvt-values/:year',
          'Volver al valor oficial de la UVT del año',
        ),
      },
    },
    tarifa_ica: {
      label: 'ICA que paga la tienda',
      lee: 'GET store/taxes/ica/resolve',
      ve: {
        status: 'Estado',
        municipality_name: 'Municipio',
        municipality_code: 'Código del municipio',
        rate_per_mil: 'Tarifa (por mil)',
        note: 'Nota',
      },
      nota: 'Sale del municipio y la actividad económica: se cambian en `datos_fiscales`.',
    },
    tarifas_ica: {
      label: 'Tarifas de ICA por ciudad',
      lee: 'GET store/taxes/ica/rates',
      nombre: ['municipality_name'],
      ve: {
        municipality_code: 'Código del municipio',
        department_name: 'Departamento',
        ciiu_code: 'Actividad económica (CIIU)',
        ciiu_description: 'Actividad',
        rate_per_mil: 'Tarifa (por mil)',
      },
    },
    nomina: {
      label: 'Ajustes de nómina',
      lee: 'GET store/payroll/settings',
      cambios: {
        editar: op(
          'PUT store/payroll/settings',
          'Cambiar los ajustes de nómina',
          {
            payment_frequency: 'Cada cuánto se paga',
            withholding_enabled: 'Retención en la fuente',
            'parafiscales.sena': 'SENA',
            'parafiscales.icbf': 'ICBF',
            'parafiscales.caja_compensacion': 'Caja de compensación',
            'parafiscales.eps': 'EPS',
            'parafiscales.arl': 'ARL',
            'parafiscales.pension': 'Pensión',
            pila_operator: 'Operador de PILA',
          },
          { completo: true, aviso: 'Cambia cómo se calculan las próximas nóminas.' },
        ),
      },
    },
    parametros_nomina: {
      label: 'Parámetros de ley de la nómina por año',
      lee: 'GET store/payroll/rules/:year',
      uno: 'GET store/payroll/rules/:year',
      cambios: {
        editar: op(
          'PATCH store/payroll/rules/:year',
          'Cambiar los parámetros de nómina',
          {
            minimum_wage: 'Salario mínimo',
            transport_subsidy: 'Auxilio de transporte',
            transport_subsidy_threshold: 'Tope para el auxilio de transporte',
            monthly_hours: 'Horas al mes',
            health_employee_rate: 'Salud del empleado',
            health_employer_rate: 'Salud de la empresa',
            pension_employee_rate: 'Pensión del empleado',
            pension_employer_rate: 'Pensión de la empresa',
            sena_rate: 'SENA',
            icbf_rate: 'ICBF',
            compensation_fund_rate: 'Caja de compensación',
            severance_rate: 'Cesantías',
            severance_interest_rate: 'Intereses de cesantías',
            vacation_rate: 'Vacaciones',
            bonus_rate: 'Prima',
            retention_exempt_threshold: 'Base exenta de retención',
          },
          { aviso: 'Cambia las nóminas de ese año en toda la empresa.' },
        ),
      },
      nota: 'El `id` es el año, por ejemplo 2026.',
    },
    centros_costo: {
      label: 'Centros de costo de la nómina',
      lee: 'GET store/payroll/cost-centers',
      consulta: { include_inactive: true },
      cambios: {
        crear: op('POST store/payroll/cost-centers', 'Crear un centro de costo', {
          code: 'Código',
          name: 'Nombre',
          kind: 'Tipo',
        }),
        editar: op('PATCH store/payroll/cost-centers/:id', 'Cambiar el centro de costo', {
          code: 'Código',
          name: 'Nombre',
          kind: 'Tipo',
          is_active: 'Activo',
        }),
      },
    },
    asientos_automaticos: ajustes('module_flows', 'Asientos contables automáticos', {
      'accounting.enabled': 'Contabilidad automática',
      'accounting.invoicing': 'Facturas',
      'accounting.payments': 'Pagos',
      'accounting.expenses': 'Gastos',
      'accounting.payroll': 'Nómina',
      'accounting.credit_sales': 'Ventas a crédito',
      'accounting.inventory': 'Inventario',
      'accounting.returns': 'Devoluciones',
      'accounting.purchases': 'Compras',
      'accounting.layaway': 'Plan separe',
      'accounting.fixed_assets': 'Activos fijos',
      'accounting.withholding': 'Retenciones',
      'accounting.settlements': 'Liquidaciones',
      'accounting.wallet': 'Saldos a favor',
      'accounting.cash_register': 'Caja',
      'accounting.stock_transfers': 'Traslados de inventario',
      'accounting.commissions': 'Comisiones',
      'accounting.ar_ap': 'Cartera',
      'accounting.installments': 'Cuotas',
    }),
    cuentas_contables: {
      label: 'Cuenta contable de cada movimiento',
      lee: 'GET store/accounting/account-mappings',
      clave: 'mapping_key',
      nombre: ['description|mapping_key'],
      ve: { account_code: 'Cuenta actual' },
      cambios: {
        editar: op(
          'PUT store/accounting/account-mappings',
          'Cambiar la cuenta contable de',
          { account_id: lista('Cuenta', 'cuentas') },
          {
            con_id: true,
            exige: ['account_id'],
            cuerpo: ({ account_id }, mapping_key) => ({
              mappings: [{ mapping_key, account_id, origin: 'user' }],
            }),
            aviso: 'Se usa en los asientos nuevos; los ya hechos no cambian.',
          },
        ),
      },
    },
    exogena: {
      label: 'Exógena por año',
      lee: 'GET store/exogenous/config/:year',
      uno: 'GET store/exogenous/config/:year',
      envuelve: 'formatos',
      ve: {
        formatos: {
          label: 'Formatos',
          leer: filas('formatos', 'format_code', 'minor_amount_basis'),
        },
      },
      cambios: {
        agregar_formato: op(
          'POST store/exogenous/config/:year/:format_code',
          'Agregar un formato a la información exógena',
          { format_code: 'Formato' },
          { en_ruta: ['format_code'] },
        ),
        cambiar_cuantias_menores: op(
          'PUT store/exogenous/config/:year/:format_code/minor-amount-basis',
          'Cambiar las cuantías menores de la información exógena',
          { format_code: 'Formato', minor_amount_basis: 'Cómo se calculan' },
          {
            en_ruta: ['format_code'],
            aviso: (actual) =>
              `Hoy: ${escribir(filas('formatos', 'format_code', 'minor_amount_basis')(actual)) || 'ningún formato'}.`,
          },
        ),
      },
      nota: 'El `id` es el año, por ejemplo 2025.',
    },
  },
  en_el_panel: {
    'Certificado, su contraseña, PIN y software de la DIAN':
      'Son secretos: la persona los pone en Facturación › DIAN. Por aquí se ve cómo está la conexión.',
    'Clave técnica de una numeración':
      'Es un secreto: se escribe en Facturación › Numeraciones, o Vendix la trae de la DIAN.',
    'Set de pruebas de la DIAN':
      'Tarda varios minutos y se sigue paso a paso, en Facturación › DIAN.',
    'Sedes de una numeración':
      'Toca otras tiendas de la empresa, y esta conexión es de una sola: Facturación › Numeraciones.',
    'Activar la recepción de facturas por primera vez':
      'La persona debe leer y aceptar las condiciones, en Facturación › Recepción de documentos.',
    'Servicios exentos de IVA':
      'No es un ajuste: la exención se marca en la cuenta de cada huésped y aquí solo hay un reporte.',
    'Reglas de cada concepto de exógena':
      'Son decenas de cuentas por formato: se revisan en su tabla, en Contabilidad › Exógena.',
    'Activar facturación, contabilidad o nómina por primera vez':
      'Lo lleva un asistente que pide varios datos juntos, en Facturación.',
  },
};

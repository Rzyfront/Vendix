import {
  ajustes,
  leido,
  lista,
  op,
  filas,
  tarifa,
  type Campos,
  type Mirar,
  type Seccion, Rechazo } from '../mcp-config.types';
import {
  requirementsFor,
  type FiscalDocumentType,
} from '../../../invoicing/fiscal-document-requirements';
import { isSingleActiveDocumentType } from '../../../invoicing/utils/resolution-selection.util';
import { mappingConceptLabel } from '../../../accounting/account-mappings/account-mapping.service';
import { mappingBalanceGroup } from '../../../../../common/services/data/default-account-mappings.data';
import { normalizeNit } from '../../../../../common/utils/nit.util';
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
  rate: tarifa('Tarifa'),
  min_uvt_threshold: 'Base mínima (UVT)',
  applies_to: 'Se aplica a',
  supplier_type_filter: 'Tipo de proveedor',
  withholding_type: 'Retención',
  account_code: 'Cuenta contable',
  is_active: 'Activo',
};

/** Lo que fija la tabla oficial: el panel lo bloquea mientras el concepto la siga. */
const DE_LA_TABLA = [
  'rate',
  'min_uvt_threshold',
  'applies_to',
  'supplier_type_filter',
  'withholding_type',
];
/** Cambiar uno soltaría la tabla y pasaría a retener con los valores propios. */
const sigueLaTabla = (
  datos: Record<string, unknown>,
  actual: unknown,
): string | undefined =>
  leerRuta(actual, 'official') && DE_LA_TABLA.some((dato) => dato in datos)
    ? 'Ese concepto sigue la tabla oficial, que fija su tarifa, su base mínima, a qué se aplica, el tipo de proveedor y la retención. Para usar valores propios, la persona primero deja de seguirla en Contabilidad › Impuestos › Retenciones, en «Tabla oficial». Lo demás sí se cambia por aquí.'
    : undefined;

/** Lo que el panel pregunta o avisa al guardar los datos fiscales. */
async function revisarDatosFiscales(
  mirar: Mirar,
  datos: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  const avisos: string[] = [];
  const nit = normalizeNit(datos.nit as string).number;
  const nit_anterior = normalizeNit(leerRuta(actual, 'nit|tax_id') as string).number;
  if (nit && nit_anterior && nit !== nit_anterior) {
    const conexiones = await mirar('GET store/invoicing/dian-config');
    const activa =
      !Array.isArray(conexiones) ||
      conexiones.some(
        (conexion) =>
          leerRuta(conexion, 'environment') === 'production' &&
          leerRuta(conexion, 'enablement_status') === 'enabled',
      );
    if (activa) {
      avisos.push(
        `${Array.isArray(conexiones) ? 'La facturación electrónica está activa' : 'Si la facturación electrónica está activa'}: el certificado y la habilitación de la DIAN son del NIT anterior. Revisa la conexión en Facturación › DIAN.`,
      );
    }
  }

  const decision = datos.vat_calendar_change;
  const antes = leerRuta(actual, 'vat_periodicity');
  const cambia = !!datos.vat_periodicity && !!antes && datos.vat_periodicity !== antes;
  if (!cambia) {
    if (decision !== undefined) {
      throw new Rechazo('`vat_calendar_change` solo va cuando cambia cada cuánto se declara IVA.');
    }
    return avisos.join(' ') || undefined;
  }
  const impacto = await mirar('GET store/fiscal/calendar-reminders/preview', {
    vat_periodicity: datos.vat_periodicity,
  });
  if (impacto === undefined && !decision) {
    avisos.push('Si quedan obligaciones o recordatorios del calendario de IVA anterior, se conservan.');
  }
  const obligaciones = Number(leerRuta(impacto, 'pending_obligations') ?? 0);
  const recordatorios = Number(leerRuta(impacto, 'pending_reminders') ?? 0);
  if (obligaciones || recordatorios) {
    const pendiente = `obligaciones sin empezar: ${obligaciones}; recordatorios: ${recordatorios}`;
    if (!decision) {
      throw new Rechazo(
        `Del calendario de IVA anterior quedan ${pendiente}. Pregúntale a la persona si los reemplaza por los nuevos o los conserva, y envía \`vat_calendar_change\` con \`replace\` o \`keep\`.`,
      );
    }
    avisos.push(
      decision === 'replace'
        ? `Se retiran los del calendario de IVA anterior (${pendiente}). Lo presentado o pagado no se toca.`
        : `Se conservan los del calendario de IVA anterior (${pendiente}), junto a los nuevos.`,
    );
  }
  return avisos.join(' ') || undefined;
}

/** Los avisos que la ruta devuelve al guardar, como los muestra el panel. */
function resultadoFiscal(respuesta: unknown): string {
  const avisos = leerRuta(respuesta, 'warnings');
  return [
    'Cambiar los datos fiscales de la tienda: listo.',
    leerRuta(respuesta, 'fiscal_calendar.message'),
    ...(Array.isArray(avisos) ? avisos.map((aviso) => leerRuta(aviso, 'message')) : []),
  ]
    .filter(Boolean)
    .join(' ');
}

const TODA_LA_EMPRESA =
  'Vale para toda la empresa: cambia las retenciones de todas sus tiendas.';
const SI_ES_UNIFICADO =
  'Si tu empresa lleva lo fiscal unificado, cambia en todas sus tiendas.';
/** La ruta no crea otro con el mismo nombre: le cambia la tarifa al que ya está. */
async function impuestoRepetido(
  mirar: Mirar,
  { name }: Record<string, unknown>,
): Promise<undefined> {
  for (const status of ['active', 'inactive']) {
    const impuestos = await mirar('GET store/taxes', { search: name, status, limit: 1000 });
    if (!Array.isArray(impuestos)) {
      throw new Rechazo(
        'No se pudo revisar si ya hay un impuesto con ese nombre, y crearlo cambiaría el que está. Lo puede hacer alguien con permiso para ver los impuestos.',
      );
    }
    const igual = impuestos.find((impuesto) => leerRuta(impuesto, 'name') === name);
    if (!igual) continue;
    const tarifa_hoy = TARIFA_IMPUESTO.leer(igual);
    const hoy = tarifa_hoy === undefined ? '' : `, hoy al ${escribir(tarifa_hoy)} %`;
    const cual = `«${String(name)}» (número ${String(leerRuta(igual, 'id'))}${hoy})`;
    throw new Rechazo(
      status === 'active'
        ? `Ya existe el impuesto ${cual}. Para cambiarlo usa \`editar\`, o crea este con otro nombre.`
        : `El impuesto ${cual} está en la papelera. Recupéralo en Datos, ajuste \`impuestos_eliminados\`, o crea este con otro nombre.`,
    );
  }
  return undefined;
}

/** La ruta reemplaza el valor del año: se dice cuál. */
async function uvtDeHoy(
  mirar: Mirar,
  { year }: Record<string, unknown>,
): Promise<string | undefined> {
  const valores = await mirar('GET store/withholding-tax/uvt-values');
  const hoy = Array.isArray(valores)
    ? valores.find((valor) => Number(leerRuta(valor, 'year')) === Number(year))
    : undefined;
  return hoy
    ? `Reemplaza el valor de hoy para ${String(year)}: $${escribir(Number(leerRuta(hoy, 'value_cop')))}.`
    : undefined;
}

/** De cada nota hay una sola serie activa: activar una apaga las otras. */
async function seriesQueApaga(
  mirar: Mirar,
  datos: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  // Al crear no hay registro: sin `is_active`, la ruta la deja activa.
  const nueva = leerRuta(actual, 'id') === undefined;
  const tipo_hoy = leerRuta(actual, 'document_type');
  const activa_hoy = leerRuta(actual, 'is_active') === true;
  const tipo = String(datos.document_type ?? tipo_hoy ?? 'sales_invoice');
  const queda_activa = (datos.is_active ?? (nueva || activa_hoy)) === true;
  const se_activa = nueva || !activa_hoy || tipo !== tipo_hoy;
  if (!queda_activa || !se_activa || !isSingleActiveDocumentType(tipo)) return undefined;
  const series = await mirar('GET store/invoicing/resolutions');
  const activas = (Array.isArray(series) ? series : [])
    .filter(
      (serie) =>
        leerRuta(serie, 'document_type') === tipo &&
        leerRuta(serie, 'is_active') === true &&
        leerRuta(serie, 'id') !== leerRuta(actual, 'id'),
    )
    .map((serie) => leerRuta(serie, 'prefix|resolution_number'));
  return `De ese documento solo hay una numeración activa: al quedar activa esta, se apagan las demás.${
    activas.length ? ` Hoy está activa: ${activas.join(', ')}.` : ''
  }`;
}
const AL_ACTIVAR_UNA_NOTA = {
  rutas: ['GET store/invoicing/resolutions'] as const,
  con: seriesQueApaga,
};

/** Un valor menor se guarda, pero la nómina se calcula con el legal. */
async function menosQueLoLegal(
  mirar: Mirar,
  datos: Record<string, unknown>,
  _actual: unknown,
  year: string | number | undefined,
): Promise<undefined> {
  const pedidos = Object.entries({
    minimum_wage: 'Salario mínimo',
    transport_subsidy: 'Auxilio de transporte',
  }).filter(([dato]) => dato in datos);
  if (!pedidos.length) return undefined;
  const legal = await mirar('GET store/payroll/rules/:year/legal-minimums', {}, { year: year! });
  if (!legal) {
    throw new Rechazo('No se pudo revisar el valor legal de ese año. Cámbialo en Nómina › Configuración.');
  }
  const menores = pedidos.flatMap(([dato, label]) => {
    const minimo = Number(leerRuta(legal, dato));
    return Number(datos[dato]) >= minimo
      ? []
      : [`${label} (\`${dato}\`) de ${String(year)}: mínimo $${escribir(minimo)}`];
  });
  if (menores.length) {
    throw new Rechazo(
      `${menores.join('; ')}. Uno menor no regiría: Vendix calcula la nómina con el valor legal.`,
    );
  }
  return undefined;
}

/** Los movimientos de un grupo usan la cuenta del principal: solo ahí se cambia. */
const sigueAOtro = (_datos: unknown, actual: unknown): string | undefined => {
  const principal = leerRuta(actual, 'follows_key');
  return principal
    ? `Usa la misma cuenta que «${String(leerRuta(actual, 'follows_label') ?? principal)}»; cámbiala allí (\`id\`: ${String(principal)}).`
    : undefined;
};
async function cambiaSuGrupo(
  _mirar: Mirar,
  _datos: unknown,
  actual: unknown,
): Promise<string | undefined> {
  const grupo = mappingBalanceGroup(String(leerRuta(actual, 'mapping_key')));
  return grupo
    ? `Cambia todas las ${grupo.noun}, no solo la de este movimiento: ${grupo.verbs} con la misma cuenta.`
    : undefined;
}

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
    }, {
      revisa: {
        rutas: [],
        con: async (_mirar, datos) =>
          datos['pos.on_failure'] === 'ignore'
            ? 'Si la factura falla, la venta queda sin factura y nadie se entera.'
            : undefined,
      },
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
            vat_calendar_change: {
              label: 'Obligaciones y recordatorios del calendario de IVA anterior',
              sin_antes: true,
            },
            is_withholding_agent: 'Agente retenedor',
            is_self_withholder: 'Autorretenedor',
          },
          {
            fiscal_propio: true,
            aviso: 'Salen en tus facturas desde la próxima. Deben ser iguales a los del RUT.',
            revisa: {
              rutas: [
                'GET store/invoicing/dian-config',
                'GET store/fiscal/calendar-reminders/preview',
              ],
              con: revisarDatosFiscales,
            },
            resultado: resultadoFiscal,
          },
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
          fiscal_propio: true,
          aviso:
            'El certificado, su contraseña y el PIN del software los pone la persona en Facturación › DIAN.',
        }),
        editar: op(
          'PATCH store/invoicing/dian-config/:id',
          'Cambiar la conexión con la DIAN',
          CONEXION,
          { fiscal_propio: true, aviso: AVISO_DIAN },
        ),
        predeterminar: op(
          'PATCH store/invoicing/dian-config/:id/set-default',
          'Dejar como predeterminada la conexión con la DIAN',
          undefined,
          { fiscal_propio: true, aviso: AVISO_DIAN },
        ),
        probar: op(
          'POST store/invoicing/dian-config/:id/test-connection',
          'Probar la conexión con la DIAN',
          undefined,
          {
            fiscal_propio: true,
            // La ruta responde bien aunque la DIAN no conteste.
            resultado: (respuesta) => {
              const mensaje = leerRuta(respuesta, 'message');
              if (leerRuta(respuesta, 'success') !== true) {
                throw new Rechazo(String(mensaje ?? 'No se pudo conectar con los servicios de la DIAN'));
              }
              return String(mensaje ?? 'Conexión exitosa con los servicios de la DIAN');
            },
          },
        ),
        pasar_a_produccion: op(
          'POST store/invoicing/dian-config/:id/promote-to-production',
          'Pasar a producción la conexión con la DIAN',
          undefined,
          {
            fiscal_propio: true,
            // Sin tienda es la de la empresa: la ruta la pasaría para todas.
            no_si: (_datos, actual) =>
              leerRuta(actual, 'store_id') === null
                ? 'Esa conexión es de tu empresa y la usan todas sus tiendas: se cambia en el panel de la organización.'
                : undefined,
            aviso: 'Desde ese momento las facturas son reales y llegan a la DIAN.',
          },
        ),
        eliminar: op(
          'DELETE store/invoicing/dian-config/:id',
          'Eliminar la conexión con la DIAN',
          undefined,
          { fiscal_propio: true, aviso: 'Sin una conexión no se pueden emitir esos documentos.' },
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
          fiscal_propio: true,
          aviso: 'Debe ser igual a la que autorizó la DIAN.',
          revisa: AL_ACTIVAR_UNA_NOTA,
          no_si: ({ document_type = 'sales_invoice' }) =>
            requirementsFor(document_type as FiscalDocumentType)?.accepts_technical_key
              ? 'Esa numeración lleva la clave técnica de la DIAN, que es un secreto. La persona la crea en Facturación › Numeraciones, o Vendix la trae de la DIAN. Después se puede cambiar por aquí.'
              : undefined,
        }),
        editar: op(
          'PATCH store/invoicing/resolutions/:id',
          'Cambiar la numeración',
          NUMERACION,
          {
            fiscal_propio: true,
            aviso: 'Debe ser igual a la que autorizó la DIAN.',
            revisa: AL_ACTIVAR_UNA_NOTA,
          },
        ),
        archivar: op(
          'POST store/invoicing/resolutions/:id/archive',
          'Archivar la numeración',
          { replacement_prefix: 'Prefijo que la reemplaza' },
          { fiscal_propio: true, aviso: 'No se vuelve a usar para facturar.' },
        ),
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
          fiscal_propio: true,
          fijo: { type: 'percentage' },
          revisa: { rutas: ['GET store/taxes'], con: impuestoRepetido },
        }),
        editar: op('PATCH store/taxes/:id', 'Cambiar el impuesto', IMPUESTO, {
          fiscal_propio: true,
          aviso: 'Cambia lo que se cobra en los productos que lo usan.',
        }),
        eliminar: op('DELETE store/taxes/:id', 'Enviar a la papelera el impuesto', undefined, {
          fiscal_propio: true,
        }),
      },
      nota: 'Un impuesto eliminado se recupera en Datos, ajuste `impuestos_eliminados`.',
    },
    retenciones: {
      label: 'Conceptos de retención',
      lee: 'GET store/withholding-tax/concepts',
      ve: {
        'official.rate': tarifa('Tarifa que rige, de la tabla oficial'),
        'official.min_uvt_threshold': 'Base mínima que rige, de la tabla oficial (UVT)',
      },
      cambios: {
        crear: op('POST store/withholding-tax/concepts', 'Crear un concepto de retención', CONCEPTO, {
          aviso: SI_ES_UNIFICADO,
        }),
        editar: op('PUT store/withholding-tax/concepts/:id', 'Cambiar el concepto de retención', CONCEPTO, {
          no_si: sigueLaTabla,
          aviso: `Si cambia a qué se aplica, la cuenta contable puede cambiar con él. ${SI_ES_UNIFICADO}`,
        }),
        desactivar: op(
          'DELETE store/withholding-tax/concepts/:id',
          'Desactivar el concepto de retención',
          undefined,
          { aviso: SI_ES_UNIFICADO },
        ),
      },
      nota: 'Si un concepto trae `official`, sigue la tabla oficial y hoy se retiene con esos valores (`official.rate` y `official.min_uvt_threshold`): `rate` y `min_uvt_threshold` son los propios y hoy no rigen.',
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
        }, {
          aviso: TODA_LA_EMPRESA,
          revisa: { rutas: ['GET store/withholding-tax/uvt-values'], con: uvtDeHoy },
        }),
        quitar: op(
          'DELETE store/withholding-tax/uvt-values/:year',
          'Volver al valor oficial de la UVT del año',
          undefined,
          { aviso: TODA_LA_EMPRESA },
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
          {
            completo: true,
            fiscal_propio: true,
            aviso: 'Cambia cómo se calculan las próximas nóminas.',
          },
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
            health_employee_rate: tarifa('Salud del empleado'),
            health_employer_rate: tarifa('Salud de la empresa'),
            pension_employee_rate: tarifa('Pensión del empleado'),
            pension_employer_rate: tarifa('Pensión de la empresa'),
            sena_rate: tarifa('SENA'),
            icbf_rate: tarifa('ICBF'),
            compensation_fund_rate: tarifa('Caja de compensación'),
            severance_rate: tarifa('Cesantías'),
            severance_interest_rate: tarifa('Intereses de cesantías'),
            vacation_rate: tarifa('Vacaciones'),
            bonus_rate: tarifa('Prima'),
            retention_exempt_threshold: 'Base exenta de retención',
          },
          {
            aviso: 'Cambia las nóminas de ese año en toda la empresa.',
            revisa: {
              rutas: ['GET store/payroll/rules/:year/legal-minimums'],
              con: menosQueLoLegal,
            },
          },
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
      nombre: ['movimiento'],
      ve: {
        // `description` trae el nombre de la cuenta cuando ya hay una guardada.
        movimiento: {
          label: 'Movimiento',
          leer: (actual) => mappingConceptLabel(String(leerRuta(actual, 'mapping_key'))),
        },
        account_code: 'Cuenta actual',
        plan_account_name: 'Nombre de la cuenta actual',
        follows_key: 'Usa la misma cuenta que',
      },
      cambios: {
        editar: op(
          'PUT store/accounting/account-mappings',
          'Cambiar la cuenta contable de',
          { account_id: lista('Cuenta', 'cuentas') },
          {
            con_id: true,
            exige: ['account_id'],
            no_si: sigueAOtro,
            revisa: { rutas: [], con: cambiaSuGrupo },
            cuerpo: ({ account_id }, mapping_key) => ({
              mappings: [{ mapping_key, account_id, origin: 'user' }],
            }),
            aviso: `Se usa en los asientos nuevos; los ya hechos no cambian. ${SI_ES_UNIFICADO}`,
          },
        ),
      },
      nota: 'Un movimiento con `follows_key` usa la cuenta de ese otro: se cambia allá.',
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
          { en_ruta: ['format_code'], fiscal_propio: true },
        ),
        cambiar_cuantias_menores: op(
          'PUT store/exogenous/config/:year/:format_code/minor-amount-basis',
          'Cambiar las cuantías menores de la información exógena',
          { format_code: 'Formato', minor_amount_basis: 'Cómo se calculan' },
          {
            en_ruta: ['format_code'],
            fiscal_propio: true,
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
    'Contingencia de la DIAN':
      'No es un ajuste: si la DIAN no responde, se ve en cada factura y Vendix la vuelve a enviar.',
    'Sedes de una numeración':
      'Toca otras tiendas de la empresa, y esta conexión es de una sola: Facturación › Numeraciones.',
    'Activar la recepción de facturas por primera vez':
      'La persona debe leer y aceptar las condiciones, en Facturación › Recepción de documentos.',
    'Tarifas de ARL por nivel de riesgo':
      'Son cinco tarifas que se revisan juntas, en Nómina › Configuración.',
    'Recargos de horas extra y porcentaje de incapacidad':
      'Se usan los de ley: Vendix no tiene una pantalla para cambiarlos.',
    'Servicios exentos de IVA':
      'No es un ajuste: la exención se marca en la cuenta de cada huésped y aquí solo hay un reporte.',
    'Reglas de cada concepto de exógena':
      'Son decenas de cuentas por formato: se revisan en su tabla, en Contabilidad › Exógena.',
    'Activar facturación, contabilidad o nómina por primera vez':
      'Lo lleva un asistente que pide varios datos juntos, en Facturación.',
  },
};

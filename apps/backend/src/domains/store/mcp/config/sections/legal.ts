import { MCP_MAX_CONFIG_SUMMARY } from '../../mcp.constants';
import { op, Rechazo, type Campos, type Mirar, type Seccion } from '../mcp-config.types';
import { leerRuta } from '../mcp-config.text';
import { isAppOnlyAppType } from '../../../apps/shared/app-domain-aliases';

/** Lo que se guarda de un documento que ya existe: su texto no cambia. */
const DATOS_DOCUMENTO: Campos = {
  title: 'Título',
  description: 'Descripción',
  effective_date: 'Vigente desde',
  expiry_date: 'Vigente hasta',
};

const DOCUMENTO: Campos = {
  document_type: 'Tipo',
  version: 'Versión',
  content: 'Texto',
  ...DATOS_DOCUMENTO,
};

async function versionLibre(
  mirar: Mirar,
  { document_type, version }: Record<string, unknown>,
): Promise<undefined> {
  const documentos = (await mirar('GET store/legal-documents', { document_type })) as
    | unknown[]
    | undefined;
  if (
    documentos?.some(
      (documento) =>
        leerRuta(documento, 'document_type') === document_type &&
        leerRuta(documento, 'version') === version,
    )
  ) {
    throw new Rechazo(
      `Ya hay una versión ${String(version)} de ese documento. Usa otro número de versión.`,
    );
  }
  return undefined;
}

/** Las apps se abren en todas sus direcciones; lo demás, solo en una. */
async function otrasDirecciones(mirar: Mirar, actual: unknown): Promise<string[] | undefined> {
  const dominios = (await mirar('GET store/domains', {
    app_type: leerRuta(actual, 'app_type'),
    status: 'active',
    limit: 100,
  })) as unknown[] | undefined;
  return dominios
    ?.filter((dominio) => leerRuta(dominio, 'id') !== leerRuta(actual, 'id'))
    .map((dominio) => String(leerRuta(dominio, 'hostname')));
}

const dejanDeAbrir = (direcciones: string[] | undefined): string | undefined => {
  if (!direcciones) return 'Cualquier otra dirección que hoy abra lo mismo dejará de funcionar.';
  if (!direcciones.length) return undefined;
  const varias = direcciones.length > 1;
  return `Hoy abre en ${direcciones.join(', ')}: ${
    varias ? 'esas direcciones dejarán' : 'esa dirección dejará'
  } de funcionar, con sus enlaces compartidos y sus QR impresos.`;
};

async function alDejarPrincipal(
  mirar: Mirar,
  _datos: unknown,
  actual: unknown,
): Promise<string | undefined> {
  return isAppOnlyAppType(leerRuta(actual, 'app_type') as string)
    ? undefined
    : dejanDeAbrir(await otrasDirecciones(mirar, actual));
}

/** Un dominio propio convive con el anterior; un subdominio suelto lo apaga. */
async function alConectar(
  mirar: Mirar,
  _datos: unknown,
  actual: unknown,
): Promise<string | undefined> {
  if (leerRuta(actual, 'status') === 'active') return undefined;
  const otras = await otrasDirecciones(mirar, actual);
  if (leerRuta(actual, 'ownership') !== 'custom_domain' && !leerRuta(actual, 'domain_root_id')) {
    const aviso = dejanDeAbrir(otras);
    return aviso && `Cuando termine de conectarse: ${aviso}`;
  }
  return otras?.length
    ? `La tienda sigue abriendo también en ${otras.join(', ')}, hasta que dejes este como principal.`
    : undefined;
}

export const legal: Seccion = {
  id: 'legal',
  label: 'Legal y dominios',
  ajustes: {
    documentos: {
      label: 'Documentos legales (términos y políticas)',
      lee: 'GET store/legal-documents',
      uno: 'GET store/legal-documents/:id',
      nombre: ['title'],
      ve: { is_active: 'Publicado' },
      cambios: {
        crear: op('POST store/legal-documents', 'Crear un documento legal', DOCUMENTO, {
          aviso:
            'Queda publicado. Si ya está vigente, reemplaza la versión publicada de ese documento.',
          revisa: { rutas: ['GET store/legal-documents'], con: versionLibre },
        }),
        editar: op(
          'PATCH store/legal-documents/:id',
          'Cambiar los datos del documento legal',
          DATOS_DOCUMENTO,
          {
            // La ruta responde bien, pero deja la fecha que había.
            no_si: (datos) =>
              ['effective_date', 'expiry_date'].some((dato) => dato in datos && !datos[dato])
                ? 'Una fecha se cambia por otra, pero no se puede dejar vacía.'
                : undefined,
          },
        ),
        publicar: op(
          'PATCH store/legal-documents/:id/activate',
          'Publicar el documento legal',
          undefined,
          { aviso: 'Lo ven tus clientes en la tienda en línea.' },
        ),
        ocultar: op('PATCH store/legal-documents/:id/deactivate', 'Ocultar el documento legal'),
        eliminar: op('DELETE store/legal-documents/:id', 'Eliminar el documento legal', undefined, {
          no_si: (_datos, actual) =>
            leerRuta(actual, 'is_active') === true
              ? 'Está publicado y así no se puede eliminar. Ocúltalo primero.'
              : undefined,
        }),
      },
      nota: `El texto, el tipo y la versión de un documento no se cambian. Un texto nuevo se publica como versión nueva: \`crear\`, con el mismo tipo y otro número de versión. El texto va completo en un solo cambio, hasta ${MCP_MAX_CONFIG_SUMMARY.toLocaleString('es-CO')} caracteres; uno más largo se crea en Legal › Documentos legales.`,
    },
    dominios: {
      label: 'Dominios',
      lee: 'GET store/domains',
      uno: 'GET store/domains/:id',
      nombre: ['hostname'],
      ve: {
        app_type: 'Qué abre',
        status: 'Estado',
        ssl_status: 'Conexión segura (SSL)',
        is_primary: 'Principal',
        last_verified_at: 'Última verificación',
        last_error: 'Problema',
      },
      cambios: {
        agregar: op(
          'POST store/domains',
          'Agregar un dominio',
          { hostname: 'Dominio', app_type: 'Qué abre', ownership: 'De quién es' },
          {
            // Sin `ownership`, la ruta lo activa como si fuera de Vendix y nunca se verifica.
            exige: ['app_type', 'ownership'],
            fijo: { config: {} },
            no_si: ({ ownership }) =>
              ['custom_domain', 'custom_subdomain', 'vendix_subdomain'].includes(String(ownership))
                ? undefined
                : 'En `ownership` va `custom_domain` (mitienda.com), `custom_subdomain` (tienda.miempresa.com) o `vendix_subdomain` (una dirección de Vendix).',
          },
        ),
        verificar: op('POST store/domains/:id/verify', 'Verificar el dominio', undefined, {
          // La ruta responde bien aunque el registro no aparezca.
          resultado: (respuesta) => {
            if (leerRuta(respuesta, 'verified') !== true) {
              throw new Rechazo(
                'El dominio no quedó verificado: todavía no aparece su registro DNS. Compáralo con `registros_dns` y vuelve a verificar cuando se publique.',
              );
            }
            return 'El dominio quedó verificado. Lo que sigue es conectarlo.';
          },
        }),
        conectar: op(
          'POST store/domains/:id/provision-next',
          'Seguir conectando el dominio (conexión segura y publicación)',
          undefined,
          {
            revisa: { rutas: ['GET store/domains'], con: alConectar },
            resultado: (respuesta) =>
              leerRuta(respuesta, 'status') === 'active'
                ? 'El dominio quedó conectado.'
                : 'Se avanzó un paso, pero el dominio todavía no está conectado. Mira su estado en `dominios` y vuelve a seguir en unos minutos.',
          },
        ),
        dejar_principal: op(
          'POST store/domains/:id/set-primary',
          'Dejar como principal el dominio',
          undefined,
          {
            aviso: 'Los enlaces de la tienda usarán esta dirección.',
            revisa: { rutas: ['GET store/domains'], con: alDejarPrincipal },
            no_si: (_datos, actual) =>
              leerRuta(actual, 'ownership') !== 'vendix_subdomain' &&
              leerRuta(actual, 'status') !== 'active'
                ? 'Ese dominio todavía no está activo: primero se verifica y se conecta.'
                : undefined,
          },
        ),
        eliminar: op('DELETE store/domains/:id', 'Eliminar el dominio', undefined, {
          aviso: 'La tienda deja de abrir en esa dirección.',
          no_si: (_datos, actual) =>
            leerRuta(actual, 'is_primary') === true
              ? 'Es el dominio principal y no se puede eliminar. Deja otro como principal primero.'
              : undefined,
        }),
      },
      nota: 'Después de agregar uno, mira `registros_dns`: la persona los pone donde compró el dominio. Luego se verifica y se conecta.',
    },
    registros_dns: {
      label: 'Registros DNS de un dominio',
      lee: 'GET store/domains',
      uno: 'GET store/domains/:id/dns-instructions',
      nombre: ['hostname'],
      ve: { instructions: 'Registros', hostname: 'Dominio' },
      nota: 'Pide uno con el `id` del dominio.',
    },
  },
  en_el_panel: {
    'Poner los registros DNS': 'Se hace en la página donde la persona compró el dominio.',
    'Archivo de un documento legal': 'Es un archivo: se sube en Legal › Documentos legales.',
  },
};

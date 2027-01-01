import { randomBytes } from 'node:crypto';
import { ajustes, leido, lista, op, type Campos, type Seccion } from '../mcp-config.types';
import { leerRuta } from '../mcp-config.text';
import { MODULOS, revisarModulos } from '../mcp-config.modules';

const PERSONA: Campos = {
  first_name: 'Nombres',
  last_name: 'Apellidos',
  email: 'Correo',
  username: 'Usuario',
  phone: 'Teléfono',
  whatsapp_username: 'Usuario de WhatsApp',
  seller_code: 'Código de vendedor',
};

/** Nadie la ve ni la recibe: la persona pone la suya con «Olvidé mi contraseña». */
const contrasena = () => ({
  password: `${randomBytes(24).toString('base64url')}aA1!`,
});

const PERMISOS: Campos = {
  permission_ids: lista('Permisos', 'permisos'),
};

export const equipo: Seccion = {
  id: 'equipo',
  label: 'Equipo y acceso',
  ajustes: {
    usuarios: {
      label: 'Usuarios de la tienda',
      lee: 'GET store/users/management',
      uno: 'GET store/users/management/:id',
      nombre: ['first_name', 'last_name'],
      ve: { state: 'Estado', roles: leido('Roles', 'roles[].name'), app_type: 'Aplicación' },
      dueno: true,
      personal: true,
      cambios: {
        crear: op(
          'POST store/users/management',
          'Crear un usuario',
          { ...PERSONA, role_id: lista('Rol', 'roles') },
          {
            exige: ['role_id'],
            secreto: contrasena,
            aviso:
              'Entrará a la tienda con ese rol. Vendix no muestra ni envía una contraseña: la persona la crea con «Olvidé mi contraseña» y este correo.',
          },
        ),
        editar: op('PATCH store/users/management/:id', 'Cambiar los datos de', PERSONA),
        cambiar_roles: op(
          'PATCH store/users/management/:id/roles',
          'Cambiar los roles de',
          { role_ids: lista('Roles', 'roles', 'roles[].id') },
          { aviso: 'Quedan solo los roles de la lista: los demás de esta tienda se quitan.' },
        ),
        cambiar_aplicacion: op(
          'PATCH store/users/management/:id/app-type',
          'Cambiar la aplicación con la que entra',
          { app_type: 'Aplicación' },
        ),
        desactivar: op(
          'POST store/users/management/:id/deactivate',
          'Desactivar el usuario',
          undefined,
          { aviso: 'Deja de poder entrar a Vendix: si también trabaja en otras tiendas, pierde la entrada a todas.' },
        ),
        reactivar: op(
          'POST store/users/management/:id/reactivate',
          'Reactivar el usuario',
          undefined,
          { aviso: 'Vuelve a entrar con los roles que tenía, a esta y a las demás tiendas donde trabaja.' },
        ),
      },
      nota: 'La lista no trae los roles: pide a la persona por su `id` para verlos.',
    },
    roles: {
      label: 'Roles',
      lee: 'GET store/roles',
      uno: 'GET store/roles/:id',
      ve: { permissions: 'Permisos', is_system_role: 'De Vendix' },
      fijo_si: (rol) =>
        leerRuta(rol, 'is_system_role') === true
          ? 'Es un rol de Vendix y no se cambia. Crea uno propio.'
          : leerRuta(rol, 'scope') === 'organization'
            ? 'Es un rol de tu empresa y no se cambia desde la tienda: se cambia en el panel de la organización. Aquí puedes crear uno propio.'
            : undefined,
      dueno: true,
      cambios: {
        crear: op('POST store/roles', 'Crear un rol', {
          name: 'Nombre',
          description: 'Descripción',
        }, { aviso: 'Nace sin permisos: se agregan después.' }),
        editar: op('PATCH store/roles/:id', 'Cambiar el rol', {
          name: 'Nombre',
          description: 'Descripción',
        }),
        agregar_permisos: op(
          'POST store/roles/:id/permissions',
          'Agregar permisos al rol',
          PERMISOS,
          { aviso: 'Los reciben todas las personas que tienen ese rol.' },
        ),
        quitar_permisos: op(
          'DELETE store/roles/:id/permissions',
          'Quitar permisos al rol',
          PERMISOS,
          { aviso: 'Los pierden todas las personas que tienen ese rol.' },
        ),
        eliminar: op('DELETE store/roles/:id', 'Eliminar el rol', undefined, {
          no_si: (_datos, actual) =>
            Number(leerRuta(actual, '_count.user_roles')) > 0
              ? 'Hay personas con ese rol y así no se puede eliminar. Cámbiales el rol primero.'
              : undefined,
        }),
      },
      nota: 'Los números de los permisos están en el ajuste `permisos`. Los roles de Vendix y los de la empresa no se pueden cambiar.',
    },
    permisos: {
      label: 'Permisos que puede tener un rol',
      lee: 'GET store/roles/permissions/available',
      ve: { name: 'Nombre', description: 'Qué deja hacer' },
    },
    asistencia: {
      label: 'Asistencia',
      lee: 'GET store/attendance/settings',
      en: 'settings',
      cambios: {
        editar: op(
          'PUT store/attendance/settings',
          'Cambiar la asistencia',
          {
            enabled: 'Llevar asistencia',
            place_label: 'Punto de asistencia',
            latitude: 'Latitud del punto',
            longitude: 'Longitud del punto',
            radius_m: 'Rango (metros)',
            renewal_time: 'Hora en que empieza un día nuevo',
            auto_close_hours: 'Horas para cerrar sola una salida',
            schedule: 'Horario',
            role_ids: lista('Roles que marcan', 'roles'),
            user_ids: lista('Personas que marcan', 'usuarios'),
          },
          { completo: true },
        ),
      },
      nota: '`schedule` va completo, con los siete días: 1 es lunes y 7 es domingo.',
    },
    exclusiones_asistencia: {
      label: 'Personas que no marcan asistencia',
      lee: 'GET store/attendance/exclusions',
      nombre: ['user_name'],
      cambios: {
        agregar: op('POST store/attendance/exclusions', 'Excluir de la asistencia', {
          user_id: lista('Persona', 'usuarios'),
          starts_on: 'Desde',
          ends_on: 'Hasta',
          reason: 'Motivo',
        }),
        quitar: op(
          'DELETE store/attendance/exclusions/:id',
          'Volver a pedir asistencia a',
        ),
      },
    },
    modulos: ajustes(
      'panel_ui',
      'Módulos de la tienda',
      Object.fromEntries(
        Object.entries(MODULOS).map(([key, label]) => [`STORE_ADMIN.${key}`, label]),
      ),
      {
        nota: '`true` lo muestra en el menú y `false` lo oculta. Un módulo de otro tipo de negocio no se puede activar.',
        revisa: { rutas: ['GET store/settings'], con: revisarModulos },
      },
    ),
    modulo_apps: ajustes('apps', 'Módulo Apps', { enabled: 'Activar Apps' }, { dueno: true }),
    apps: {
      label: 'Apps encendidas',
      lee: 'GET store/apps',
      clave: 'key',
      ve: {
        description: 'Qué hace',
        enabled: 'Encendida',
        status: leido('Estado', 'status'),
      },
      cambios: {
        encender: op('POST store/apps/:kind/activate', 'Encender la app'),
        apagar: op('POST store/apps/:kind/deactivate', 'Apagar la app'),
      },
    },
  },
  en_el_panel: {
    'Contraseñas':
      'Nunca pasan por una IA. La persona crea la suya con «Olvidé mi contraseña», o quien administra la cambia en Equipo › Usuarios.',
    'Orden del menú': 'Se arrastra en Equipo › Módulos de la tienda.',
    'Lo que se le paga a un repartidor':
      'Es un dato de pago de esa persona: se escribe en su ficha, en Equipo › Usuarios. La tarifa general sí se cambia en Industria.',
    'Menú de una sola persona': 'Se ajusta viendo su menú, en Equipo › Usuarios.',
  },
};

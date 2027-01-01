import { op, type Seccion } from '../mcp-config.types';

export const seguridad: Seccion = {
  id: 'seguridad',
  label: 'Seguridad',
  ajustes: {
    sesiones: {
      label: 'Sesiones abiertas',
      lee: 'GET store/security/sessions',
      nombre: ['user_name', 'device'],
      ve: {
        roles: 'Roles',
        location: 'Lugar',
        ip_address: 'Dirección IP',
        last_activity: 'Última actividad',
        can_close: 'Se puede cerrar',
      },
      personal: true,
      cambios: {
        cerrar: op('DELETE store/security/sessions/:id', 'Cerrar la sesión de', undefined, {
          aviso: 'Ese equipo tendrá que volver a iniciar sesión.',
        }),
      },
    },
    personas: {
      label: 'Personas con acceso',
      lee: 'GET store/security/people',
      personal: true,
      cambios: {
        cerrar_sesiones: op(
          'DELETE store/security/sessions/user/:userId',
          'Cerrar todas las sesiones de',
          undefined,
          { aviso: 'Tendrá que volver a iniciar sesión en todos sus equipos.' },
        ),
      },
    },
    intentos: {
      label: 'Intentos de acceso',
      lee: 'GET store/security/login-attempts',
      nombre: ['user_name'],
      ve: {
        action: 'Qué pasó',
        device: 'Equipo',
        location: 'Lugar',
        ip_address: 'Dirección IP',
        created_at: 'Cuándo',
      },
      personal: true,
    },
    auditoria: {
      label: 'Auditoría',
      lee: 'GET store/security/audit',
      nombre: ['user_name'],
      ve: {
        action: 'Qué hizo',
        resource: 'En dónde',
        order_number: 'Orden',
        detail: 'Detalle',
        ip_address: 'Dirección IP',
        created_at: 'Cuándo',
      },
      personal: true,
    },
  },
  en_el_panel: {
    'Cerrar las demás sesiones':
      'Vendix debe saber desde qué sesión se pide para no cerrarla: se hace en Seguridad.',
    'Duración de la sesión y verificación en dos pasos':
      'Vendix no tiene hoy esos ajustes. El bloqueo por intentos fallidos es igual para todas las tiendas.',
  },
};

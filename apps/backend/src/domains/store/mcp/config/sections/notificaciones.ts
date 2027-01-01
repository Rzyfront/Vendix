import { ajustes, leido, lista, op, type Ajuste, type Seccion } from '../mcp-config.types';

const avisos = (audience: 'admin' | 'customer', label: string): Ajuste => ({
  label,
  lee: 'GET store/notification-flows',
  en: 'flows',
  consulta: { audience },
  clave: 'key',
  ve: { description: 'Cuándo sale', channels: 'Por dónde puede salir' },
  nota:
    audience === 'admin'
      ? 'Con cuánto tiempo sale cada uno se cambia en `preferencias`; la cantidad de stock bajo, en Inventario.'
      : 'Las horas antes de la llegada del huésped se cambian en Industria › Hotelería.',
  cambios: {
    editar: op('PATCH store/notification-flows/:flow_key', 'Cambiar el aviso', {
      enabled: 'Encendido',
      email_enabled: 'Por correo',
      email_template_id: lista(
        'Plantilla de correo',
        'plantillas_correo',
        'email_template.template_id',
      ),
      whatsapp_enabled: 'Por WhatsApp',
      whatsapp_template_id: lista(
        'Plantilla de WhatsApp',
        'plantillas_whatsapp',
        'whatsapp_template.template_id',
      ),
      ...(audience === 'admin'
        ? {
            in_app: 'En la campana',
            'recipients.role_ids': lista('Roles que lo reciben', 'roles'),
            'recipients.user_ids': lista('Personas que lo reciben', 'usuarios'),
          }
        : {}),
    }, { grupos: ['recipients'] }),
  },
});

export const notificaciones: Seccion = {
  id: 'notificaciones',
  label: 'Notificaciones',
  ajustes: {
    avisos_equipo: avisos('admin', 'Avisos al equipo'),
    avisos_clientes: avisos('customer', 'Avisos a clientes'),
    preferencias: ajustes('notifications', 'Preferencias de avisos', {
      email_enabled: 'Correos de avisos al personal',
      sound_volume: 'Volumen',
      sound_muted: 'Silenciar los sonidos',
      low_stock_alerts: 'Avisar cuando hay poco stock',
      new_order_alerts: 'Avisar cada orden nueva',
      ap_due_soon_days: 'Días antes de vencer una cuenta por pagar',
      membership_expiring_days: 'Días antes de vencer una membresía',
      task_due_soon_minutes: 'Minutos antes de una tarea',
      daily_digest_hour: 'Hora del resumen del día',
    }),
    avisos_whatsapp: {
      label: 'Avisos por WhatsApp al celular del equipo',
      lee: 'GET store/vendix-whatsapp/store',
      ve: {
        available: 'Disponible',
        blocked: 'Bloqueado',
        'usage.messages': leido('Mensajes del mes', 'usage.messages'),
        'usage.monthly_limit': 'Tope del mes',
      },
      cambios: {
        editar: op(
          'PATCH store/vendix-whatsapp/store',
          'Cambiar los avisos por WhatsApp',
          { enabled: 'Avisos por WhatsApp' },
        ),
      },
    },
  },
  en_el_panel: {
    'Sonido de los avisos': 'Se escoge escuchándolo, en Notificaciones › Preferencias.',
    'Avisos en el dispositivo':
      'El navegador de cada equipo pide el permiso: se activa desde ese equipo.',
    'Lo que recibe cada persona': 'Cada quien escoge lo suyo en su perfil.',
  },
};

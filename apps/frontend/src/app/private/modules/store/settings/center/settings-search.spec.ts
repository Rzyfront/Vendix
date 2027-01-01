import { SETTINGS_ENTRIES } from './settings-catalog';
import { searchSettings } from './settings-search';

const ids = (query: string): string[] => searchSettings(SETTINGS_ENTRIES, query).map((entry) => entry.id);

describe('Buscador de Configuración', () => {
  it('«propina», «DIAN» y «WhatsApp» llevan primero a su ajuste', () => {
    expect(ids('propina')[0]).toBe('registrar-propinas');
    expect(ids('DIAN')[0]).toBe('conexion-dian');
    expect(ids('WhatsApp')[0]).toBe('canales');
    expect(ids('WhatsApp')).toContain('pedido-whatsapp');
  });

  it('Conectores se encuentra por su nombre y por el anterior, «Canales» (QUI-1384)', () => {
    expect(ids('conectores')[0]).toBe('canales');
    expect(ids('canales')[0]).toBe('canales');
    expect(ids('sms')).toEqual(['conector-mensajes']);
    expect(ids('correo')).toEqual(jasmine.arrayContaining(['conector-correo', 'correo-bandeja']));
  });

  it('la conexión con inteligencia artificial se encuentra como la llama la gente (QUI-1385)', () => {
    for (const query of ['mcp', 'claude', 'chatgpt', 'inteligencia artificial mcp', 'llave']) {
      expect(ids(query)[0]).withContext(query).toBe('conector-ia');
    }
  });

  it('ignora tildes, mayúsculas y plurales', () => {
    expect(ids('NÓMINA')).toEqual(ids('nomina'));
    expect(ids('nomina')).toContain('ajustes-nomina');
    expect(ids('numeración')).toContain('numeraciones');
    expect(ids('metodos de envio')[0]).toBe('metodos-envio');
    expect(ids('propinas')[0]).toBe('registrar-propinas');
  });

  it('encuentra por el nombre y el lugar viejos', () => {
    expect(ids('logística')).toEqual(jasmine.arrayContaining(['stock-bajo', 'flujo-despacho']));
    expect(ids('personalización')).toContain('logo-negocio');
    expect(ids('apariencia')).toContain('colores');
    expect(ids('caja registradora')).toEqual(jasmine.arrayContaining(['cajas', 'habilitar-caja']));
    expect(ids('formatos de impresión')).toContain('plantillas');
    expect(ids('ubicaciones')).toContain('bodegas');
    expect(ids('planta')).toContain('planta');
    expect(ids('AIU')).toEqual(['perfiles-factura']);
    expect(ids('imprimir al cobrar')).toEqual(['plantillas']);
  });

  it('cada ajuste sale primero al escribir su nombre', () => {
    for (const entry of SETTINGS_ENTRIES) {
      expect(ids(entry.name)[0]).withContext(entry.name).toBe(entry.id);
    }
    expect(ids('Cajas')[0]).toBe('cajas');
  });

  // Copied from the screens of today, not from the catalog: what people read and type.
  const ON_SCREEN: Record<string, string> = {
    'Diseño del punto de venta': 'diseno-venta',
    'Diseño del punto de compra': 'diseno-compra',
    'Slug (URL)': 'direccion-web',
    'Código Postal': 'direccion-local',
    'Favicon de la app': 'icono-negocio',
    'Habilitar Horarios': 'horario-atencion',
    'Notificaciones en dispositivo': 'avisos-dispositivo',
    'Correos de avisos al personal': 'correos-personal',
    'Anónimas por Defecto': 'anonima-defecto',
    'Registrar ventas con código de vendedor': 'codigo-vendedor',
    'Exigir el código para registrar ventas': 'codigo-vendedor',
    'Habilitar Ventas por Peso': 'venta-peso',
    'Configuración de Báscula': 'venta-peso',
    'Requerir Email': 'cola-virtual',
    'Tamaño máximo de cola': 'cola-virtual',
    'Porcentaje sugerido (%)': 'propina-sugerida',
    'Habilitar Caja Registradora': 'habilitar-caja',
    'Requerir Sesión Activa': 'sesion-obligatoria',
    'Conteo Obligatorio al Cerrar': 'conteo-cierre',
    'Cierre de caja ciego': 'cierre-ciego',
    'Registrar Pagos No Efectivo': 'pagos-no-efectivo',
    'Múltiples Sesiones por Usuario': 'varias-sesiones',
    'Incluir productos vendidos en el cierre': 'productos-cierre',
    'Imprimir el listado de canceladas y devueltas en el cierre': 'canceladas-cierre',
    'Auto-crear Caja por Defecto': 'caja-defecto',
    'Límite Máximo de Descuento Combinado (%)': 'acumular-promociones',
    'Avisar al cliente': 'recordatorios-cuotas',
    'Política de cancelación': 'pedidos-programados',
    'Email al Cliente': 'recibo-correo',
    'Pie de Página': 'encabezado-pie',
    'Umbral de stock bajo': 'stock-bajo',
    'Origen de stock en el POS': 'origen-stock',
    'Permitir sobreventa': 'sobreventa',
    'Permitir sobre-uso de insumos': 'sobreuso-insumos',
    'Método de costeo': 'costeo-inventario',
    'Tiempo de preparación por defecto (minutos)': 'tiempo-preparacion',
    'Hora de cierre de tickets': 'cierre-tickets',
    'Marcar la orden como Entregada en vivo': 'flujo-despacho',
    'Modo de tarifa': 'tarifa-repartidor',
    'Validación de acceso en segundo plano': 'acceso-segundo-plano',
    '¿Permitir reagendamiento directo?': 'reagendar',
    '¿Permitir agendar antes del cobro?': 'agendar-sin-pago',
    'No permitir cerrar mesa sin pago': 'mesas-cobro',
    'Modo de escaneo QR': 'qr-mesas',
    'Cuándo se imprime la comanda': 'impresion-comandas',
    'Enviar a cocina al pedir': 'envio-cocina',
    'Este equipo imprime las comandas': 'envio-cocina',
    'Hora para marcar «No se presentó»': 'horas-hotel',
    'Tarifa Fontur (por mil)': 'reportes-huespedes',
    'Reservas de más por tipo de habitación': 'reservas-de-mas',
    'Minutos para pagar una reserva en línea': 'pago-reserva-linea',
    'Origen de cargos': 'origen-cargos',
    'Revisar la cuenta antes de facturar': 'revisar-cuenta',
    'Pedir una calificación privada': 'correos-huesped',
    'Whatsapp Checkout': 'pedido-whatsapp',
    'Enviar al cliente a WhatsApp al terminar': 'pedido-whatsapp',
    'Pedido por WhatsApp': 'pedido-whatsapp',
    'Permitir reseñas': 'resenas',
    'Mostrar variantes': 'variantes-linea',
    'Cantidad máxima por item': 'maximo-producto',
    'Expiración (horas)': 'vencimiento-carrito',
    'Activar filtros rápidos': 'filtros-rapidos',
    'Ocultar barra de seguimiento': 'ocultar-avance',
    'Slider Principal': 'diseno-linea',
    '¿Ofrece servicio a domicilio?': 'servicio-domicilio',
    'Pedidos por día (opcional)': 'pedidos-programados',
    'Texto para el cliente (opcional)': 'pedidos-programados',
    'Hora de cierre de tickets (0–23)': 'cierre-tickets',
    'Sobreventa y sobre-uso de insumos': 'sobreventa',
    Adiciones: 'usar-adiciones',
    'Largo del prefijo': 'venta-peso',
    'Escuchar previsualización': 'sonido-avisos',
    'Preguntas frecuentes': 'diseno-linea',
    'Sobre nosotros': 'diseno-linea',
    'Política de devoluciones': 'diseno-linea',
  };

  it('encuentra cada ajuste con la etiqueta que hoy se lee en su pantalla', () => {
    for (const [label, id] of Object.entries(ON_SCREEN)) {
      expect(ids(label).slice(0, 3)).withContext(label).toContain(id);
    }
  });

  it('encuentra datos fiscales, cotizaciones y los temas que escribe la gente', () => {
    expect(ids('datos fiscales')[0]).toBe('datos-fiscales');
    expect(ids('rut')[0]).toBe('datos-fiscales');
    expect(ids('cotización')[0]).toBe('perfiles-cotizacion');
    expect(ids('caja por defecto')[0]).toBe('caja-defecto');
    expect(ids('no se presentó')).toContain('horas-hotel');
    expect(ids('reservas de más')[0]).toBe('reservas-de-mas');
  });

  it('el envío de documentos soporte se encuentra como lo llama la gente (QUI-1511)', () => {
    for (const query of ['soporte', 'documento soporte', 'documentos soporte', 'enviar documento soporte']) {
      expect(ids(query)[0]).withContext(query).toBe('envio-documento-soporte');
    }
    expect(ids('soporte')).toContain('soporte-pago');
  });

  it('«pagos» abre Métodos de pago', () => {
    expect(ids('pagos')[0]).toBe('metodos-pago');
    expect(ids('Métodos de pago')[0]).toBe('metodos-pago');
    expect(ids('domicilio')[0]).toBe('servicio-domicilio');
  });

  it('«email» e «iva» llevan a lo que la gente espera', () => {
    expect(ids('email')[0]).toBe('correos-personal');
    expect(ids('email')).toContain('cola-virtual');
    expect(ids('iva')[0]).toBe('impuestos');
    expect(ids('iva')).toContain('datos-fiscales');
  });

  it('encuentra centros de costo y recepción de documentos', () => {
    expect(ids('centros de costo')[0]).toBe('ajustes-nomina');
    expect(ids('costo')[0]).toBe('costeo-inventario');
    expect(ids('recepción de documentos')[0]).toBe('recepcion-documentos');
    expect(ids('buzón de facturas')).toContain('recepcion-documentos');
  });

  it('las impresoras se encuentran por Vendix Print y por lo que la gente busca', () => {
    for (const query of ['impresoras', 'Vendix Print', 'vincular equipo', 'descargar', 'impresora cocina', 'impresora caja', 'PC']) {
      expect(ids(query)[0]).withContext(query).toBe('impresoras');
    }
    expect(ids('comanda')).toContain('impresoras');
    expect(ids('herramientas')).toContain('impresoras');
    expect(ids('impresora')).toContain('plantillas');
  });

  it('lo que se quiere hacer no impide encontrarlo', () => {
    expect(ids('cambiar logo')[0]).toBe('logo-negocio');
    expect(ids('agregar usuario')[0]).toBe('usuarios');
    expect(ids('crear caja')[0]).toBe('cajas');
  });

  it('el verbo del interruptor no impide encontrarlo', () => {
    expect(ids('habilitar propinas')).toEqual(ids('propinas'));
    expect(ids('permitir ventas anónimas')[0]).toBe('ventas-anonimas');
    expect(ids('permitir').length).toBeGreaterThan(0);
  });

  it('exige todas las palabras y no parte palabras por la mitad', () => {
    expect(ids('propina dian')).toEqual([]);
    expect(ids('ropina')).toEqual([]);
    expect(ids('')).toEqual([]);
    expect(ids('   ')).toEqual([]);
  });
});

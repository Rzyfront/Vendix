/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'node:crypto';
import { IMPORT_ENABLED_SCOPE } from 'src/domains/store/imports/contracts/import-decisions';
import { IMPORT_DEFERRED_KINDS, IMPORT_TARGET_KEYS } from 'src/domains/store/imports/contracts/imports-contract';
import { DefaultPanelUIService } from 'src/common/services/default-panel-ui.service';
import { excel, filasProducto, hojaProductos, hojaVentas } from './archivos';
import { anotarEvidencia, levantar, sha256, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, Importacion, mimeDe, type Tienda } from './tienda';

/**
 * u6-qa1 · nada de O2, O3 ni O4 se usa en B1, tampoco llamando la API
 * directamente (ODD §16.1, §18.4), y las vías viejas siguen igual (D4).
 */
describe('B1 · compuerta y vías viejas', () => {
  let e: EntornoB1;
  let t: Tienda;
  let base: Base;
  beforeAll(async () => {
    e = await levantar();
    t = await crearTienda(e);
    base = new Base(e, t);
  });
  afterAll(async () => e?.cerrar());

  const archivos = () => new Base(e, t).numero('SELECT count(*) FROM import_sources WHERE store_id = $1', [t.store_id]);

  it('G01 · formatos de otras entregas: cerrados por el formulario y por el enlace directo', async () => {
    const imp = await new Importacion(e, t).crear();
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const casos: [string, Buffer][] = [
      ['factura.pdf', pdf],
      ['foto.png', png],
      ['datos.json', Buffer.from('[{"nombre":"a"}]')],
      ['factura.xml', Buffer.from('<?xml version="1.0"?><Invoice/>')],
      ['fotos.zip', Buffer.from('504b0506000000000000000000000000000000000000', 'hex')],
      ['extracto.ofx', Buffer.from('OFXHEADER:100\n<OFX></OFX>')],
      ['mensaje.txt', Buffer.from('Hola, buenas tardes.\nTe paso la lista mañana, gracias.\n')],
      // El nombre no engaña a la compuerta.
      ['disfrazado.xlsx', pdf],
      ['disfrazado.csv', png],
    ];
    const visto: Record<string, unknown> = {};
    for (const [nombre, contenido] of casos) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(contenido)], { type: mimeDe({ nombre, contenido }) }), nombre);
      form.append('sha256', sha256(contenido));
      const res = await e.llamar('POST', imp.ruta('/sources'), { token: t.dueno.token, form });
      visto[nombre] = [res.status, res.body?.error_code];
      expect([nombre, res.status]).toEqual([nombre, 415]);
    }
    for (const [nombre, contenido] of casos.slice(0, 6)) {
      const res = await imp.pedir('POST', '/upload-url', { file_name: nombre, size_bytes: 6_000_000, mime: mimeDe({ nombre, contenido }), sha256: sha256(contenido) });
      expect([nombre, res.status]).toEqual([nombre, 415]);
    }
    expect(await archivos()).toBe(0);
    anotarEvidencia('G01', visto);
  });

  it('G02 · destinos y movimientos de otras entregas: cerrados al crear, mover, cambiar y responder una tarjeta', async () => {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('g2.xlsx', [hojaProductos(filasProducto(2, 'G2'))]));
    await imp.analizar();
    const id = imp.tabla('products').table_id;
    const apagados = Object.keys(IMPORT_DEFERRED_KINDS).filter((k) => (IMPORT_TARGET_KEYS as readonly string[]).includes(k));
    // Escrito a mano: lo único encendido en B1.
    expect(IMPORT_TARGET_KEYS.filter((k) => !apagados.includes(k)).sort()).toEqual(['customers', 'inventory_adjustments', 'products', 'suppliers']);
    const motivos: Record<string, unknown> = {};
    for (const target_key of apagados) {
      const mover = await imp.pedir('PATCH', `/tables/${id}/target`, { revision: imp.vista.revision, target_key });
      expect([target_key, mover.status]).toEqual([target_key, 422]);
      motivos[target_key] = [mover.body?.details?.reason ?? null, mover.body?.message];
      const manual = await imp.pedir('POST', '/tables', { revision: imp.vista.revision, target_key });
      expect([target_key, manual.status]).toEqual([target_key, 422]);
    }
    for (const movement of ['update', 'upsert', 'price_update']) {
      const res = await imp.pedir('PATCH', `/tables/${id}/movement`, { revision: imp.vista.revision, movement });
      expect([movement, res.status]).toEqual([movement, 422]);
      expect((await imp.pedir('PATCH', `/tables/${id}/target`, { revision: imp.vista.revision, target_key: 'products', movement })).status).toBe(422);
    }
    for (const movement of ['stock_count', 'stock_adjustment']) {
      expect((await imp.pedir('PATCH', `/tables/${id}/target`, { revision: imp.vista.revision, target_key: 'inventory_adjustments', movement })).status).toBe(422);
    }
    // Al crear la importación desde un módulo o con un movimiento apagado.
    const importaciones = () => base.numero('SELECT count(*) FROM import_runs WHERE store_id = $1', [t.store_id]);
    const crear = (context: unknown) => e.llamar('POST', 'store/imports', { token: t.dueno.token, json: { context } });
    const antes = await importaciones();
    const contextos: Record<string, unknown> = {};
    for (const module of apagados) {
      const res = await crear({ module });
      contextos[module] = [res.status, res.body?.details?.reason];
      expect([module, res.status, res.body?.details?.reason]).toEqual([module, 422, 'target_off']);
    }
    for (const movement of ['update', 'upsert', 'price_update', 'stock_count', 'stock_adjustment']) {
      const res = await crear({ module: 'products', movement });
      contextos[`products/${movement}`] = [res.status, res.body?.details?.reason];
      expect([movement, res.status, res.body?.details?.reason]).toEqual([movement, 422, 'movement_off']);
    }
    expect(await importaciones()).toBe(antes);
    // Control: con lo encendido, la misma llamada sí crea.
    expect((await crear({ module: 'products', movement: 'create' })).status).toBe(201);

    // Al responder una tarjeta con un valor que ella no ofrece.
    const cartas = await new Importacion(e, t).crear();
    await cartas.subir(await excel('g2-tarjetas.xlsx', [
      { nombre: 'Existencias', filas: [['Código', 'Cantidad'], ['G2-1', 5]] },
      { nombre: 'Hoja1', filas: [['Nombre', 'NIT'], ['Distribuidora Uno', '900123456'], ['Distribuidora Dos', '900123457']] },
    ]));
    await cartas.analizar();
    const abiertas = (await cartas.decisiones()).filter((d) => d.status === 'open');
    const respuestas: Record<string, unknown> = {};
    for (const [kind, valores] of [['movement', ['stock_count', 'stock_adjustment']], ['target', apagados]] as const) {
      const carta = abiertas.find((d) => d.kind === kind);
      expect([kind, !!carta]).toEqual([kind, true]);
      expect(carta.options.map((o: any) => o.value).filter((v: string) => (valores as readonly string[]).includes(v))).toEqual([]);
      for (const value of valores) {
        const res = await cartas.pedir('PATCH', `/decisions/${carta.id}`, { revision: cartas.vista.revision, value });
        respuestas[`${kind}/${value}`] = [res.status, res.body?.message];
        expect([kind, value, res.status]).toEqual([kind, value, 422]);
      }
    }
    expect((await cartas.decisiones()).filter((d) => d.status === 'open')).toEqual(abiertas);

    const ia = await imp.pedir('POST', '/ai-read', { revision: imp.vista.revision, mode: 'all' });
    expect([ia.status, ia.body?.details?.reason]).toEqual([409, 'ai_off']);
    await imp.ver();
    expect(imp.vista.tables.map((x: any) => [x.target, x.movement])).toEqual([['products', 'create']]);
    anotarEvidencia('G02', { motivos, contextos, respuestas });
  });

  it('G03 · deshacer: cerrado en la vista previa y al pedirlo', async () => {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('g3.xlsx', [hojaProductos(filasProducto(2, 'G3'))]));
    await imp.analizar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    expect(imp.vista.available_actions.filter((a: string) => /undo|revert/.test(a))).toEqual([]);
    for (const ruta of ['/revert/preview', '/revert', '/revert/approval']) {
      const res = await imp.pedir('POST', ruta, { scope: 'all' });
      expect([ruta, res.status]).toEqual([ruta, 409]);
      expect(res.body.details.reason).toBe('undo_off');
    }
    expect(await base.productos('G3%')).toBe(2);
    expect(await base.numero('SELECT count(*) FROM import_reverts WHERE store_id = $1', [t.store_id])).toBe(0);
    anotarEvidencia('G03', { acciones: imp.vista.available_actions });
  });

  it('G04 · una hoja de otra entrega (balance de prueba, empleados) queda fuera de alcance, no se carga', async () => {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('g4.xlsx', [
      hojaProductos(filasProducto(2, 'G4')),
      { nombre: 'Balance de prueba', filas: [['Código cuenta contable', 'Nombre cuenta contable', 'Saldo inicial', 'Movimiento débito', 'Movimiento crédito', 'Saldo final'], ['110505', 'Caja general', 100, 0, 0, 100], ['310505', 'Capital', 100, 0, 0, 100]] },
      { nombre: 'Empleados', filas: [['Empleado', 'Cédula', 'Cargo', 'Salario', 'Fecha de ingreso', 'EPS', 'Fondo de pensiones'], ['Rosa Díaz', '1020304050', 'Cajera', 1_500_000, '01/02/2026', 'Sura', 'Porvenir']] },
    ]));
    await imp.analizar();
    const asientos = (await base.asientos()).n;
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 5, created: 2, out_of_scope: 3 });
    expect(await base.numero('SELECT count(*) FROM employees WHERE organization_id = $1', [t.organization_id])).toBe(0);
    // Solo los dos del inventario de los productos.
    expect((await base.asentados(asientos + 2)).n).toBe(asientos + 2);
    anotarEvidencia('G04', { recuento: imp.vista.tally.total });
  });

  it('G07 · las demás rutas de otras entregas: cerradas con una importación lista para cargar', async () => {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('g7.xlsx', [hojaProductos(filasProducto(2, 'G7')), hojaVentas(3)]));
    await imp.analizar();
    expect(imp.vista.status).toBe('ready');
    const visto: Record<string, unknown> = {};
    const exigir = async (metodo: string, ruta: string, json: unknown, estado: number, motivo?: string) => {
      const res = await imp.pedir(metodo, ruta, json);
      visto[`${metodo} ${ruta.replace(/\/tables\/\d+/, '/tables/:id')}`] = [res.status, res.body?.error_code, res.body?.details?.reason ?? null];
      expect([ruta, res.status, res.body?.details?.reason]).toEqual([ruta, estado, motivo]);
    };
    const { revision } = imp.vista;
    await exigir('POST', '/ai-resume', { revision }, 409, 'ai_off');
    await exigir('POST', '/ai-resume', { revision, at_reset: true }, 409, 'ai_off');
    await exigir('GET', `/reverts/${randomUUID()}`, undefined, 409, 'undo_off');
    await exigir('POST', '/split', {}, 409, 'split_off');
    // En B1 estas rutas no existen: sus controladores no están registrados en ningún módulo (404 sin `error_code`).
    // Cuando O3 los registre, el 404 vendrá de que ninguna tabla de B1 tiene ese destino.
    for (const { table_id } of imp.vista.tables) {
      await exigir('GET', `/tables/${table_id}/document-lines`, undefined, 404);
      await exigir('POST', `/tables/${table_id}/handed-off`, {}, 404);
      await exigir('POST', `/tables/${table_id}/received-document`, {}, 404);
    }
    expect(imp.vista.tables).toHaveLength(2);
    await imp.ver();
    expect([imp.vista.status, imp.vista.revision, imp.vista.close_reason]).toEqual(['ready', revision, null]);
    expect(await base.numero('SELECT count(*) FROM received_documents WHERE store_id = $1', [t.store_id])).toBe(0);
    anotarEvidencia('G07', visto);
  });

  it('G08 · un Excel del chat de Vex no entra a una importación', async () => {
    const { contenido } = await excel('del-chat.xlsx', [hojaProductos(filasProducto(2, 'G8'))]);
    const clave = `vexi/${t.store_id}/${randomUUID()}.xlsx`;
    const mime = mimeDe({ nombre: 'del-chat.xlsx', contenido });
    expect((await fetch(`${e.s3.url}/aceptacion-b1/${clave}`, { method: 'PUT', headers: { 'content-type': mime }, body: new Uint8Array(contenido) })).status).toBe(200);
    const { rows } = await e.sql.query(
      `INSERT INTO ai_attachments (store_id, organization_id, user_id, s3_key, mime_type, size_bytes, original_name) VALUES ($1, $2, $3, $4, $5, $6, 'del-chat.xlsx') RETURNING id`,
      [t.store_id, t.organization_id, t.dueno.id, clave, mime, contenido.length],
    );
    const pedir = (imp: Importacion) => imp.pedir('POST', '/sources/vex-attachment', { attachment_id: `att_${rows[0].id}` });
    const imp = await new Importacion(e, t).crear();
    const antes = await archivos();
    const res = await pedir(imp);
    expect([res.status, res.body?.details?.reason]).toEqual([409, 'vex_off']);
    expect(await archivos()).toBe(antes);
    await imp.ver();
    expect(imp.vista.sources).toEqual([]);

    // Control: el adjunto es bueno. Con el alcance de O5 encendido, la misma llamada lo deja entrar.
    const alcance = IMPORT_ENABLED_SCOPE as { free_text: boolean };
    alcance.free_text = true;
    let control: number;
    try {
      control = (await pedir(imp)).status;
    } finally {
      alcance.free_text = false;
    }
    expect(control).toBe(201);
    expect(await archivos()).toBe(antes + 1);
    anotarEvidencia('G08', { b1: [res.status, res.body.details.reason], control_con_o5: control });
  });

  it('G05 · las vías viejas de productos y clientes siguen igual (D4)', async () => {
    const productos = await e.llamar('POST', 'store/products/bulk/upload', {
      token: t.dueno.token,
      json: { products: [{ name: 'Vía vieja', base_price: 1_000, sku: 'VV-1', cost_price: 400, stock_quantity: 6 }] },
    });
    expect([productos.status, productos.data?.successful]).toEqual([201, 1]);
    // La vía vieja SÍ actualiza lo que existe; el importador no la cambió.
    const otra = await e.llamar('POST', 'store/products/bulk/upload', { token: t.dueno.token, json: { products: [{ name: 'Vía vieja', base_price: 1_500, sku: 'VV-1' }] } });
    expect(otra.status).toBe(201);
    expect(await base.numero(`SELECT base_price FROM products WHERE store_id = $1 AND sku = 'VV-1'`, [t.store_id])).toBe(1_500);
    const clientes = await e.llamar('POST', 'store/customers/bulk/upload', {
      token: t.dueno.token,
      json: { customers: [{ first_name: 'Marta', last_name: 'Vieja', email: `marta-${t.slug}@vieja.test`, document_type: 'CC', document_number: '1098765432', phone: '3001234567' }] },
    });
    expect([clientes.status, clientes.data?.successful]).toEqual([201, 1]);
    expect(await base.clientes()).toBe(1);
    for (const ruta of ['store/products/bulk/template/download', 'store/customers/bulk/template/download', 'store/inventory/adjustments/bulk/template/download']) {
      const res = await e.llamar('GET', ruta, { token: t.dueno.token });
      expect([ruta, res.status, res.raw.subarray(0, 2).toString()]).toEqual([ruta, 200, 'PK']);
    }
    anotarEvidencia('G05', { productos: productos.data, clientes: clientes.data });
  });

  it('G06 · la ruta del menú viene encendida en el panel_ui por defecto', async () => {
    const panel = await e.servicio(DefaultPanelUIService).generatePanelUI('STORE_ADMIN');
    expect((panel as any).STORE_ADMIN?.settings_imports ?? (panel as any).panel_ui?.STORE_ADMIN?.settings_imports).toBe(true);
    const historial = await e.llamar('GET', 'store/imports/history', { token: t.dueno.token });
    expect(historial.status).toBe(200);
    anotarEvidencia('G06', { panel: 'settings_imports', historial: historial.status });
  });
});

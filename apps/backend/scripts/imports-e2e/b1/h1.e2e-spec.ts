import { excel, filasProducto, hojaProductos } from './archivos';
import { anotarEvidencia, levantar, type EntornoB1 } from './entorno';
import { Base, crearPersona, crearTienda, exigirCuadre, Importacion } from './tienda';

/**
 * u6-qa1 · H1 (u6-00b): una base creada solo con `migrate deploy`, como la de
 * producción, sin ningún seed. Se corre con `B1_DB=vendix_db_test`.
 */
describe('B1 · base sin seed', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  it('H1 · los permisos del importador llegan con las migraciones y dejan entrar a dueño, administrador y gerente', async () => {
    const roles = (
      await e.sql.query(
        `SELECT r.name, count(*)::int AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE p.name LIKE 'store:imports:%' AND r.organization_id IS NULL GROUP BY 1`,
      )
    ).rows;
    expect(Object.fromEntries(roles.map((r) => [r.name, r.n]))).toEqual({ owner: 5, admin: 4, manager: 3 });
    const t = await crearTienda(e, { sinCuentas: true });
    const visto: Record<string, unknown> = {};
    for (const rol of ['admin', 'manager'] as const) {
      const quien = await crearPersona(e, t, rol);
      const imp = await new Importacion(e, t, quien).crear();
      await imp.subir(await excel(`${rol}.xlsx`, [hojaProductos(filasProducto(2, rol.toUpperCase()).map((f) => f.slice(0, 3)), ['Código', 'Nombre', 'Precio'])]));
      await imp.analizar();
      visto[rol] = [imp.vista.status, imp.tabla('products').counts.create];
      expect(imp.tabla('products').counts.create).toBe(2);
      expect((await e.llamar('GET', 'store/imports/history', { token: quien.token })).status).toBe(200);
    }
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('dueno.xlsx', [hojaProductos(filasProducto(2, 'DU').map((f) => f.slice(0, 3)), ['Código', 'Nombre', 'Precio'])]));
    await imp.analizar();
    const res = await imp.confirmar();
    // Los permisos de Productos sí son del seed: sin ellos la carga se niega, no el importador.
    const deProductos = await new Base(e, t).numero(`SELECT count(*) FROM permissions WHERE name = 'store:products:create'`);
    visto.confirmar = [res.status, res.body?.error_code, `permiso de productos en la base: ${deProductos}`];
    anotarEvidencia('H1', visto);
    if (deProductos > 0) {
      expect(res.status).toBe(200);
      await imp.asentar();
      await exigirCuadre(imp, { recibidas: 2, created: 2 });
    } else expect([res.status, res.body?.error_code]).toEqual([403, 'SYS_FORBIDDEN_001']);
  });
});

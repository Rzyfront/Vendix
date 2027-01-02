// Aceptación de O2 (u6-qa2): la misma configuración de B1, con los casos de
// esta carpeta. Se corre con `correr.sh`.
const { jest: base } = require('../../../package.json');
const b1 = require('../b1/jest.b1.config.js');

module.exports = {
  ...b1,
  roots: ['<rootDir>', __dirname],
  // La de B1 no trae el conversor de los paquetes solo ESM (`oidc-provider`),
  // que `main.ts` carga desde que existe el módulo MCP.
  transform: { ...Object.fromEntries(Object.entries(base.transform).filter(([ruta]) => ruta.includes('node_modules'))), ...b1.transform },
};

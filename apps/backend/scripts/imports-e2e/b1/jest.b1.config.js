// Aceptación de B1 (u6-qa1). No es parte de ningún carril de CI: necesita las
// bases y el Redis desechables que deja `preparar.sh`. Se corre con `correr.sh`.
const path = require('path');
const isolated = require('../../../jest.isolated.config.js');

const client = process.env.B1_PRISMA_CLIENT;
module.exports = {
  ...isolated,
  rootDir: path.resolve(__dirname, '../../../src'),
  roots: ['<rootDir>', __dirname],
  testRegex: '\\.e2e-spec\\.ts$',
  // El registro de errores de Nest es parte de la evidencia: no se silencia.
  setupFilesAfterEnv: [],
  transform: { '^.+\\.ts$': isolated.transform['^.+\\.(t|j)s$'] },
  moduleNameMapper: {
    ...isolated.moduleNameMapper,
    // El cliente de esta rama; el compartido de node_modules puede ser de otra.
    ...(client ? { '^@prisma/client$': client } : {}),
  },
  ...(process.env.B1_CACHE ? { cacheDirectory: process.env.B1_CACHE } : {}),
  testTimeout: 180_000,
};

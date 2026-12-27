// `node -r`: los scripts de semilla usan el cliente Prisma de esta rama
// (B1_PRISMA_CLIENT) y no el compartido de node_modules.
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return resolve.call(this, request === '@prisma/client' ? process.env.B1_PRISMA_CLIENT : request, ...rest);
};

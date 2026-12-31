/**
 * QUI-1492 · Datos inventados del recorrido de fidelidad, sobre una base recién creada.
 * Reutiliza las semillas del proyecto y las tiendas de «Topes de consultas»: la tienda 4
 * (restaurante) es donde ocurre todo.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const BACKEND = join(__dirname, '../../../backend');
const SEEDS = join(BACKEND, 'prisma/seeds');

const STEPS: Array<[file: string, name: string]> = [
  ['default-templates', 'seedDefaultTemplates'],
  ['permissions-roles', 'seedPermissionsAndRoles'],
  ['system-payment-methods', 'seedSystemPaymentMethods'],
  ['organizations-stores', 'seedOrganizationsAndStores'],
  ['users', 'seedUsers'],
  ['inventory-locations', 'seedInventoryLocations'],
  ['ai-engine-apps', 'seedAIEngineApps'],
  ['subscription-plans', 'seedSubscriptionPlans'],
  ['print-templates', 'seedPrintTemplates'],
  ['fiscal-rule-sets', 'seedFiscalRuleSets'],
  ['domains', 'seedDomains'],
];

async function main(): Promise<void> {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.hostname !== 'localhost' || !url.pathname.endsWith('_test')) {
    throw new Error('Esta semilla solo corre en una base local de prueba.');
  }
  const db = new Client({ connectionString: url.href });
  await db.connect();
  const { getPrismaClient, disconnectPrisma } = await import(join(SEEDS, 'shared/client'));
  const prisma = getPrismaClient();
  const log = console.log;
  console.log = () => undefined;
  for (const [file, name] of STEPS) {
    const seed = await import(join(SEEDS, `${file}.seed`));
    await seed[name](prisma);
  }
  await db.query(
    `insert into ai_engine_configs(provider,sdk_type,label,model_id,base_url,api_key_ref,is_default,is_active,model_type)
     values ('Prueba','openai_compatible','prueba','prueba','http://ia.invalid/v1','sk-prueba',true,true,'text')`,
  );
  // Sin factura electrónica: las llaves del fixture no abren nada.
  await db.query(
    readFileSync(join(BACKEND, 'src/testing/query-budget/query-budget.fixture.sql'), 'utf8')
      .replace('__PIN__', 'x').replace('__CLAVE__', 'x').replace('__LLAVE__', 'x'),
  );
  const { seedDefaultPuc } = await import(join(SEEDS, 'default-puc.seed'));
  await seedDefaultPuc(2, prisma);
  await disconnectPrisma();
  await db.query(readFileSync(join(__dirname, 'seed.sql'), 'utf8'));
  await db.query('analyze');
  await db.end();
  console.log = log;
  console.log('Semilla lista');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

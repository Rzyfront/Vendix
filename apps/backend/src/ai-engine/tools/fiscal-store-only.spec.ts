import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { AIToolRegistry } from './ai-tool-registry';
import { createAccountingTools } from './domains/accounting.tools';
import { createFinanceOpsTools } from './domains/finance-ops.tools';
import { createFiscalTools } from './domains/fiscal.tools';
import { createInvoicingTools } from './domains/invoicing.tools';
import { createPayrollTools } from './domains/payroll.tools';
import { createPayrollVexTools } from './domains/payroll-vex.tools';
import { createReceivablesPayablesTools } from './domains/receivables-payables.tools';
import { createSettingsAdminTools } from './domains/settings-admin.tools';
import { createWithholdingTools } from './domains/withholding.tools';

/**
 * FV0 · TV0.9 (R7 · RV0.9, Q25 = B · DT-58) — Vex fiscal solo dentro de la
 * tienda: «en la organización no se ofrecen (las operaciones de la org siguen
 * siendo manuales)».
 *
 * El catálogo de herramientas solo se entrega por un controlador; el de la
 * organización es el conjunto de herramientas alcanzables desde un
 * controlador fuera de `store/`. Este spec lo calcula leyendo el código y
 * exige que esté vacío, y que todo turno de Vex corra como STORE_ADMIN.
 */

const SRC = join(__dirname, '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules') walk(full, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

const SOURCES = walk(SRC).map((file) => ({
  file: relative(SRC, file),
  text: readFileSync(file, 'utf8'),
}));

/** Lo que entrega el catálogo de herramientas (o ejecuta una herramienta). */
const CATALOG_ACCESS = /\bAIToolRegistry\b|\bAIAgentService\b/;

const controllerPath = (text: string) =>
  /@Controller\(\s*['"`]([^'"`]*)['"`]/.exec(text)?.[1] ?? null;

function buildFiscalRegistry(): AIToolRegistry {
  const deps = {} as any;
  const registry = new AIToolRegistry(deps);
  for (const factory of [
    createAccountingTools,
    createFinanceOpsTools,
    createFiscalTools,
    createInvoicingTools,
    createPayrollTools,
    createPayrollVexTools,
    createReceivablesPayablesTools,
    createSettingsAdminTools,
    createWithholdingTools,
  ]) {
    registry.registerMany(factory(deps));
  }
  return registry;
}

describe('Vex fiscal solo en la tienda · TV0.9', () => {
  const controllers = SOURCES.filter(
    (s) => s.file.endsWith('.controller.ts') && controllerPath(s.text) !== null,
  );

  it('hay herramientas fiscales y contables que proteger (el spec no pasa en vacío)', () => {
    const fiscal = buildFiscalRegistry()
      .getAll()
      .filter((t) => t.fiscalResponsibility);
    expect(fiscal.length).toBeGreaterThan(30);
  });

  it('todo controlador que entrega o ejecuta el catálogo de herramientas vive bajo store/', () => {
    const exposing = controllers.filter((c) => CATALOG_ACCESS.test(c.text));
    expect(exposing.map((c) => c.file)).toEqual(
      expect.arrayContaining(['domains/store/vex/vex.controller.ts']),
    );
    const outsideStore = exposing
      .filter((c) => !controllerPath(c.text)!.startsWith('store/'))
      .map((c) => `${c.file} → ${controllerPath(c.text)}`);
    expect(outsideStore).toEqual([]);
  });

  it('el catálogo de la organización está vacío: ningún archivo del dominio organización llega al registro ni a las fábricas de herramientas', () => {
    const orgFiles = SOURCES.filter((s) => s.file.startsWith('domains/organization/'));
    expect(orgFiles.length).toBeGreaterThan(0);
    const reaching = orgFiles
      .filter(
        (s) =>
          CATALOG_ACCESS.test(s.text) ||
          /ai-engine\/tools\/domains\//.test(s.text),
      )
      .map((s) => s.file);
    expect(reaching).toEqual([]);
  });

  it('Vex solo responde en store/vex, para dueño y administrador', () => {
    const vex = SOURCES.find((s) => s.file === 'domains/store/vex/vex.controller.ts')!;
    expect(controllerPath(vex.text)).toBe('store/vex');
    expect(vex.text).toMatch(/@Roles\(UserRole\.OWNER, UserRole\.ADMIN\)/);
  });

  it('todo turno de Vex en el worker corre con contexto de tienda (STORE_ADMIN), nunca de organización', () => {
    const processor = SOURCES.find(
      (s) => s.file === 'ai-engine/queue/processors/ai-agent.processor.ts',
    )!;
    const appTypes = [...processor.text.matchAll(/app_type:\s*'([A-Z_]+)'/g)].map(
      (m) => m[1],
    );
    expect(appTypes).toEqual(['STORE_ADMIN']);
    expect(processor.text).toMatch(/store_id: storeId/);
  });
});

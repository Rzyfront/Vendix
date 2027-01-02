import {
  DEFAULT_TOOL_VERSION,
  RegisteredTool,
} from '../tools/interfaces/tool.interface';
import { hashContract } from './sandbox-policy.service';

/**
 * F10 (T65) Code Mode allowlist: pure derivation shared by the release script
 * (`scripts/generate-codemode-allowlist.ts`), the snapshot spec and the policy.
 * Nothing here reads the environment, prompts or the database: the allowlist is
 * owned by the release and only changes through a reviewed regeneration.
 */

export const CODEMODE_ALLOWLIST_VERSION = 'codemode-readonly-v1';

export interface CodeModeAllowlistEntry {
  name: string;
  domain: string;
  version: string;
  /** Permissions the tool declares, sorted. At least one. */
  permissions: readonly string[];
  /** `hashContract(tool.parameters)`: parameters pinned like the Deno audit. */
  parameters_hash: string;
}

/**
 * Read-only tools that STILL must not reach a script because they call a third
 * party, persist an artifact, or go back out over HTTP. One reason per entry;
 * adding a tool here is a reviewed change, like the generated file itself.
 */
export const CODEMODE_EXCLUDED: Readonly<Record<string, string>> = Object.freeze({
  get_dian_status: 'DIAN-facing operational status (certificate and emission state)',
  get_production_readiness: 'DIAN production checklist evaluated against the tax authority setup',
  get_payroll_dian_status:
    'queries the DIAN provider with the stored CUNE and syncs the payroll state',
  get_payment_status: 'may query the payment gateway for the live state of a payment',
  get_protected_payments:
    'the answer names people and sales of several stores; it is told as is, not scripted',
  find_loyalty_card: 'names customers with their stamps; it is told as is, not scripted',
  list_expiring_loyalty_rewards: 'names customers with their rewards; it is told as is, not scripted',
  workflows_diagnose_replies:
    'returns excerpts of what customers wrote; it is told as is, not scripted',
  semantic_search: 'calls the AI embedding model to vectorize the query',
  quote_shipping: 'geocoding and routing providers are consulted to price the shipment',
  list_shipping_config:
    'check_buyer forward-geocodes the buyer address and asks the routing provider for the distance',
  get_route_map:
    'geocodes stops without coordinates through the external geocoder and saves them to addresses',
  analyze_report: 'goes back out over HTTP to the API (loopback fetch), outside the registry ALS',
  export_report: 'loopback HTTP fetch that also uploads a file artifact',
  get_report: 'loopback HTTP fetch of the report endpoints, outside the registry ALS',
  get_pila_flatfile: 'generates a file artifact instead of reading rows',
  // Read-only since FV0 but never script material (the list was stale on develop):
  export_payroll_ach: 'generates the ACH bank file and uploads the artifact to storage',
  migrate_fiscal_scope:
    'fixed refusal that points to the organization panel; reads no rows a script could use',
  // FV2 · TV2: Vex exports build an XLSX and upload it to S3.
  export_journal_entries: 'builds an XLSX and uploads the file artifact to S3',
  export_subsidiary_ledger: 'builds an XLSX and uploads the file artifact to S3',
  // FV5 · TV5: exógena exportada a XLSX y subida a S3.
  export_exogenous_report: 'builds an XLSX and uploads the file artifact to S3',
  // FV4 · TV4: the receivables export builds an XLSX and uploads it to S3.
  export_receivables_report: 'builds an XLSX and uploads the file artifact to S3',
  // FV3 · TV3 and FV6 · TV6 (QUI-1147): payroll and cost-center exports build
  // the file and upload it to S3, like the other Vex exports above.
  export_payroll_report: 'builds an XLSX or PDF payroll report and uploads the file artifact to S3',
  export_paystub_pdf: 'builds the employee paystub PDF and uploads the file artifact to S3',
  export_cost_center_report: 'builds an XLSX and uploads the file artifact to S3',
  // FV8 · TV8: plantilla subida a S3; revisión del archivo en una sesión Redis.
  download_fiscal_import_template:
    'builds an XLSX template and uploads the file artifact to S3',
  prepare_fiscal_import:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  list_entry_failures:
    'listUnresolved filters by organization and store since FQ1 (withoutScope() plus explicit tenant where); reopening in codemode waits for FV0 with its own test',
  get_employee_fiscal_profile:
    'queries via withoutScope() filtering only by organization_id',
  list_tables:
    'passing table_id returns the table QR (public token and image); read-only since getExistingQr(), kept out until it has its own codemode test',
  get_crm_pipeline:
    'listPipelines() calls ensureDefaultCrmPipeline(), inserting default CRM pipeline and stages',
  get_store_settings:
    'getSettings() calls ensureDefaults() and lazily updates store_settings JSON in the database',
  vex_design_read:
    'reads the ephemeral app-builder draft bound to an active design-chat conversation',
  vex_wa_template_read:
    'reads the ephemeral WhatsApp-template draft bound to an active «Diseñar con Vex» conversation',
  vex_flow_read:
    'reads the ephemeral flow-editor draft bound to an active «Diseñar con Vex» conversation',
  vex_print_template_read:
    'reads the ephemeral print-template draft bound to an active «Diseñar con Vex» conversation',
  vex_print_template_list_images:
    'lists the store gallery for the print-template draft bound to an active «Diseñar con Vex» conversation',
  vex_email_read:
    'reads the ephemeral email-designer draft bound to an active «Diseñar con Vex» conversation',
  vex_render_import_handoff:
    'leaves a block in the active Vex conversation, and opens by delivery phase (permissionCheck), which this allowlist does not evaluate',
  import_status:
    'reads the draft of an import and the live AI balance, and opens by delivery phase (permissionCheck), which this allowlist does not evaluate',
  check_payment:
    'reads a chat attachment, may charge the receipt reading, stores the query and draws its card',
  // Vex bulk-import F3: read chat attachments and stage ephemeral Redis dry-run sessions
  bulk_products:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_customers:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_suppliers:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_menu_items:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_recipes:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_services:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_employees:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
  bulk_memberships:
    'reads chat attachments and stages an ephemeral Redis bulk-import dry-run session',
});

/** Shape every allowlisted tool must hold, today (generation) and live (policy). */
export function codeModeShapeOk(tool: RegisteredTool | undefined): boolean {
  return !!(
    tool &&
    tool.readOnly === true &&
    !tool.clientSide &&
    !tool.requiresConfirmation &&
    !tool.irreversible &&
    typeof tool.handler === 'function' &&
    Array.isArray(tool.requiredPermissions) &&
    tool.requiredPermissions.length > 0 &&
    tool.access !== 'public' &&
    !tool.name.startsWith('ui_')
  );
}

export function codeModeEntryFor(tool: RegisteredTool): CodeModeAllowlistEntry {
  return {
    name: tool.name,
    domain: tool.domain,
    version: tool.version ?? DEFAULT_TOOL_VERSION,
    permissions: [...(tool.requiredPermissions ?? [])].sort(),
    parameters_hash: hashContract(tool.parameters),
  };
}

/** Whether a live tool is a candidate for the allowlist (shape + not excluded). */
export function codeModeCandidate(tool: RegisteredTool | undefined): boolean {
  return codeModeShapeOk(tool) && !Object.prototype.hasOwnProperty.call(CODEMODE_EXCLUDED, tool!.name);
}

/**
 * Builds the allowlist from tool definitions, sorted by name. Throws when two
 * definitions share a name but differ in what the allowlist pins.
 */
export function deriveCodeModeAllowlist(
  tools: readonly RegisteredTool[],
): CodeModeAllowlistEntry[] {
  const byName = new Map<string, CodeModeAllowlistEntry>();
  for (const tool of tools) {
    if (!codeModeCandidate(tool)) continue;
    const entry = codeModeEntryFor(tool);
    const known = byName.get(entry.name);
    if (known && JSON.stringify(known) !== JSON.stringify(entry))
      throw new Error(`Conflicting definitions for tool ${entry.name}`);
    byName.set(entry.name, entry);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Exact text of `codemode-allowlist.generated.ts` for a derived list. */
export function renderCodeModeAllowlist(
  entries: readonly CodeModeAllowlistEntry[],
): string {
  const rows = entries
    .map(
      (e) =>
        `  { name: '${e.name}', domain: '${e.domain}', version: '${e.version}', permissions: [${e.permissions
          .map((p) => `'${p}'`)
          .join(', ')}], parameters_hash: '${e.parameters_hash}' },`,
    )
    .join('\n');
  return `// GENERATED by apps/backend/scripts/generate-codemode-allowlist.ts. DO NOT EDIT.
// Regenerate after any change to a read-only tool and review the diff: this list
// is what a Code Mode script may ever call. Never extend it from env, prompts or DB.
import type { CodeModeAllowlistEntry } from './codemode-allowlist.derive';

export const CODEMODE_ALLOWLIST: readonly CodeModeAllowlistEntry[] = Object.freeze([
${rows}
]);
`;
}

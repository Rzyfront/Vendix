/**
 * vendix.workflow/v1 — triggers as nodes (QUI-1258): where each one enters,
 * whom it is about (anti-duplicates) and which data it brings to the steps.
 *
 * Copied byte for byte into libs/shared-types/workflows/ (canonical),
 * apps/backend/src/common/workflows/contract/ and
 * apps/frontend/src/app/shared/workflows/contract/. Parity is enforced by
 * workflow-contract.parity.spec.ts (backend).
 */
import {
  WORKFLOW_EVENT_CATALOG,
  WorkflowDefinitionV1,
  WorkflowEventSpec,
  WorkflowOncePerSpec,
  WorkflowStageDef,
  WorkflowTriggerDef,
  WorkflowTriggerKey,
} from "./workflow-contract";
import { parseExpression } from "./workflow-expression";
import { WORKFLOW_TOKEN_PATTERN, findStage, startStage } from "./workflow-runtime";

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/* ------------------------------------------------------------------ */
/* Identity and entry                                                  */
/* ------------------------------------------------------------------ */

/** Entry of the registry a saved trigger belongs to. */
export function triggerCatalogKey(trigger: WorkflowTriggerDef): WorkflowTriggerKey {
  return trigger.kind === "event" ? trigger.event : trigger.kind;
}

export function triggerSpec(key: string): WorkflowEventSpec | undefined {
  return Object.prototype.hasOwnProperty.call(WORKFLOW_EVENT_CATALOG, key)
    ? (WORKFLOW_EVENT_CATALOG as Record<string, WorkflowEventSpec>)[key]
    : undefined;
}

export function triggerLabel(trigger: WorkflowTriggerDef): string {
  return triggerSpec(triggerCatalogKey(trigger))?.label ?? triggerCatalogKey(trigger);
}

/** Stage where the requests of a trigger enter (`to`, else the start stage). */
export function triggerStage(
  def: WorkflowDefinitionV1,
  trigger: WorkflowTriggerDef | undefined,
): WorkflowStageDef | undefined {
  return trigger?.to ? findStage(def, trigger.to) : startStage(def);
}

/**
 * Whether a person may start the flow. A flow saved before QUI-1258 (no
 * `entry`) always allows it, whatever its triggers: it did before.
 */
export function allowsManualStart(def: WorkflowDefinitionV1): boolean {
  if (!def.entry || !def.triggers) return true;
  return def.triggers.some((t) => t.kind === "manual");
}

/**
 * Gives a definition without entry rules the explicit ones it lacks: its
 * manual start (always available until now) and the anti-duplicates window.
 * New flows take the default; a saved flow opened in the editor takes 0, so
 * it keeps starting exactly as before.
 */
export function withEntryRules(
  def: WorkflowDefinitionV1,
  noRepeatHours: number,
): WorkflowDefinitionV1 {
  const triggers = def.triggers ?? [];
  // Drafts arrive in any shape; a broken one stays for the validator.
  if (def.entry || !Array.isArray(triggers)) return def;
  return {
    ...def,
    triggers: triggers.some((t) => t?.kind === "manual")
      ? triggers
      : [{ kind: "manual" }, ...triggers],
    entry: { no_repeat_hours: noRepeatHours },
  };
}

/* ------------------------------------------------------------------ */
/* Anti-duplicates                                                     */
/* ------------------------------------------------------------------ */

export interface WorkflowEntryClaim {
  entity: string;
  /** Identifying values joined with ":". */
  key: string;
}

/** `once_per` of a trigger in this flow; empty when the rule does not apply. */
function onceRules(def: WorkflowDefinitionV1, triggerKey: string): readonly WorkflowOncePerSpec[] {
  if (!def.entry || !(def.entry.no_repeat_hours > 0)) return [];
  if (
    triggerKey === "whatsapp.message_received" &&
    def.stages.some((s) => s.type === "ai_agent")
  ) {
    return [];
  }
  return triggerSpec(triggerKey)?.once_per ?? [];
}

/** Different events of a flow that count the same customer or record. */
export interface WorkflowSharedOnce {
  /** «la misma venta», «la misma sesión de caja»… */
  label: string;
  /** Indexes in `triggers`; at least two. */
  triggers: number[];
}

/**
 * Events that keep each other out while «no repetir» is on: opening and
 * closing a cash session are the same session, so only the first one enters.
 */
export function sharedOncePer(def: WorkflowDefinitionV1): WorkflowSharedOnce[] {
  const groups = new Map<string, { label: string; keys: Set<string>; triggers: number[] }>();
  (def.triggers ?? []).forEach((t, index) => {
    const key = triggerCatalogKey(t);
    for (const once of onceRules(def, key)) {
      const group = groups.get(once.entity) ?? { label: once.label, keys: new Set<string>(), triggers: [] };
      group.keys.add(key);
      group.triggers.push(index);
      groups.set(once.entity, group);
    }
  });
  return [...groups.values()]
    .filter((g) => g.keys.size > 1)
    .map(({ label, triggers }) => ({ label, triggers }));
}

/** «Caja abierta» y «Caja cerrada»: why only the first one enters. */
export function sharedOnceText(def: WorkflowDefinitionV1, shared: WorkflowSharedOnce): string {
  const names = [...new Set(shared.triggers.map((i) => `«${triggerLabel(def.triggers![i])}»`))];
  const hours = def.entry?.no_repeat_hours ?? 0;
  return `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]} cuentan ${shared.label}: con «No repetir» en ${hours} ${hours === 1 ? "hora" : "horas"}, solo entra el primero que llegue. Para que entren todos, apaga la regla o usa un flujo por evento.`;
}

/**
 * Customers or records a start is about, sorted so two starts always take
 * them in the same order. Empty: the rule does not apply to this start (off,
 * a flow saved before it, a trigger without `once_per`, or an event that does
 * not say whom it is about).
 *
 * A WhatsApp message to a flow with «Responder con IA» is one more turn of
 * the same conversation, not the customer entering again: always passes.
 */
export function entryClaims(
  def: WorkflowDefinitionV1,
  triggerKey: string,
  context: Readonly<Record<string, unknown>>,
): WorkflowEntryClaim[] {
  const claims: WorkflowEntryClaim[] = [];
  for (const once of onceRules(def, triggerKey)) {
    const values = once.keys.map((k) => {
      const v = context[k];
      return v === null || v === undefined ? "" : String(v).trim().toLowerCase();
    });
    if (values[0] === "") continue;
    claims.push({ entity: once.entity, key: values.join(":") });
  }
  return claims.sort((a, b) =>
    `${a.entity}|${a.key}` < `${b.entity}|${b.key}` ? -1 : 1,
  );
}

/* ------------------------------------------------------------------ */
/* Data each trigger brings                                            */
/* ------------------------------------------------------------------ */

/** The record of the request; only some triggers say which one. */
export const WORKFLOW_DATA_SUBJECT = "instance.subject_id";
/** The WhatsApp chat of the request: only a WhatsApp message brings it. */
export const WORKFLOW_DATA_CHAT = "instance.chat";

/** Actions on the chat of the request (it never comes from an input). */
const CHAT_ACTIONS: readonly string[] = ["vendix.whatsapp.handoff", "vendix.whatsapp.end_turn"];

/** A step uses a piece of data that some of its triggers do not bring. */
export interface WorkflowTriggerDataGap {
  stage_key: string;
  /** Field key, `instance.subject_id` or `instance.chat`. */
  data: string;
  /** Indexes in `triggers` of the ones that leave it empty. */
  missing: number[];
}

/** Stages a request may go to right after `stage`. */
function nextStages(stage: Json): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string") out.push(v);
  };
  for (const t of arr(stage["transitions"])) if (isObj(t)) add(t["to"]);
  for (const g of arr(stage["guards"])) if (isObj(g)) add(g["redirect_to"]);
  const ai = stage["ai"];
  if (isObj(ai) && isObj(ai["on_error"])) add(ai["on_error"]["route_to"]);
  for (const a of hookActions(stage)) {
    if (isObj(a["on_error"])) add(a["on_error"]["route_to"]);
  }
  return out;
}

const HOOKS = ["on_enter", "on_submit", "on_complete", "on_exit"] as const;

function hookActions(stage: Json): Json[] {
  return HOOKS.flatMap((h) => arr(stage[h])).filter(isObj);
}

/** Fields a stage fills (person, AI, actions, child flows). */
function writesOf(stage: Json): Set<string> {
  const out = new Set<string>();
  const addAll = (v: unknown) =>
    arr(v).forEach((k) => typeof k === "string" && out.add(k));
  if (isObj(stage["form"])) addAll(stage["form"]["fields"]);
  if (isObj(stage["parallel"])) {
    for (const b of arr(stage["parallel"]["branches"])) {
      if (isObj(b) && isObj(b["form"])) addAll(b["form"]["fields"]);
    }
  }
  const ai = stage["ai"];
  if (isObj(ai)) addAll([...arr(ai["outputs"]), ai["confidence_field"]]);
  if (isObj(stage["subflow"]) && isObj(stage["subflow"]["output"])) {
    addAll(Object.keys(stage["subflow"]["output"]));
  }
  for (const a of hookActions(stage)) {
    if (a["action"] === "set_field") addAll([a["field"]]);
    if (isObj(a["output"])) addAll(Object.keys(a["output"]));
  }
  return out;
}

/**
 * Data a stage reads: `{{…}}` variables, condition rules, AI inputs, dates and
 * assignees taken from a field. A rule that asks whether a field is empty is
 * the way to handle missing data, so it does not count.
 */
function readsOf(stage: Json): Set<string> {
  const out = new Set<string>();
  for (const key of [
    "assignee",
    "due",
    "transitions",
    "guards",
    "wait",
    "loop",
    "subflow",
    "ai",
    "agent",
    "parallel",
    ...HOOKS,
  ]) {
    readData(stage[key], out);
  }
  if (
    stage["type"] === "ai_agent" ||
    hookActions(stage).some((a) => CHAT_ACTIONS.includes(String(a["action"])))
  ) {
    out.add(WORKFLOW_DATA_CHAT);
  }
  if (isObj(stage["ai"])) {
    arr(stage["ai"]["inputs"]).forEach((k) => typeof k === "string" && out.add(k));
  }
  return out;
}

/**
 * Data a stage reads as the request enters, before anybody fills its form:
 * the `on_enter` actions, the assignees and the due date. Only an earlier
 * `set_field` of the same list is already there.
 */
function entryReadsOf(stage: Json): Set<string> {
  const out = new Set<string>();
  const written = new Set<string>();
  const read = (v: unknown) => {
    const found = new Set<string>();
    readData(v, found);
    for (const data of found) if (!written.has(data)) out.add(data);
  };
  for (const a of arr(stage["on_enter"])) {
    read(a);
    if (isObj(a) && a["action"] === "set_field" && typeof a["field"] === "string") {
      written.add(a["field"]);
    }
  }
  read(stage["assignee"]);
  read(stage["due"]);
  if (isObj(stage["parallel"])) {
    for (const b of arr(stage["parallel"]["branches"])) if (isObj(b)) read(b["assignee"]);
  }
  return out;
}

/** Adds to `out` the data read anywhere inside `value`. */
function readData(value: unknown, out: Set<string>): void {
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(new RegExp(WORKFLOW_TOKEN_PATTERN.source, "g"))) {
        if (m[1].startsWith("fields.")) out.add(m[1].slice("fields.".length));
        else if (m[1] === WORKFLOW_DATA_SUBJECT) out.add(WORKFLOW_DATA_SUBJECT);
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) {
      const op = v["op"];
      if (
        typeof v["field"] === "string" &&
        v["action"] !== "set_field" &&
        op !== "is_empty" &&
        op !== "is_not_empty"
      ) {
        out.add(v["field"]);
      }
      for (const [k, child] of Object.entries(v)) if (k !== "output") walk(child);
    }
  };
  walk(value);
}

/** Fields a computed field is made of (computed fields inside included). */
function sourcesOf(def: Json): (key: string) => string[] {
  const compute = new Map<string, string[]>();
  for (const f of arr(def["fields"])) {
    if (!isObj(f) || typeof f["key"] !== "string" || f["compute"] === undefined) continue;
    const parsed = parseExpression(f["compute"]);
    if (parsed.ok) compute.set(f["key"], [...parsed.expr.refs]);
  }
  const expand = (key: string, seen: Set<string>): string[] => {
    const refs = compute.get(key);
    if (!refs || seen.has(key)) return [key];
    seen.add(key);
    return refs.flatMap((r) => expand(r, seen));
  };
  return (key) => expand(key, new Set());
}

interface TriggerReach {
  index: number;
  entry: string;
  brings: (data: string) => boolean;
}

/**
 * Answers which triggers of a flow leave a piece of data empty at a step. A
 * field counts only when some trigger fills it through its `map`: the rest of
 * the fields are filled along the flow, whoever started it. Reads drafts of
 * any shape and never throws.
 */
export class WorkflowTriggerData {
  private readonly stages = new Map<string, Json>();
  private readonly next = new Map<string, string[]>();
  private readonly writes = new Map<string, Set<string>>();
  private readonly triggers: TriggerReach[] = [];
  /** Data at least one trigger of the flow brings. */
  readonly supplied = new Set<string>();
  private readonly sources: (key: string) => string[];

  constructor(definition: unknown) {
    const def = isObj(definition) ? definition : {};
    let start = "";
    for (const s of arr(def["stages"])) {
      if (!isObj(s) || typeof s["key"] !== "string") continue;
      this.stages.set(s["key"], s);
      this.next.set(s["key"], nextStages(s));
      this.writes.set(s["key"], writesOf(s));
      if (s["start"] === true && !start) start = s["key"];
    }
    this.sources = sourcesOf(def);
    const subject = isObj(def["subject"]) ? def["subject"]["type"] : undefined;
    const hasSubject = typeof subject === "string" && subject !== "none";
    arr(def["triggers"]).forEach((t, index) => {
      if (!isObj(t)) return;
      const entry = typeof t["to"] === "string" ? t["to"] : start;
      if (!this.stages.has(entry)) return;
      const map = isObj(t["map"]) ? Object.keys(t["map"]) : [];
      const bringsSubject =
        hasSubject &&
        (t["kind"] === "manual" ||
          (t["kind"] === "record_date" && subject === "custom_record") ||
          (t["kind"] === "event" &&
            triggerSpec(String(t["event"]))?.subject?.type === subject));
      map.forEach((k) => this.supplied.add(k));
      const bringsChat = t["kind"] === "event" && t["event"] === "whatsapp.message_received";
      if (bringsChat) this.supplied.add(WORKFLOW_DATA_CHAT);
      if (bringsSubject) this.supplied.add(WORKFLOW_DATA_SUBJECT);
      this.triggers.push({
        index,
        entry,
        // The body of a webhook may carry any field of the flow.
        brings: (data) =>
          data === WORKFLOW_DATA_SUBJECT
            ? bringsSubject
            : data === WORKFLOW_DATA_CHAT
              ? bringsChat
              : t["kind"] === "webhook" || map.includes(data),
      });
    });
  }

  /** Triggers that may reach `stageKey` with `data` still empty. */
  missingAt(stageKey: string, data: string): number[] {
    const out = new Set<number>();
    // A key that is not a computed field is its own source.
    for (const source of this.sources(data)) {
      if (!this.supplied.has(source)) continue;
      for (const t of this.triggers) {
        if (!t.brings(source) && this.reaches(t.entry, stageKey, source)) out.add(t.index);
      }
    }
    return [...out].sort((a, b) => a - b);
  }

  /** Every step that uses data some of its triggers do not bring. */
  gaps(): WorkflowTriggerDataGap[] {
    const out: WorkflowTriggerDataGap[] = [];
    if (this.triggers.length < 2) return out;
    for (const [stage_key, stage] of this.stages) {
      const own = this.writes.get(stage_key)!;
      const atEntry = entryReadsOf(stage);
      for (const data of readsOf(stage)) {
        // What the stage fills by itself arrives too late for its entry.
        if (own.has(data) && !atEntry.has(data)) continue;
        const missing = this.missingAt(stage_key, data);
        if (missing.length > 0) out.push({ stage_key, data, missing });
      }
    }
    return out;
  }

  /** A path from `entry` to `target` along which nobody fills `data`. */
  private reaches(entry: string, target: string, data: string): boolean {
    const seen = new Set<string>([entry]);
    const queue = [entry];
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (key === target) return true;
      if (this.writes.get(key)?.has(data)) continue;
      for (const to of this.next.get(key) ?? []) {
        if (!seen.has(to) && this.stages.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    return false;
  }
}

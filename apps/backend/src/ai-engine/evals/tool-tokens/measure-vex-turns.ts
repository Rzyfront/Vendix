/**
 * Before/after of a whole Vex message (QUI-1474). Same offline rules as
 * measure-tool-tokens.ts (real registry, real router, no model, DB or network),
 * with what that baseline leaves out: the LEXICAL ranker the product uses (RRF,
 * no vectors), the plan and playbook tools, the history of a follow-up, a missed
 * tool, the compaction of long results and the reusable prefix between rounds.
 *
 *   npx ts-node --transpile-only --project tsconfig.json -r tsconfig-paths/register \
 *     src/ai-engine/evals/tool-tokens/measure-vex-turns.ts --out <file.json> [--compare <before.json>]
 *
 * The bank has no result over 6.000 characters, where the compaction starts, so
 * `long` repeats the tasks that list rows with LONG_ROWS rows each, once when
 * the first rows answer and once when the whole list is needed.
 *
 * It only calls APIs that exist on both sides, so the same file runs over the
 * previous code to get the "before". ESTIMATES in bytes, never provider tokens.
 */
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { Logger } from '@nestjs/common';
import { AIToolRegistry } from '../../tools/ai-tool-registry';
import { ToolRouterService } from '../../tools/tool-router.service';
import { collectToolCatalog } from '../../tools/tool-catalog.test-helper';
import {
  localToolRanking,
  localToolScores,
  ToolDocument,
} from '../../tools/tool-catalog';
import { isForeignSurfaceTool } from '../../tools/surface-tools';
import {
  compactRecoverableToolResult,
  readArtifactPage,
} from '../../context/tool-result-compaction';
import type {
  AIMessage,
  AIToolDefinition,
} from '../../interfaces/ai-provider.interface';
import {
  BankTask,
  ResultFixture,
  assertBank,
  fixtureResult,
} from './tool-token-metrics';

/** What production sends besides tools and the index (rules + context), rounded. */
const SYSTEM_BYTES = 13_000;
/** Rows of every list in the long-result cases. */
const LONG_ROWS = 60;
/** Conversation text a follow-up carries (assumption). */
const HISTORY_BYTES = 3_000;

const size = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');
/** The chat of Vex asks for the lean set; the previous code ignores the option. */
const LEAN: { lean: true } = { lean: true };
const read = <T>(name: string): T =>
  JSON.parse(readFileSync(resolve(__dirname, name), 'utf8')) as T;

/** Mirror of KnowledgeSearchService without vectors: RRF over real evidence. */
const lexicalRanker = {
  rank: (
    query: string,
    docs: ToolDocument[],
    _scope: string,
    domain?: string,
  ) => {
    const names = localToolRanking(query, docs, domain);
    const evidence = localToolScores(query, docs, domain);
    const scores = Object.fromEntries(
      names
        .filter((n) => (evidence.get(n) ?? 0) > 0)
        .map((n, i) => [n, 1 / (61 + i)]),
    );
    return Promise.resolve({
      names,
      degraded: [],
      scores,
      coverage: 1,
      source: 'lexical_local',
    });
  },
};

function commonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

interface Measure {
  rounds: number;
  input: number;
  /** Input when a compacted result without data costs one more read round. */
  input_with_reads: number;
  tools_first: number;
  tools_bytes_first: number;
  /** Bytes of rounds 2..n that repeat the previous round from its start. */
  reusable: number;
  resent: number;
  misses: number;
  oracle: number;
}

async function measureTask(
  router: ToolRouterService,
  authorized: AIToolDefinition[],
  digest: string,
  fixtures: Record<string, ResultFixture>,
  task: BankTask,
  history: string[],
  /** Collects the serialized tool list of every round. */
  lists: string[] = [],
  /** Long lists: the question needs the first rows (`start`) or all (`whole`). */
  long?: 'start' | 'whole',
): Promise<Measure> {
  const session = router.createSession(task.message, 'measure', [], 'vex', {
    history,
    ...LEAN,
  });
  router.enableSessionDiscovery(session, { playbooks: true });
  const messages: AIMessage[] = [
    { role: 'system', content: 'x'.repeat(SYSTEM_BYTES) },
    { role: 'system', content: digest },
    ...(history.length
      ? [{ role: 'assistant' as const, content: 'x'.repeat(HISTORY_BYTES) }]
      : []),
    { role: 'user', content: task.message },
  ];
  const out: Measure = {
    rounds: 0,
    input: 0,
    input_with_reads: 0,
    tools_first: 0,
    tools_bytes_first: 0,
    reusable: 0,
    resent: 0,
    misses: 0,
    oracle: new Set(task.oracle.groups.flat().map((c) => c.tool)).size,
  };
  let previous = '';
  const infer = async (): Promise<Set<string>> => {
    const selection = await router.select(session, authorized, true, false);
    const tools = JSON.stringify(selection.definitions);
    lists.push(tools);
    const wire = tools + JSON.stringify(messages);
    const bytes = Buffer.byteLength(wire, 'utf8');
    if (!out.rounds) {
      out.tools_first = selection.definitions.length;
      out.tools_bytes_first = size(selection.definitions);
    } else {
      out.resent += previous.length;
      out.reusable += Math.min(commonPrefix(previous, wire), previous.length);
    }
    previous = wire;
    out.rounds++;
    out.input += bytes;
    out.input_with_reads += bytes;
    return new Set(selection.definitions.map((d) => d.function.name));
  };
  let id = 0;
  const reply = (
    calls: Array<{ name: string; args: unknown; result: string }>,
  ) => {
    const tool_calls = calls.map((c) => ({
      id: `call_${id++}`,
      type: 'function' as const,
      function: { name: c.name, arguments: JSON.stringify(c.args) },
    }));
    messages.push({ role: 'assistant', content: '', tool_calls });
    calls.forEach((c, i) =>
      messages.push({
        role: 'tool',
        tool_call_id: tool_calls[i].id,
        content: c.result,
      }),
    );
  };

  for (const group of task.oracle.groups) {
    let offered = await infer();
    const missing = [...new Set(group.map((c) => c.tool))].filter(
      (n) => !offered.has(n),
    );
    if (missing.length) {
      // Pessimistic: what is not in hand costs a search round, even though the
      // index lets the model call it by name in the same round.
      out.misses += missing.length;
      const found: Array<{ name: string; args: unknown; result: string }> = [];
      for (const name of missing) {
        const args = { query: name };
        found.push({
          name: 'search_tools',
          args,
          result: await router.search(session, args, authorized),
        });
      }
      reply(found);
      offered = await infer();
    }
    const calls: Array<{ name: string; args: unknown; result: string }> = [];
    let blindReads = 0;
    for (const call of group) {
      const raw = fixtureResult(
        fixtures[call.tool],
        long ? LONG_ROWS : call.rows,
      );
      const result = await compactRecoverableToolResult(call.tool, raw, {
        persist: () =>
          Promise.resolve({ block_id: 'blk_00000000000000000000' }),
      });
      if (
        result !== raw &&
        (long === 'whole' || !('preview' in (JSON.parse(result) as object)))
      )
        blindReads += size(readArtifactPage(JSON.parse(raw)));
      router.markUsed(session, call.tool, authorized);
      calls.push({ name: call.tool, args: call.args ?? {}, result });
    }
    reply(calls);
    if (blindReads)
      out.input_with_reads += previous.length + size(calls) + blindReads;
  }
  await infer();
  return out;
}

const KEYS = [
  'rounds',
  'input',
  'input_with_reads',
  'tools_first',
  'tools_bytes_first',
  'reusable',
  'resent',
  'misses',
  'oracle',
] as const;

function total(rows: Measure[]): Measure {
  const sum = Object.fromEntries(KEYS.map((k) => [k, 0])) as unknown as Measure;
  for (const row of rows) for (const k of KEYS) sum[k] += row[k];
  return sum;
}

interface Golden {
  id: string;
  agent: string;
  turns: Array<{ message: string; expect_tools_any?: string[] }>;
}

async function main(): Promise<void> {
  Logger.overrideLogger(false);
  const arg = (name: string) => {
    const at = process.argv.indexOf(name);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const tasks = read<{ tasks: BankTask[] }>('task-bank.json').tasks;
  assertBank(tasks);
  const fixtures = read<{ tools: Record<string, ResultFixture> }>(
    'tool-result-fixtures.json',
  ).tools;
  const registry = new AIToolRegistry({} as never);
  registry.registerMany(collectToolCatalog().map((c) => c.tool));
  const all = registry.getAll();
  const authorized = registry
    .getAgentDefinitions(
      [...new Set(all.flatMap((t) => t.requiredPermissions ?? []))].sort(),
      {
        denied_tools: all.map((t) => t.name).filter((n) => n.startsWith('ui_')),
      },
    )
    .filter(
      (d) =>
        !['run_readonly_script', 'run_analysis', 'run_code'].includes(
          d.function.name,
        ) && !isForeignSurfaceTool(d.function.name, 'vex'),
    );
  const router = new ToolRouterService(registry, lexicalRanker as never);
  const digest = (
    router.buildToolIndexDigest as (
      definitions: AIToolDefinition[],
      options?: { lean?: boolean },
    ) => string
  ).call(router, authorized, LEAN);

  const first: Measure[] = [];
  const followup: Measure[] = [];
  // Between one message and the next (another topic): how much of the tool list
  // starts like some call of the previous message. Worst case for the cache:
  // it assumes the provider puts the tools before the instructions.
  const between = { list: 0, repeated: 0, whole: 0 };
  let previousLists: string[] = [];
  for (const [i, task] of tasks.entries()) {
    first.push(
      await measureTask(router, authorized, digest, fixtures, task, []),
    );
    // A follow-up arrives after the two previous tasks of the bank.
    const history = [tasks.at(i - 2)!, tasks.at(i - 1)!].flatMap((t) =>
      t.oracle.groups.flat().map((c) => c.tool),
    );
    const lists: string[] = [];
    followup.push(
      await measureTask(
        router,
        authorized,
        digest,
        fixtures,
        task,
        [...new Set(history)],
        lists,
      ),
    );
    if (previousLists.length) {
      between.list += lists[0].length;
      between.repeated += Math.max(
        ...previousLists.map((list) => commonPrefix(list, lists[0])),
      );
      if (previousLists.includes(lists[0])) between.whole++;
    }
    previousLists = lists;
  }

  // Same tasks with long lists. Only those with a result that gets compacted.
  const long: Record<'start' | 'whole', Measure[]> = { start: [], whole: [] };
  for (const task of tasks) {
    const compacted = task.oracle.groups
      .flat()
      .some((c) => fixtureResult(fixtures[c.tool], LONG_ROWS).length > 6000);
    if (!compacted) continue;
    for (const need of ['start', 'whole'] as const)
      long[need].push(
        await measureTask(
          router,
          authorized,
          digest,
          fixtures,
          task,
          [],
          [],
          need,
        ),
      );
  }

  // Golden conversations: is one of the expected tools in hand at round one?
  const golden = readFileSync(
    resolve(
      __dirname,
      '../../../../test/agentic/golden-conversations.es.jsonl',
    ),
    'utf8',
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Golden)
    .filter((c) => c.agent === 'vex');
  const goldenMisses: string[] = [];
  let goldenTurns = 0;
  for (const conversation of golden) {
    let history: string[] = [];
    for (const [i, turn] of conversation.turns.entries()) {
      if (!turn.expect_tools_any?.length) continue;
      goldenTurns++;
      const session = router.createSession(turn.message, 'measure', [], 'vex', {
        history,
        ...LEAN,
      });
      router.enableSessionDiscovery(session, { playbooks: true });
      const offered = (
        await router.select(session, authorized, true, false)
      ).definitions.map((d) => d.function.name);
      const hits = offered.filter((n) =>
        turn.expect_tools_any!.some((part) => n.includes(part)),
      );
      if (!hits.length) goldenMisses.push(`${conversation.id}#${i + 1}`);
      history = [...history, ...hits.slice(0, 1)];
    }
  }

  const result = {
    label: 'ESTIMACIÓN en bytes del JSON enviado; no son tokens del proveedor',
    assumptions: { system_bytes: SYSTEM_BYTES, history_bytes: HISTORY_BYTES },
    authorized: authorized.length,
    index_bytes: Buffer.byteLength(digest, 'utf8'),
    totals: {
      first: total(first),
      followup: total(followup),
      all: total([...first, ...followup]),
    },
    between,
    long: {
      tasks: long.start.length,
      start: total(long.start),
      whole: total(long.whole),
    },
    golden: {
      turns: goldenTurns,
      in_hand: goldenTurns - goldenMisses.length,
      misses: goldenMisses,
    },
    tasks: tasks.map((t, i) => ({
      id: t.id,
      first: first[i],
      followup: followup[i],
    })),
  };
  const out = arg('--out');
  if (out) writeFileSync(resolve(out), `${JSON.stringify(result, null, 1)}\n`);
  console.log(
    JSON.stringify(
      {
        totals: result.totals,
        between,
        long: result.long,
        golden: result.golden,
      },
      null,
      1,
    ),
  );
  const before = arg('--compare');
  if (before)
    console.log(
      table(JSON.parse(readFileSync(resolve(before), 'utf8')), result),
    );
}

type Result = {
  totals: Record<'first' | 'followup' | 'all', Measure>;
  between: { list: number; repeated: number; whole: number };
  long: { tasks: number; start: Measure; whole: Measure };
  golden: { turns: number; in_hand: number };
};

function table(a: Result, b: Result): string {
  const n = (v: number) => Math.round(v).toLocaleString('es-CO');
  const pct = (x: number, y: number) =>
    `${(((y - x) / x) * 100).toFixed(1).replace('.', ',')} %`;
  const lines = ['| Medida | Antes | Después | Cambio |', '|---|---|---|---|'];
  const row = (label: string, x: number, y: number) =>
    lines.push(`| ${label} | ${n(x)} | ${n(y)} | ${pct(x, y)} |`);
  row(
    'Enviado, primer mensaje (30 casos, bytes)',
    a.totals.first.input,
    b.totals.first.input,
  );
  row(
    'Enviado, mensaje de seguimiento (30 casos, bytes)',
    a.totals.followup.input,
    b.totals.followup.input,
  );
  row(
    '**Enviado, total (60 casos, bytes)**',
    a.totals.all.input,
    b.totals.all.input,
  );
  row(
    `Listas largas, basta el comienzo (${b.long.tasks} casos, con relecturas)`,
    a.long.start.input_with_reads,
    b.long.start.input_with_reads,
  );
  row(
    `Listas largas, hay que abrir el resultado (${b.long.tasks} casos, con relecturas)`,
    a.long.whole.input_with_reads,
    b.long.whole.input_with_reads,
  );
  row(
    'Herramientas en la primera llamada (promedio)',
    a.totals.all.tools_first / 60,
    b.totals.all.tools_first / 60,
  );
  row(
    'Peso de esas herramientas (promedio, bytes)',
    a.totals.all.tools_bytes_first / 60,
    b.totals.all.tools_bytes_first / 60,
  );
  row('Llamadas al modelo', a.totals.all.rounds, b.totals.all.rounds);
  const fresh = (r: Result) => r.totals.all.resent - r.totals.all.reusable;
  row('Repetido que se vuelve a cobrar completo (bytes)', fresh(a), fresh(b));
  const fromPrevious = (r: Result) =>
    `${((r.between.repeated / r.between.list) * 100).toFixed(1).replace('.', ',')} %`;
  lines.push(
    `| Lista de herramientas igual desde el comienzo a la del mensaje anterior | ${fromPrevious(a)} | ${fromPrevious(b)} | |`,
  );
  const hand = (r: Result) =>
    `${r.totals.all.oracle - r.totals.all.misses}/${r.totals.all.oracle}`;
  lines.push(
    `| Herramientas necesarias ya a la mano | ${hand(a)} | ${hand(b)} | |`,
  );
  lines.push(
    `| Conversaciones de oro: herramienta esperada a la mano | ${a.golden.in_hand}/${a.golden.turns} | ${b.golden.in_hand}/${b.golden.turns} | |`,
  );
  return lines.join('\n');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

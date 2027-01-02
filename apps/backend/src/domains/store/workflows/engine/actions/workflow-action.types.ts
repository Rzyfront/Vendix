import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  WORKFLOW_ACTION_CATALOG,
  WorkflowActionInputSpec,
  WorkflowActionSpec,
  WorkflowVendixActionName,
} from '@common/workflows/contract';
import type { ChargeTicketRef } from '../../../payment-validation/contracts/payment-check.contract';
import { WorkflowInstanceRow } from '../workflow-engine.types';

/**
 * What a Vendix action handler receives. `map` holds the `map_resolved` of the
 * outbox row: strings (tokens already replaced) or an assignee definition.
 * The publisher's permission for the action was already checked.
 */
export interface WorkflowActionContext {
  instance: WorkflowInstanceRow;
  map: Record<string, unknown>;
  /** P3.2: `output` of the action (field ← response path), when it declares one. */
  output?: Record<string, string>;
  /**
   * Outbox row being run: stable across its retries, so an effect may hand it
   * to the destination as an idempotency key.
   */
  outboxId?: number;
  /** Person who published the version: the effect acts as them. */
  actingUserId: number;
  /** Their REAL store permissions (never widened by the flow). */
  permissions: string[];
  /**
   * Runs `fn` in the instance's store and organization as the publisher, with
   * their permissions, so the domain service sees the same context a request
   * of that person would.
   */
  asPublisher<T>(fn: () => Promise<T>): Promise<T>;
}

/** The order an action charged, and the transfer it left waiting for the bank. */
export type WorkflowChargeTicket = Pick<ChargeTicketRef, 'order_id' | 'payment_id' | 'invoice' | 'awaiting_transfer'>;

/** Id of the record created or touched (stored so a retry never repeats it). */
export interface WorkflowActionResult {
  record_id: number | null;
  /**
   * P3.2: values the action produced for declared instance fields (raw: the
   * executor coerces each one to its field type and drops invalid ones).
   */
  fields?: Record<string, unknown>;
  /**
   * QUI-1215 / QUI-1225 (F3): what a read capability found (search rows,
   * stock, a payment link), handed to the AI as the tool result. Small and
   * plain JSON (the handler bounds it); never stored in the timeline, and a
   * node ignores it (it uses `fields`).
   */
  data?: unknown;
  /**
   * QUI-1419: warnings of a done action a person must act on (an entry that
   * waits for a closed month). They stay in the timeline.
   */
  warnings?: string[];
  /**
   * The order this action charged, so the screen where a person approved it
   * prints its ticket. Never stored; a run without a person ignores it.
   */
  ticket_cobro?: WorkflowChargeTicket;
  /**
   * QUI-1547: what a write created, as it was saved (number, lines, total).
   * Stored with the call, so a retried turn confirms the same record.
   */
  receipt?: Record<string, unknown>;
  /** QUI-1547: the action already left its own note in the chat. */
  noted?: boolean;
}

export type WorkflowActionHandler = (
  ctx: WorkflowActionContext,
) => Promise<WorkflowActionResult>;

export type WorkflowActionHandlerMap = Partial<
  Record<WorkflowVendixActionName, WorkflowActionHandler>
>;

/** A provider that runs some actions of the registry (P1.2). */
export interface WorkflowActionGroup {
  readonly handlers: WorkflowActionHandlerMap;
}

/** Wrong input: retrying cannot fix it, so it fails at once (`action_failed`). */
export class WorkflowActionInputError extends Error {}

/**
 * QUI-1547: the AI of a chat cannot fix it by asking the customer (a product
 * sold by weight, one with options to choose): a person has to finish it.
 */
export class WorkflowNeedsPersonError extends WorkflowActionInputError {}

/**
 * The global ValidationPipe does not run for a flow, so the DTO the UI route
 * would receive is validated here with the same decorators.
 */
export function validated<T extends object>(
  cls: new () => T,
  plain: Record<string, unknown>,
): T {
  const dto = plainToInstance(cls, plain, { enableImplicitConversion: true });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length) {
    const reasons = errors
      .flatMap(collectConstraints)
      .join('; ');
    throw new WorkflowActionInputError(reasons || 'Invalid input');
  }
  return dto;
}

/** Messages of a validation error and of its nested children (DTO arrays). */
function collectConstraints(error: {
  constraints?: Record<string, string>;
  children?: Array<{ constraints?: Record<string, string>; children?: unknown[] }>;
}): string[] {
  return [
    ...Object.values(error.constraints ?? {}),
    ...(error.children ?? []).flatMap((child) =>
      collectConstraints(child as Parameters<typeof collectConstraints>[0]),
    ),
  ];
}

const POSITIVE_INT = /^\d{1,12}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function raw(map: Record<string, unknown>, key: string): string {
  const v = map[key];
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

function spec(action: WorkflowVendixActionName, key: string): WorkflowActionInputSpec {
  const entry = WORKFLOW_ACTION_CATALOG[action] as WorkflowActionSpec;
  const s = entry.inputs[key] ?? entry.chat_inputs?.[key];
  if (!s) throw new Error(`"${key}" is not an input of ${action}`);
  return s;
}

/**
 * Typed readers of one action input, following the registry (required,
 * minimum, enum values). An empty optional input returns `undefined`.
 */
export function actionInputs(
  action: WorkflowVendixActionName,
  map: Record<string, unknown>,
) {
  const missing = (key: string) =>
    new WorkflowActionInputError(`"${key}" resolved to an empty value`);
  const read = (key: string): string | undefined => {
    const value = raw(map, key);
    if (value === '') {
      if (spec(action, key).required) throw missing(key);
      return undefined;
    }
    return value;
  };
  return {
    id(key: string): number | undefined {
      const v = read(key);
      if (v === undefined) return undefined;
      if (!POSITIVE_INT.test(v) || Number(v) < 1) {
        throw new WorkflowActionInputError(`"${key}" must be a positive integer (got "${v}")`);
      }
      return Number(v);
    },
    int(key: string): number | undefined {
      const v = read(key);
      if (v === undefined) return undefined;
      const n = Number(v);
      const min = spec(action, key).min;
      if (!/^-?\d{1,12}$/.test(v) || (min !== undefined && n < min)) {
        throw new WorkflowActionInputError(
          `"${key}" must be an integer${min !== undefined ? ` >= ${min}` : ''} (got "${v}")`,
        );
      }
      return n;
    },
    money(key: string): number | undefined {
      const v = read(key);
      if (v === undefined) return undefined;
      const n = Number(v);
      const min = spec(action, key).min;
      if (!Number.isFinite(n) || (min !== undefined && n < min)) {
        throw new WorkflowActionInputError(
          `"${key}" must be a number${min !== undefined ? ` >= ${min}` : ''} (got "${v}")`,
        );
      }
      return Math.round(n * 100) / 100;
    },
    text(key: string, max = 2000): string | undefined {
      const v = read(key);
      return v === undefined ? undefined : v.slice(0, max);
    },
    date(key: string): string | undefined {
      const v = read(key);
      if (v === undefined) return undefined;
      if (!ISO_DATE.test(v) || Number.isNaN(Date.parse(v))) {
        throw new WorkflowActionInputError(`"${key}" must be a date YYYY-MM-DD (got "${v}")`);
      }
      return v;
    },
    enum<T extends string>(key: string): T | undefined {
      const v = read(key);
      if (v === undefined) return undefined;
      const values = spec(action, key).values ?? [];
      if (!values.includes(v)) {
        throw new WorkflowActionInputError(
          `"${key}" must be one of ${values.join(', ')} (got "${v}")`,
        );
      }
      return v as T;
    },
  };
}

/** Required variant: the registry already says it is required. */
export function must<T>(value: T | undefined, key: string): T {
  if (value === undefined) {
    throw new WorkflowActionInputError(`"${key}" resolved to an empty value`);
  }
  return value;
}

/** The id a domain service returned, or an error (never a fake success). */
export function returnedId(created: unknown, what: string): number {
  const id = Number((created as { id?: unknown } | null)?.id);
  if (!Number.isInteger(id) || id < 1) {
    throw new Error(`${what} returned no id`);
  }
  return id;
}

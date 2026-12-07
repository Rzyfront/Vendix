import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  dispatch_note_direction_enum,
  dispatch_note_reason_enum,
  dispatch_note_status_enum,
  dispatch_note_subtype_enum,
} from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { DispatchNumberGenerator } from './utils/dispatch-number-generator';
import {
  RETURN_REPLACEMENT_MESSAGES,
  ReturnReplacementBlockCode,
  ReturnReplacementRole,
  ReturnReplacementView,
  buildReplacementLines,
  evaluateReturnReplacement,
} from './utils/return-replacement.util';

type Client = Pick<
  Prisma.TransactionClient,
  'dispatch_notes' | 'dispatch_route_stops'
>;

/** Minimal shape of the remisión the detail screen asks about. */
export interface ReturnReplacementSubject {
  id: number;
  subtype: string | null;
  reason: string | null;
  related_dispatch_id: number | null;
}

const NOTE_REF = { id: true, dispatch_number: true, status: true } as const;

/**
 * QUI-1127 fase 2 — reuse the customer return of a partial route delivery
 * (collected in FULL) to ship the undelivered items again at $0.
 *
 * The replacement is a standalone outbound `customer_delivery` remisión with
 * reason `replacement_shipment`, linked to the return by `related_dispatch_id`
 * and created as a DRAFT so it follows the normal flow (confirm → route →
 * deliver). Being standalone (no order), the existing listeners already give
 * the expected effects with no new accounting path:
 *   - confirm reserves stock, deliver deducts it (`stock_out`);
 *   - deliver posts COGS (`dispatch_note.accounting.cogs`): cost WITHOUT
 *     revenue — no invoice, no new sale; the order is not touched.
 */
@Injectable()
export class ReturnReplacementService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatchNumberGenerator: DispatchNumberGenerator,
  ) {}

  /**
   * What the detail of `note` shows about the replacement, or null when the
   * remisión is not part of a partial-delivery return chain.
   */
  async describe(
    note: ReturnReplacementSubject,
  ): Promise<ReturnReplacementView | null> {
    const resolved = await this.resolveReturnId(note);
    if (!resolved) return null;
    const chain = await this.loadChain(this.prisma, resolved.return_id);
    if (!chain) return null;
    // A manual return (not born from a partial stop) is not part of this flow.
    if (!chain.origin_stop && resolved.role !== 'replacement') return null;
    return this.toView(resolved.role, chain);
  }

  /**
   * Create the $0 replacement remisión from the return (or from the original
   * remisión, which resolves its return). The eligibility is evaluated again
   * inside the transaction with the return row locked, so two clicks never
   * create two replacements.
   */
  async create(id: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const note = await this.prisma.dispatch_notes.findFirst({
      where: { id },
      select: {
        id: true,
        subtype: true,
        reason: true,
        related_dispatch_id: true,
      },
    });
    if (!note) throw new NotFoundException('Remisión no encontrada');

    const resolved = await this.resolveReturnId(note);
    if (!resolved || resolved.role === 'replacement') {
      this.throwBlocked('not_from_partial_delivery');
    }
    const return_id = resolved!.return_id;

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM dispatch_notes
        WHERE id = ${return_id} AND store_id = ${store_id}
        FOR UPDATE
      `;
      const chain = await this.loadChain(tx, return_id);
      if (!chain) this.throwBlocked('not_from_partial_delivery');
      const { ret, original, origin_stop, active_replacement } = chain!;

      const verdict = evaluateReturnReplacement({
        return_status: ret.status,
        origin_stop,
        active_replacement,
      });
      if (!verdict.can_create) this.throwBlocked(verdict.blocked_reason!);

      const dispatch_location_id =
        original?.dispatch_location_id ?? ret.to_location_id ?? null;
      const lines = buildReplacementLines(
        ret.dispatch_note_items,
        dispatch_location_id,
      );
      if (lines.length === 0) {
        throw new VendixHttpException(
          ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
          'La devolución no tiene productos para reponer.',
        );
      }

      const dispatch_number =
        await this.dispatchNumberGenerator.generateNextNumber(store_id, tx);
      const origin = original
        ? ` (remisión original ${original.dispatch_number})`
        : '';

      const created = await tx.dispatch_notes.create({
        data: {
          store_id,
          dispatch_number,
          status: dispatch_note_status_enum.draft,
          direction: dispatch_note_direction_enum.outbound,
          subtype: dispatch_note_subtype_enum.customer_delivery,
          reason: dispatch_note_reason_enum.replacement_shipment,
          customer_id: original?.customer_id ?? ret.customer_id,
          customer_name: original?.customer_name ?? ret.customer_name,
          customer_tax_id: original?.customer_tax_id ?? ret.customer_tax_id,
          ...(original?.customer_address != null
            ? {
                customer_address:
                  original.customer_address as Prisma.InputJsonValue,
              }
            : {}),
          related_dispatch_id: ret.id,
          dispatch_location_id,
          emission_date: new Date(),
          subtotal_amount: 0,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 0,
          currency: 'COP',
          notes: `Envío de reposición sin cobro de la devolución ${ret.dispatch_number}${origin}. El cliente ya pagó estos productos.`,
          created_by_user_id: context?.user_id,
          updated_at: new Date(),
          dispatch_note_items: { create: lines },
        },
        select: NOTE_REF,
      });

      return {
        replacement: created,
        return_note: { id: ret.id, dispatch_number: ret.dispatch_number },
        original: original
          ? { id: original.id, dispatch_number: original.dispatch_number }
          : null,
      };
    });
  }

  private throwBlocked(code: ReturnReplacementBlockCode): never {
    throw new VendixHttpException(
      ErrorCodes.DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED,
      RETURN_REPLACEMENT_MESSAGES[code],
      { blocked_reason: code },
    );
  }

  /** Which return the remisión belongs to, and its role in the chain. */
  private async resolveReturnId(
    note: ReturnReplacementSubject,
  ): Promise<{ return_id: number; role: ReturnReplacementRole } | null> {
    if (note.subtype === dispatch_note_subtype_enum.customer_return) {
      return { return_id: note.id, role: 'return' };
    }
    if (note.subtype !== dispatch_note_subtype_enum.customer_delivery) {
      return null;
    }
    if (
      note.reason === dispatch_note_reason_enum.replacement_shipment &&
      note.related_dispatch_id
    ) {
      const ret = await this.prisma.dispatch_notes.findFirst({
        where: {
          id: note.related_dispatch_id,
          subtype: dispatch_note_subtype_enum.customer_return,
        },
        select: { id: true },
      });
      return ret ? { return_id: ret.id, role: 'replacement' } : null;
    }
    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { dispatch_note_id: note.id, return_dispatch_note_id: { not: null } },
      orderBy: { id: 'desc' },
      select: { return_dispatch_note_id: true },
    });
    return stop?.return_dispatch_note_id
      ? { return_id: stop.return_dispatch_note_id, role: 'original' }
      : null;
  }

  private async loadChain(client: Client, return_id: number) {
    const ret = await client.dispatch_notes.findFirst({
      where: {
        id: return_id,
        subtype: dispatch_note_subtype_enum.customer_return,
      },
      select: {
        ...NOTE_REF,
        customer_id: true,
        customer_name: true,
        customer_tax_id: true,
        related_dispatch_id: true,
        to_location_id: true,
        dispatch_note_items: {
          select: {
            product_id: true,
            product_variant_id: true,
            location_id: true,
            dispatched_quantity: true,
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!ret) return null;

    const original = ret.related_dispatch_id
      ? await client.dispatch_notes.findFirst({
          where: { id: ret.related_dispatch_id },
          select: {
            ...NOTE_REF,
            customer_id: true,
            customer_name: true,
            customer_tax_id: true,
            customer_address: true,
            dispatch_location_id: true,
          },
        })
      : null;
    const origin_stop = await client.dispatch_route_stops.findFirst({
      where: { return_dispatch_note_id: ret.id },
      orderBy: { id: 'desc' },
      select: { status: true, partial_collection_mode: true },
    });
    const active_replacement = await client.dispatch_notes.findFirst({
      where: {
        related_dispatch_id: ret.id,
        subtype: dispatch_note_subtype_enum.customer_delivery,
        reason: dispatch_note_reason_enum.replacement_shipment,
        status: { not: dispatch_note_status_enum.voided },
      },
      orderBy: { id: 'desc' },
      select: NOTE_REF,
    });
    return { ret, original, origin_stop, active_replacement };
  }

  private toView(
    role: ReturnReplacementRole,
    chain: NonNullable<Awaited<ReturnType<ReturnReplacementService['loadChain']>>>,
  ): ReturnReplacementView {
    const { ret, original, origin_stop, active_replacement } = chain;
    const verdict = evaluateReturnReplacement({
      return_status: ret.status,
      origin_stop,
      active_replacement,
    });
    const ref = (n: { id: number; dispatch_number: string; status: string }) => ({
      id: n.id,
      dispatch_number: n.dispatch_number,
      status: n.status,
    });
    return {
      role,
      original: original ? ref(original) : null,
      return_note: ref(ret),
      replacement: active_replacement ? ref(active_replacement) : null,
      can_create: role !== 'replacement' && verdict.can_create,
      blocked_reason: verdict.blocked_reason,
      message: verdict.blocked_reason
        ? RETURN_REPLACEMENT_MESSAGES[verdict.blocked_reason]
        : null,
    };
  }
}

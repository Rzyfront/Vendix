import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { CarrierPoolSseService } from './carrier-pool-sse.service';
import {
  CARRIER_ROUTE_UPDATED_EVENT,
  DispatchRouteCarrierRouteUpdatedEvent,
} from '../dispatch-routes/utils/carrier-route-guard';

/**
 * Bridges pool-mutation domain events onto the dedicated carrier pool SSE
 * channel so connected repartidores see the pool refresh in real time.
 *
 *  - `order.awaiting_carrier`: an order was published to the pool by the admin
 *    (`DispatchNotesService.sendToDispatchPool`) or re-exposed by the carrier
 *    release facade. Already emitted elsewhere — here we only fan it out to SSE.
 *  - `carrier.pool.changed`: emitted by this feature when an order LEAVES the
 *    pool (successful claim) or is cleaned up on cancel/refund.
 *
 * Both collapse to the same `{ type: 'pool_changed' }` nudge; the client simply
 * re-fetches `GET /store/carrier/pool`.
 *
 *  - `dispatch_route.carrier_assigned` (QUI-660): the store assigned/reassigned/
 *    removed the carrier of a panel route. Pushes a TARGETED `route_assigned`
 *    to the new carrier and `route_unassigned` to the previous one; the stream
 *    filters targeted events by `driver_user_id` (see `isSseEventForUser`).
 *
 *  - `dispatch_route.carrier_route_updated` (QUI-660 r3): the store changed a
 *    panel route already assigned to a carrier (dispatch, void, stops, edit,
 *    reorder, stop settled/released, close). Pushes a TARGETED `route_updated`
 *    so the app refreshes it. The emitter (`emitCarrierRouteUpdated`) already
 *    skips pool routes, routes without driver and actions of the driver itself.
 */
export interface DispatchRouteCarrierAssignedEvent {
  store_id: number;
  route_id: number;
  route_number: string;
  driver_user_id: number | null;
  previous_driver_user_id: number | null;
}

@Injectable()
export class CarrierPoolSseListener {
  constructor(private readonly sse: CarrierPoolSseService) {}

  @OnEvent('order.awaiting_carrier')
  handleAwaitingCarrier(event: { store_id: number }): void {
    this.sse.push(event.store_id, { type: 'pool_changed' });
  }

  @OnEvent('carrier.pool.changed')
  handlePoolChanged(event: { store_id: number }): void {
    this.sse.push(event.store_id, { type: 'pool_changed' });
  }

  @OnEvent('dispatch_route.carrier_assigned')
  handleCarrierAssigned(event: DispatchRouteCarrierAssignedEvent): void {
    const { store_id, route_id, route_number } = event;
    if (event.driver_user_id) {
      this.sse.push(store_id, {
        type: 'route_assigned',
        route_id,
        route_number,
        driver_user_id: event.driver_user_id,
      });
    }
    if (
      event.previous_driver_user_id &&
      event.previous_driver_user_id !== event.driver_user_id
    ) {
      this.sse.push(store_id, {
        type: 'route_unassigned',
        route_id,
        route_number,
        driver_user_id: event.previous_driver_user_id,
      });
    }
  }

  @OnEvent(CARRIER_ROUTE_UPDATED_EVENT)
  handleCarrierRouteUpdated(event: DispatchRouteCarrierRouteUpdatedEvent): void {
    this.sse.push(event.store_id, {
      type: 'route_updated',
      route_id: event.route_id,
      route_number: event.route_number,
      driver_user_id: event.driver_user_id,
      change: event.change,
    });
  }
}

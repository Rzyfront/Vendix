import { Module } from '@nestjs/common';
import { SseBusService } from './sse-bus.service';

/**
 * QUI-949 — cross-process SSE bus over Redis pub/sub. Uses the global
 * `REDIS_CLIENT` (RedisModule); import it in the modules whose SSE hubs must
 * receive events emitted by the worker or by another API instance.
 */
@Module({
  providers: [SseBusService],
  exports: [SseBusService],
})
export class SseBusModule {}

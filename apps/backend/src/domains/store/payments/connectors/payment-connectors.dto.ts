import { IsObject, IsOptional } from 'class-validator';

export class ConnectGatewayDto {
  /** Fields of the gateway plus `environment`. A blank secret keeps the saved one of the same account. */
  @IsObject()
  config: Record<string, unknown>;
}

export class TestGatewayDto {
  /** Without it, the saved keys are tested. */
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;
}

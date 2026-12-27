import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ConnectGatewayDto, TestGatewayDto } from './payment-connectors.dto';
import { PaymentConnectorsService } from './payment-connectors.service';

/**
 * QUI-1405 · Conectores › Pagos. Every route asks for the permission of Métodos
 * de pago. Connecting is a POST: the audit keeps the body of a PUT or PATCH, and
 * here it carries keys.
 */
@ApiTags('Payment Connectors')
@ApiBearerAuth()
@Controller('store/payment-connectors')
@UseGuards(PermissionsGuard)
@Permissions('store:payment_methods:manage')
export class PaymentConnectorsController {
  constructor(
    private readonly connectors: PaymentConnectorsService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Payment gateways and how their connection is' })
  async list() {
    return this.response.success(await this.connectors.list());
  }

  @Post(':gateway')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Connect a gateway or change its keys' })
  async connect(@Param('gateway') gateway: string, @Body() dto: ConnectGatewayDto) {
    return this.response.success(await this.connectors.connect(gateway, dto.config));
  }

  @Post(':gateway/test')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ask the gateway whether it accepts the keys' })
  async test(@Param('gateway') gateway: string, @Body() dto: TestGatewayDto) {
    return this.response.success(await this.connectors.test(gateway, dto.config));
  }

  @Get(':gateway/disconnect-impact')
  @ApiOperation({ summary: 'What disconnecting a gateway stops' })
  async disconnectImpact(@Param('gateway') gateway: string) {
    return this.response.success(await this.connectors.disconnectImpact(gateway));
  }

  @Delete(':gateway')
  @ApiOperation({ summary: 'Disconnect a gateway' })
  async disconnect(@Param('gateway') gateway: string) {
    return this.response.success(await this.connectors.disconnect(gateway));
  }
}

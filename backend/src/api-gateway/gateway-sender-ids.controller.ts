import {
  BadRequestException,
  Controller,
  Param,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { PermissionsGuard, RequirePermissions } from '../security/permissions.guard';
import { CustomerSenderIdsService } from '../customers-depth/customer-sender-ids.service';
import { ApiKeyAuthGuard, GatewayRequest } from './api-key-auth.guard';
import { GatewayAuditInterceptor } from './gateway-audit.interceptor';
import { GATEWAY_SCOPES } from './gateway-scopes';

/** Alphanumeric sender (max 11, GSM-safe punctuation) or a numeric one (3-15 digits). */
const SENDER_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9 .&_-]{0,10}|\+?[0-9]{3,15})$/;

/**
 * 2026-11-28 — sender IDs registered by API key, for a platform that runs its
 * own sender approval (CPaaS). Before this, a name CPaaS had approved was
 * refused here with 403 "not registered for this customer" until an operator
 * typed it into the register by hand.
 *
 * `PUT /gateway/sender-ids/:senderId` — idempotent; needs the
 * `senders.register` scope (no sending key has it unless it was granted). The
 * customer is ALWAYS the key's own; a key with no customer has nothing to
 * register against (400). An operator's rejection is never overridden (409).
 */
@Controller('gateway/sender-ids')
@UseGuards(ApiKeyAuthGuard, PermissionsGuard)
@UseInterceptors(GatewayAuditInterceptor)
export class GatewaySenderIdsController {
  constructor(private readonly senderIds: CustomerSenderIdsService) {}

  @Put(':senderId')
  @RequirePermissions(GATEWAY_SCOPES.sendersRegister)
  async register(@Req() request: GatewayRequest, @Param('senderId') raw: string) {
    const client = request.gatewayClient!;
    if (!client.customerId)
      throw new BadRequestException('This API key is not linked to a customer; nothing to register');
    const senderId = typeof raw === 'string' ? raw.trim() : '';
    if (!SENDER_PATTERN.test(senderId))
      throw new BadRequestException(
        'senderId must be 1-11 letters/digits (may include space . & _ -) or 3-15 digits',
      );
    const { row, created, changed } = await this.senderIds.registerApprovedByKey(
      { tenantId: client.tenantId, userId: client.userId },
      client.customerId,
      senderId,
    );
    return { senderId: row.sender_id, status: row.status, created, changed };
  }
}

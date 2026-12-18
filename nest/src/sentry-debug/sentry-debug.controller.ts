import { Controller, Get } from '@nestjs/common';

import { LocalOnly } from '@app/nest/guards';
import { sendSentryProbe } from '@app/nest/sentry/sentry-runtime';

import type { SentryProbeResult } from '@app/nest/sentry/sentry-runtime';

/**
 * Sentry Debug Controller
 *
 * 仅 localhost 可访问（LocalOnlyGuard），用于验证 Sentry 真实连通性与送达回执。
 * K8s 经过 LB/proxy 的请求 IP 不是 127.0.0.1，天然被挡。
 */
@LocalOnly()
@Controller('sentry-debug')
export class SentryDebugController {
  @Get()
  async testSentry(): Promise<SentryProbeResult> {
    return sendSentryProbe();
  }
}

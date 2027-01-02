/**
 * GrpcServiceTokenGuard
 *
 * 验证 gRPC 请求中的服务间共享密钥。
 * 通过 gRPC metadata 的 `x-service-token` 字段传递。
 *
 * 使用方式：
 *
 * 1. 环境变量配置（Doppler 注入）：
 *    GRPC_SERVICE_TOKEN=<shared-secret>
 *
 * 2. 服务端 — 全局保护：`bootstrap()` / `connectGrpcMicroserviceWithBoundary()` 已自动挂在
 *    gRPC microservice 边界上，无需注册。不要用 `APP_GUARD`：microservice 不继承根应用配置
 *    （`inheritAppConfig: false`），那样注册的 guard 不会作用于 gRPC handler。
 *
 * 3. 服务端 — 单个 Controller：
 *    ```
 *    @UseGuards(GrpcServiceTokenGuard)
 *    @Controller()
 *    export class MyGrpcController { ... }
 *    ```
 *
 * 4. 客户端（contract SDK 自动注入，无需手动设置）：
 *    token 由 contract/clients/tracing.ts 的 serviceTokenMiddleware 自动注入。
 *
 * 安全模型：
 * - 自动跳过非 RPC 上下文（HTTP 健康检查等不受影响）
 * - 未配置 GRPC_SERVICE_TOKEN 时，gRPC runtime fail-closed
 * - 配置后，缺少或错误的 token 返回 UNAUTHENTICATED
 */

import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';

import { getAppLogger } from '@app/utils/app-logger';

import { timingSafeEqual } from 'node:crypto';

import { status } from '@grpc/grpc-js';

import type { Metadata } from '@grpc/grpc-js';
import type { CanActivate, ExecutionContext } from '@nestjs/common';

const SERVICE_TOKEN_KEY = 'x-service-token';

export function getConfiguredGrpcServiceToken(): string | undefined {
  const token = process.env.GRPC_SERVICE_TOKEN?.trim();
  if (!token) return undefined;
  return token;
}

/** `timingSafeEqual` throws on unequal lengths, so a length mismatch is rejected before comparing bytes. */
function isSameToken(received: string, expected: string): boolean {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  if (receivedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(receivedBytes, expectedBytes);
}

@Injectable()
export class GrpcServiceTokenGuard implements CanActivate {
  private readonly logger = getAppLogger('GrpcServiceTokenGuard');

  canActivate(context: ExecutionContext): boolean {
    // 非 RPC 上下文直接放行（健康检查等 HTTP 端点）
    if (context.getType() !== 'rpc') return true;

    const expectedToken = getConfiguredGrpcServiceToken();

    if (!expectedToken) {
      this.logger.error`#canActivate GRPC_SERVICE_TOKEN not configured; rejecting RPC request`;
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'GRPC_SERVICE_TOKEN is required when gRPC microservice is configured',
      });
    }

    const rpcContext = context.switchToRpc().getContext<Metadata>();
    const tokenValues = rpcContext.get(SERVICE_TOKEN_KEY);
    const token = tokenValues.length > 0 ? String(tokenValues[0]) : undefined;

    if (!token) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Missing service token in gRPC metadata',
      });
    }

    if (!isSameToken(token, expectedToken)) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid service token',
      });
    }

    return true;
  }
}

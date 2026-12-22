import { Injectable, UseInterceptors } from '@nestjs/common';

import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';

/** An exception filter is given no handler to read metadata from, so the route marks its request instead. */
const verbatimRequests = new WeakSet<object>();

@Injectable()
class VerbatimErrorsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    verbatimRequests.add(context.switchToHttp().getRequest<object>());
    return next.handle();
  }
}

/**
 * For routes a device calls: error texts are machine codes the firmware may parse (`SESSION_EXPIRED`), so they are sent
 * as thrown, untranslated. Covers pipes and handlers; an exception from a guard runs before it and is not covered.
 * HTTP controllers only.
 */
export const VerbatimErrors = (): ClassDecorator & MethodDecorator => UseInterceptors(VerbatimErrorsInterceptor);

export function isVerbatimErrorsRequest(request: unknown): boolean {
  return typeof request === 'object' && request !== null && verbatimRequests.has(request);
}

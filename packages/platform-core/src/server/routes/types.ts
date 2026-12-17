import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PlatformServerRuntime } from '../runtime.ts';

export interface PlatformRouteRequest {
  readonly rt: PlatformServerRuntime;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly path: string;
  readonly parsedUrl: URL;
  readonly rawUrl: string;
  readonly rawUrlPath: string;
}

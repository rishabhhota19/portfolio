// The few Cloudflare Workers runtime types the gateway uses, so `tsc -p cloudflare/gateway` needs no generated
// worker-configuration.d.ts: the gateway has no bindings (its settings are secrets, read from env). The web APIs
// Workers share with browsers (fetch, streams, crypto) come from the DOM library in tsconfig.json.
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}
type ExportedHandler<E> = { fetch?(request: Request, env: E, ctx: ExecutionContext): Response | Promise<Response> };
declare class IdentityTransformStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}
interface SubtleCrypto {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
}

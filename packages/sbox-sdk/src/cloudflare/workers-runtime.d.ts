// Ambient module declaration for Cloudflare Workers built-in module during
// sbox-sdk's Node-hosted typecheck/build (not emitted into dist/).
declare module "cloudflare:workers" {
  export abstract class WorkerEntrypoint<
    Env = Record<string, unknown>,
    Props = Record<string, unknown>,
  > {
    protected ctx: {
      props: Props;
      waitUntil(promise: Promise<unknown>): void;
    };
    protected env: Env;
    constructor(ctx: unknown, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
  }

  export abstract class DurableObject<
    Env = Record<string, unknown>,
    Props = Record<string, unknown>,
  > {
    protected ctx: {
      id: { toString(): string; name?: string };
      props: Props;
      exports: Record<string, unknown>;
      storage: {
        get<T = unknown>(key: string): Promise<T | undefined>;
        put<T = unknown>(key: string, value: T): Promise<void>;
        delete(key: string): Promise<boolean>;
        deleteAll(): Promise<void>;
      };
      container?: unknown;
      blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
      waitUntil(promise: Promise<unknown>): void;
    };
    protected env: Env;
    constructor(ctx: unknown, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
  }
}

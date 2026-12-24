import { Worker } from "node:worker_threads";

export interface NativeResolutionResponse { urls?: string[]; error?: { code?: string | null; message: string } }

/** One host-owned, read-only native resolver per inspection. No target code,
 * credentials, inherited preload flags, or shared cross-proof package cache. */
export class EcmaNativeResolver {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (value: NativeResolutionResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  async resolve(path: string, specifier: string, modes: Array<"import" | "require">, signal?: AbortSignal): Promise<NativeResolutionResponse> {
    signal?.throwIfAborted();
    const worker = this.worker ?? this.start();
    const id = ++this.nextId;
    const abort = () => { void this.dispose(signal?.reason instanceof Error ? signal.reason : new DOMException("Native resolution cancelled", "AbortError")); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<NativeResolutionResponse>((resolve, reject) => {
        const timer = setTimeout(() => { void this.dispose(new Error("Native package resolution exceeded 10000ms.")); }, 10_000);
        this.pending.set(id, { resolve, reject, timer });
        worker.ref();
        try { worker.postMessage({ id, path, specifier, modes }); }
        catch (error) { void this.dispose(error instanceof Error ? error : new Error(String(error))); }
      });
    } finally { signal?.removeEventListener("abort", abort); }
  }

  async dispose(reason = new Error("Native resolution worker disposed before settlement.")): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(reason); }
    this.pending.clear();
    if (worker) await worker.terminate();
  }

  private start(): Worker {
    const worker = new Worker(new URL("./ecma-native-resolver-worker.js", import.meta.url), {
      execArgv: ["--experimental-import-meta-resolve"],
      env: { PATH: process.env.PATH ?? "", LANG: "C", TZ: "UTC", NODE_OPTIONS: "" },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    this.worker = worker;
    worker.on("message", ({ id, response }: { id: number; response: NativeResolutionResponse }) => {
      if (this.worker !== worker) return;
      const request = this.pending.get(id);
      if (!request) return;
      clearTimeout(request.timer); this.pending.delete(id); request.resolve(response);
      if (!this.pending.size) worker.unref();
    });
    const failed = (error: Error) => { if (this.worker === worker) void this.dispose(error); };
    worker.on("error", failed);
    worker.on("exit", code => failed(new Error(`Native resolution worker exited before disposal (${code}).`)));
    worker.unref();
    return worker;
  }
}

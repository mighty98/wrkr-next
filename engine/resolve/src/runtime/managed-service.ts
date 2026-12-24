import { z } from "zod";

/** Operator-owned, immutable infrastructure recipe. No host mounts, published
 * ports, source checkout, or operator credentials enter the service container. */
export const managedServiceSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  argv: z.array(z.string().max(4096)).min(1).max(64),
  user: z.number().int().min(1).max(65535),
  group: z.number().int().min(1).max(65535),
  port: z.number().int().min(1).max(65535),
  syntheticEnvironment: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), z.string().max(8192)),
  writableDirectories: z.array(z.object({
    path: z.string().regex(/^\/(?:data|tmp|run|var\/lib|var\/run)(?:\/[A-Za-z0-9_-]+)*$/u),
    sizeMiB: z.number().int().min(1).max(1024),
  }).strict()).max(8),
  readiness: z.array(z.string().max(4096)).min(1).max(64),
  readinessTimeoutSeconds: z.number().int().min(1).max(300).optional(),
  observation: z.object({ driver: z.literal("postgres-jsonlog") }).strict().optional(),
}).strict();
export type ManagedServiceRecipe = z.infer<typeof managedServiceSchema>;

export function parseManagedServices(value: unknown): ManagedServiceRecipe[] {
  const services = z.array(managedServiceSchema).max(16).parse(value);
  if (new Set(services.map(item => item.id)).size !== services.length) throw new Error("Service recipe IDs must be unique.");
  return services;
}

export function managedServiceArgv(recipe: ManagedServiceRecipe, container: string, network: string): string[] {
  managedServiceSchema.parse(recipe);
  if (recipe.observation && (recipe.argv[0] !== "postgres" || !recipe.writableDirectories.some(item => item.path === "/tmp"))) throw new Error("PostgreSQL observation requires a postgres entrypoint and an owned writable /tmp.");
  if (!/^resolve-app-[0-9]+-[a-f0-9]{8}$/u.test(container) || (network !== "none" && !/^resolve-[0-9]+-[a-f0-9]{8}$/u.test(network))) throw new Error("Service requires exact runtime-owned container and network identities.");
  return ["docker", "run", "--pull=never", "-d", "--name", container, "--network", network,
    "--label", "resolve.owner=runtime", "--label", `resolve.service=${recipe.id}`,
    "--read-only", "--user", `${recipe.user}:${recipe.group}`, "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", "256", "--memory", "1g", "--cpus", "1",
    ...recipe.writableDirectories.flatMap(item => ["--tmpfs", `${item.path}:rw,nosuid,nodev,noexec,size=${item.sizeMiB}m,uid=${recipe.user},gid=${recipe.group},mode=0700`]),
    ...Object.entries(recipe.syntheticEnvironment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    recipe.image, ...recipe.argv, ...(recipe.observation ? [
      "-c", "logging_collector=on", "-c", "log_destination=jsonlog",
      "-c", "log_directory=/tmp/resolve-observer", "-c", "log_filename=statement.log",
      "-c", "log_rotation_age=0", "-c", "log_rotation_size=0",
      "-c", "log_connections=on", "-c", "log_disconnections=on",
    ] : [])];
}

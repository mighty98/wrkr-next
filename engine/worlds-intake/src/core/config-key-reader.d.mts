export type ConfigFileKind = "compose" | "dockerfile" | "dotenv" | "dotnet-appsettings" | "generic" | "kubernetes" | "spring" | "terraform";
export declare const CONFIG_FILE_KINDS: readonly ConfigFileKind[];
/** One key a committed configuration file assigns. `placeholder` names the environment variable a value defers to. */
export interface ConfigEntry { key: string; keyKind: "env" | "property"; value: string; line: number; kind: ConfigFileKind; placeholder?: { env: string; default: string | null } }
export declare function configFileKind(path: string): ConfigFileKind | null;
export declare function readConfigEntries(input: { path: string; text: string; kind?: ConfigFileKind | null }): ConfigEntry[];

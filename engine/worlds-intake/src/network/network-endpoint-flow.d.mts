export declare const ENDPOINT_FLOW_LANGUAGES: readonly string[];
export declare function endpointFlowLanguage(path: string): string | null;
/** One value at a sink: literal text, a configuration read, a remote read, a compiled-in read, or an opaque run-time value. */
export type EndpointPart = { lit: string } | { cfg: { key: string; keyKind: "env" | "property"; framework: string; fallback: unknown } } | { remote: string } | { compiled: string } | { opaque: true };
export interface FlowEndpoint { path: string; line: number; language: string; form: "url" | "address" | "host-http" | "host-https"; parts: EndpointPart[]; anchors: { path: string; line: number }[] }
export declare function analyseEndpointFlow(input: { files: { path: string; text: string }[]; frameworks?: { spring?: boolean } }): { endpoints: FlowEndpoint[] };

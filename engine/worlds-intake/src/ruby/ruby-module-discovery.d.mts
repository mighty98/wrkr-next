export interface RubyFileLoad {
  kind: 'require' | 'require_relative' | 'load';
  value: string;
  line: number;
}
export interface RubyFileLoadGap {
  code: 'dynamic-require' | 'autoload';
  detail: string;
  lines: number[];
}
export function discoverRubyFileLoads(text: string): {loads: RubyFileLoad[]; gaps: RubyFileLoadGap[]};

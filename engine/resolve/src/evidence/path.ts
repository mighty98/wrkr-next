/** Normalize model-authored source citations to repository paths without
 * accepting a different file. Structured agents commonly add :line, :line-col,
 * :start-end, #Lx-Ly, or "(lines x-y)" after a path they actually read. */
export function cleanEvidencePath(value: string): string {
  let path = value.trim().replace(/^`|`$/gu, "").replace(/\\/gu, "/").replace(/^\.\//u, "");
  path = path.replace(/\s+\((?:line|lines)\s+\d+(?:\s*[-–]\s*\d+)?\)$/iu, "");
  path = path.replace(/#L\d+(?:-L?\d+)?$/iu, "");
  path = path.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/u, "");
  return path;
}

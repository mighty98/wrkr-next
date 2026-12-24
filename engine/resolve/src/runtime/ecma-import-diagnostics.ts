import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import ts from "typescript";

export interface EcmaImportDiagnostic {
  kind: "unresolved-compiler-import";
  path: string;
  line: number;
  specifier: string;
}

/** Ask the existing compiler, including its ambient modules and conditional
 * resolution, about imports in the owned inputs it actually loaded. A missing
 * inherited type otherwise surfaces as an apparently invalid downstream field.
 * This does not infer an install command or substitute a source file for a
 * missing build output. Dynamic/computed runtime loading remains a separate gap.
 */
export function inspectEcmaImportDiagnostics(program: ts.Program, workspace: string, sourcePaths: ReadonlySet<string>): EcmaImportDiagnostic[] {
  const root = realpathSync(workspace), checker = program.getTypeChecker();
  const result: EcmaImportDiagnostic[] = [];
  for (const file of program.getSourceFiles()) {
    let absolute: string;
    try { absolute = realpathSync(file.fileName); } catch { absolute = resolve(file.fileName); }
    const path = relative(root, absolute).split(sep).join("/");
    if (!sourcePaths.has(path) || path === ".." || path.startsWith("../")) continue;
    const inspect = (literal: ts.StringLiteralLike): void => {
      if (checker.getSymbolAtLocation(literal)) return;
      result.push({ kind: "unresolved-compiler-import", path, line: file.getLineAndCharacterOfPosition(literal.getStart(file)).line + 1, specifier: literal.text });
    };
    for (const literal of ecmaCompilerImportLiterals(file)) inspect(literal);
  }
  return result.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.specifier.localeCompare(b.specifier));
}

export function ecmaCompilerImportLiterals(file: ts.SourceFile): ts.StringLiteralLike[] {
  const literals: ts.StringLiteralLike[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) literals.push(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) literals.push(node.moduleReference.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) literals.push(node.argument.literal);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) literals.push(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return literals;
}

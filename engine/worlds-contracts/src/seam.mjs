import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
const ambient = new Set([
    "AbortController", "AbortSignal", "Bun", "Date", "Deno", "EventSource", "Intl", "Temporal", "WebSocket", "clearImmediate", "clearInterval", "clearTimeout",
    "console", "crypto", "document", "fetch", "globalThis", "location", "navigator", "performance", "process", "queueMicrotask", "setImmediate", "setInterval", "setTimeout", "window",
]);
const ignoredKeys = new Set(["comments", "end", "errors", "extra", "innerComments", "leadingComments", "loc", "start", "tokens", "trailingComments"]);
/**
 * Turns module imports and ambient runtime authority used by one exported function into
 * explicit function parameters. The same deterministic transformation is repeated against
 * the immutable revision immediately before the product function is loaded.
 */
export function seamSource(entryPath, content, exportName) {
    if (!entryPath || !/^[A-Za-z_$][\w$]*$/u.test(exportName))
        throw new Error("Source seam requires a safe exported function identity.");
    const program = parse(content, {
        sourceType: "module", errorRecovery: false,
        plugins: ["typescript", ...(entryPath.endsWith("x") ? ["jsx"] : [])],
    }).program;
    const statements = array(program.body);
    const target = exportedFunction(statements, exportName);
    if (!target || !node(target.body))
        throw new Error(`Source seam cannot find exported function ${exportName}.`);
    if (statements.some((statement) => statement.type === "ExportNamedDeclaration" && node(statement.source)))
        throw new Error("Source seam cannot virtualize module re-exports.");
    const originalParameters = array(target.params).map((parameter) => slice(content, parameter));
    const imports = importBindings(statements);
    const targetIds = identifiers(target);
    const outsideIds = statements.filter((statement) => statement !== target && unwrapExport(statement) !== target && statement.type !== "ImportDeclaration").flatMap(identifiers);
    const bindings = [];
    for (const binding of imports.bindings) {
        const inTarget = targetIds.some((entry) => valueIdentifier(entry) && entry.node.name === binding.local);
        const outside = outsideIds.some((entry) => valueIdentifier(entry) && entry.node.name === binding.local);
        if (outside || !inTarget)
            throw new Error(`Source seam cannot safely move module binding ${binding.local} through one function boundary.`);
        bindings.push({ parameter: binding.local, local: binding.local, origin: "import", source: binding.source, imported: binding.imported });
    }
    const declared = declaredNames(target);
    const usedNames = new Set(identifiers(program).map((entry) => String(entry.node.name)));
    const globalNames = [...new Set(targetIds.filter(valueIdentifier).map((entry) => String(entry.node.name))
            .filter((name) => ambient.has(name) && !declared.has(name) && !imports.bindings.some((binding) => binding.local === name)))].sort();
    const globalMap = new Map();
    for (const name of globalNames) {
        const parameter = availableName(`__qa_${name}`, usedNames);
        usedNames.add(parameter);
        globalMap.set(name, parameter);
        bindings.push({ parameter, local: name, origin: "global", source: name, imported: name });
    }
    const indexed = bindings.map((binding, offset) => ({
        parameter: binding.parameter,
        index: originalParameters.length + offset,
        origin: binding.origin,
        source: binding.source,
        imported: binding.imported,
        operations: operationsFor(target, binding.local),
        operationCounts: operationCountsFor(target, binding.local),
        operationRefs: operationRefsFor(target, binding.local, entryPath, content),
        derived: derivedOperations(target, binding.local, entryPath, content),
    }));
    if (originalParameters.length + indexed.length > 12)
        throw new Error("Source seam exceeds the twelve-input proof boundary.");
    const callableParameters = [
        ...array(target.params).map((parameter, index) => {
            const name = parameter.type === "Identifier" ? String(parameter.name) : "";
            const operations = name ? operationsFor(target, name) : [];
            const derived = name ? derivedOperations(target, name, entryPath, content) : [];
            return { index, name, operations, operationCounts: operationCountsFor(target, name), operationRefs: operationRefsFor(target, name, entryPath, content), ...(derived.length ? { derived } : {}) };
        }).filter((item) => item.name && item.operations.length > 0),
        ...indexed.filter((binding) => binding.operations.length > 0).map(({ index, parameter: name, operations, operationCounts, operationRefs, derived }) => ({ index, name, operations, operationCounts, operationRefs, ...(derived.length ? { derived } : {}) })),
    ];
    if (indexed.length === 0)
        return { content, parameters: originalParameters.join(", "), plan: null, callableParameters };
    const edits = imports.declarations.map((declaration) => {
        const start = position(declaration, "start");
        const end = importEnd(content, declaration);
        return { start, end, text: content.slice(start, end).replace(/[^\r\n]/gu, "") };
    });
    const close = parameterClose(content, target);
    const beforeClose = content.slice(0, close).trimEnd();
    const separator = originalParameters.length === 0 ? "" : beforeClose.endsWith(",") ? " " : ", ";
    edits.push({ start: close, end: close, text: `${separator}${indexed.map((binding) => `${binding.parameter}: any`).join(", ")}` });
    for (const entry of targetIds) {
        const name = String(entry.node.name);
        const replacement = globalMap.get(name);
        if (!replacement || !valueIdentifier(entry))
            continue;
        if (entry.parent?.type === "ObjectProperty" && entry.parent.shorthand === true)
            throw new Error(`Source seam cannot rewrite shorthand ambient capability ${name}.`);
        edits.push({ start: position(entry.node, "start"), end: position(entry.node, "end"), text: replacement });
    }
    const output = edit(content, edits);
    const plan = {
        schemaVersion: 1, entryPath, exportName,
        sourceDigest: digest(`${entryPath}\0${content}`), outputDigest: digest(`${entryPath}\0${output}`), bindings: indexed,
    };
    return { content: output, parameters: [...originalParameters, ...indexed.map((binding) => `${binding.parameter}: any`)].join(", "), plan, callableParameters };
}
/** Recomputes and verifies the reviewed seam manifest before executing transformed source. */
export function applySeam(entryPath, content, exportName, expected) {
    const compiled = seamSource(entryPath, content, exportName);
    if (!compiled.plan || canonical(compiled.plan) !== canonical(expected))
        throw new Error("Source seam no longer matches its immutable reviewed manifest.");
    return compiled.content;
}
function exportedFunction(statements, name) {
    for (const statement of statements) {
        if (statement.type === "ExportNamedDeclaration" && node(statement.declaration) && statement.declaration.type === "FunctionDeclaration" && identifierName(statement.declaration.id) === name)
            return statement.declaration;
        if (statement.type === "FunctionDeclaration" && identifierName(statement.id) === name && array(statement.modifiers).some((modifier) => modifier.type === "ExportKeyword"))
            return statement;
    }
    return null;
}
function importBindings(statements) {
    const declarations = [];
    const bindings = [];
    for (const statement of statements) {
        if (statement.type !== "ImportDeclaration")
            continue;
        if (statement.importKind === "type")
            continue;
        const source = String(statement.source?.value ?? "");
        const runtime = array(statement.specifiers).filter((specifier) => specifier.importKind !== "type");
        if (runtime.length === 0)
            continue;
        declarations.push(statement);
        for (const specifier of runtime) {
            const local = identifierName(specifier.local);
            if (!local)
                throw new Error("Source seam has an invalid imported binding.");
            const imported = specifier.type === "ImportDefaultSpecifier" ? "default" : specifier.type === "ImportNamespaceSpecifier" ? "*" : identifierName(specifier.imported) ?? String(specifier.imported?.value ?? "");
            bindings.push({ local, source, imported });
        }
    }
    for (const statement of statements)
        if (statement.type === "ImportDeclaration" && statement.importKind !== "type" && array(statement.specifiers).length === 0)
            throw new Error("Source seam cannot virtualize side-effect-only imports.");
    return { declarations, bindings };
}
function operationCalls(scope, name) {
    const found = [];
    walk(scope, entry => {
        if (entry.node.type !== "CallExpression" && entry.node.type !== "OptionalCallExpression" && entry.node.type !== "NewExpression")
            return;
        const path = callPath(entry.node.callee, name);
        if (path !== null)
            found.push(operation(path, entry.node.type === "NewExpression"));
    });
    return found;
}
function operationsFor(scope, name) { return [...new Set(operationCalls(scope, name))].sort(); }
function operationCountsFor(scope, name) {
    const counts = {};
    for (const operation of operationCalls(scope, name))
        counts[operation] = (counts[operation] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}
function operationRefsFor(scope, name, entryPath, content) {
    const refs = {};
    walk(scope, entry => {
        if (entry.node.type !== "CallExpression" && entry.node.type !== "OptionalCallExpression" && entry.node.type !== "NewExpression")
            return;
        const path = callPath(entry.node.callee, name);
        if (path === null || entry.node.start === null)
            return;
        const key = operation(path, entry.node.type === "NewExpression");
        (refs[key] ??= []).push(`${entryPath}:${lineAt(content, entry.node.start)}`);
        for (const reference of argumentDefinitionRefs(scope, entry.node, entryPath, content))
            (refs[key] ??= []).push(reference);
    });
    return Object.fromEntries(Object.entries(refs).sort(([left], [right]) => left.localeCompare(right)).map(([key, values]) => [key, [...new Set(values)].sort((left, right) => referenceLine(left) - referenceLine(right) || left.localeCompare(right)).slice(0, 32)]));
}
/** Exact local definitions whose values are passed into a controlled call. */
function argumentDefinitionRefs(scope, call, entryPath, content) {
    const callStart = call.start ?? 0;
    const names = new Set(array(call.arguments).flatMap((argument) => identifiers(argument).filter((entry) => entry.parent === null || valueIdentifier(entry)).map((entry) => String(entry.node.name))));
    if (names.size === 0)
        return [];
    const nearest = new Map();
    walk(scope, entry => {
        if (entry.node.type !== "VariableDeclarator" || !node(entry.node.id) || entry.node.id.type !== "Identifier" || entry.node.start === null || entry.node.start >= callStart)
            return;
        const name = String(entry.node.id.name);
        if (!names.has(name))
            return;
        const current = nearest.get(name);
        if (!current || (current.start ?? -1) < entry.node.start)
            nearest.set(name, entry.node);
    });
    return [...nearest.values()].map((declaration) => `${entryPath}:${lineAt(content, declaration.start)}`).sort();
}
function referenceLine(reference) { return Number(reference.match(/:(\d+)$/u)?.[1] ?? Number.MAX_SAFE_INTEGER); }
function derivedOperations(scope, producer, entryPath, content) {
    const result = [];
    walk(scope, entry => {
        if (entry.node.type !== "VariableDeclarator" || !node(entry.node.id) || entry.node.id.type !== "Identifier" || !node(entry.node.init))
            return;
        const expression = unwrap(entry.node.init);
        if (expression.type !== "CallExpression" && expression.type !== "OptionalCallExpression" && expression.type !== "NewExpression")
            return;
        const path = callPath(expression.callee, producer);
        if (path === null)
            return;
        const name = String(entry.node.id.name);
        const operations = operationsFor(scope, name).filter((operation) => operation === "$call" || operation === "$new" || !operation.includes("."));
        if (operations.length)
            result.push({ producer: operation(path, expression.type === "NewExpression"), name, operations, operationCounts: operationCountsFor(scope, name), operationRefs: operationRefsFor(scope, name, entryPath, content) });
    });
    return [...new Map(result.map((item) => [`${item.producer}\0${item.name}`, item])).values()]
        .sort((left, right) => left.producer.localeCompare(right.producer) || left.name.localeCompare(right.name));
}
function callPath(value, root) {
    if (!node(value))
        return null;
    if (value.type === "Identifier")
        return value.name === root ? [] : null;
    if (value.type === "MemberExpression" || value.type === "OptionalMemberExpression") {
        const parent = callPath(value.object, root);
        if (parent === null || !node(value.property))
            return null;
        const property = value.computed === true ? value.property.type === "StringLiteral" ? String(value.property.value) : null : identifierName(value.property);
        return property === null ? null : [...parent, property];
    }
    return null;
}
function operation(path, construct) { return construct ? [...path, "$new"].join(".") : path.length ? path.join(".") : "$call"; }
function lineAt(content, index) { return content.slice(0, index).split("\n").length; }
function unwrap(value) {
    if (["AwaitExpression", "TSAsExpression", "TSTypeAssertion", "TSNonNullExpression", "ParenthesizedExpression"].includes(value.type) && node(value.argument ?? value.expression))
        return unwrap((value.argument ?? value.expression));
    return value;
}
function identifiers(scope) { const result = []; walk(scope, entry => { if (entry.node.type === "Identifier")
    result.push(entry); }); return result; }
function valueIdentifier(entry) {
    const { node: value, parent, key, ancestors } = entry;
    if (!parent)
        return false;
    if (["id", "local", "label", "typeName", "typeParameter"].includes(key))
        return false;
    if ((parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && key === "property" && parent.computed !== true)
        return false;
    if ((parent.type === "ObjectProperty" || parent.type === "ObjectMethod" || parent.type === "ClassMethod" || parent.type === "ClassProperty") && key === "key" && parent.computed !== true && parent.shorthand !== true)
        return false;
    if (["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier", "ExportSpecifier", "TSQualifiedName"].includes(parent.type))
        return false;
    if (ancestors.some((item) => item.node.type.startsWith("TS") && !["expression", "argument"].includes(item.key)))
        return false;
    if (value.type !== "Identifier")
        return false;
    return true;
}
function declaredNames(scope) {
    const names = new Set();
    walk(scope, entry => {
        const current = entry.node;
        if (current.type === "VariableDeclarator" || current.type === "FunctionDeclaration" || current.type === "FunctionExpression" || current.type === "ClassDeclaration" || current.type === "ClassExpression")
            collectBinding(current.id, names);
        if (current.type === "CatchClause")
            collectBinding(current.param, names);
        if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"].includes(current.type))
            for (const parameter of array(current.params))
                collectBinding(parameter, names);
    });
    return names;
}
function collectBinding(value, names) {
    if (!node(value))
        return;
    if (value.type === "Identifier") {
        names.add(String(value.name));
        return;
    }
    if (value.type === "AssignmentPattern" || value.type === "RestElement")
        return collectBinding(value.left ?? value.argument, names);
    if (value.type === "ObjectPattern")
        for (const property of array(value.properties))
            collectBinding(property.value ?? property.argument, names);
    if (value.type === "ArrayPattern")
        for (const element of array(value.elements))
            collectBinding(element, names);
    if (value.type === "TSParameterProperty")
        collectBinding(value.parameter, names);
}
function walk(root, visitor) {
    const visit = (current, parent, key, ancestors) => {
        visitor({ node: current, parent, key, ancestors });
        for (const [childKey, raw] of Object.entries(current)) {
            if (ignoredKeys.has(childKey))
                continue;
            const nextAncestors = [...ancestors, { node: current, key: childKey }];
            if (node(raw))
                visit(raw, current, childKey, nextAncestors);
            else if (Array.isArray(raw))
                for (const child of raw)
                    if (node(child))
                        visit(child, current, childKey, nextAncestors);
        }
    };
    visit(root, null, "", []);
}
function edit(content, edits) {
    const ordered = [...edits].sort((left, right) => right.start - left.start || right.end - left.end);
    let previous = content.length + 1;
    let output = content;
    for (const item of ordered) {
        if (item.start < 0 || item.end < item.start || item.end > content.length || item.end > previous)
            throw new Error("Source seam produced overlapping or invalid edits.");
        output = `${output.slice(0, item.start)}${item.text}${output.slice(item.end)}`;
        previous = item.start;
    }
    return output;
}
function parameterClose(content, target) {
    if (!node(target.body))
        throw new Error("Source seam target has no body.");
    const result = content.lastIndexOf(")", positionOf(target.body, "start"));
    if (result < positionOf(target, "start"))
        throw new Error("Source seam cannot locate the exported function parameter boundary.");
    return result;
}
function importEnd(content, declaration) {
    const end = positionOf(declaration, "end");
    if (content[end] === "\r" && content[end + 1] === "\n")
        return end + 2;
    if (content[end] === "\n")
        return end + 1;
    return end;
}
function unwrapExport(statement) { return statement.type === "ExportNamedDeclaration" && node(statement.declaration) ? statement.declaration : null; }
function availableName(base, names) { if (!names.has(base))
    return base; for (let index = 2; index < 100; index += 1)
    if (!names.has(`${base}_${index}`))
        return `${base}_${index}`; throw new Error("Source seam cannot allocate a bounded capability parameter."); }
function identifierName(value) { return node(value) && value.type === "Identifier" && typeof value.name === "string" ? value.name : null; }
function node(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof value.type === "string"); }
function array(value) { return Array.isArray(value) ? value.filter(node) : []; }
function positionOf(value, key) { const result = value[key]; if (typeof result !== "number")
    throw new Error("Source seam AST has no stable source range."); return result; }
function position(value, key) { return positionOf(value, key); }
function slice(content, value) { return content.slice(positionOf(value, "start"), positionOf(value, "end")).trim(); }
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function canonical(value) {
    const visit = (item) => Array.isArray(item) ? item.map(visit) : item && typeof item === "object"
        ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, visit(child)])) : item;
    return JSON.stringify(visit(value));
}

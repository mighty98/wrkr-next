import {parse} from '@babel/parser';
import { posix } from "node:path";
export function validateExecutableSlice(files, maximumFiles = 32, maximumBytes = 2 * 1024 * 1024) {
    if (files.length === 0 || files.length > maximumFiles)
        throw new Error("Executable source slice has an invalid file count.");
    const unique = new Map();
    let bytes = 0;
    for (const file of files) {
        if (!safeSlicePath(file.path) || unique.has(file.path))
            throw new Error(`Executable source slice has an invalid or duplicate path: ${file.path}`);
        bytes += Buffer.byteLength(file.content);
        if (bytes > maximumBytes)
            throw new Error("Executable source slice exceeds its byte limit.");
        unique.set(file.path, file);
    }
    for (const file of unique.values()) {
        for (const dependency of sliceImports(file.path, file.content))
            if (!unique.has(dependency))
                throw new Error(`Source slice ${file.path} imports a file outside its governed closure: ${dependency}`);
    }
    return [...unique.values()].sort((left, right) => left.path.localeCompare(right.path));
}
export function sliceImports(path, content) {
    if (/\b(?:Date\.now\s*\(|new\s+Date\s*\(|Math\.random\s*\(|performance\.now\s*\(|fetch\s*\(|process\b|globalThis\b|WebSocket\b|eval\s*\(|Function\s*\(|setTimeout\s*\(|setInterval\s*\(|setImmediate\s*\(|queueMicrotask\s*\(|import\s*\()/u.test(content))
        throw new Error(`Source slice ${path} uses an uncontrolled clock, environment, network, scheduler, or process capability.`);
    const imports = [];
    const ast = parse(content, {sourceType:'module',plugins:['typescript'],createImportExpressions:true});
    const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'ImportExpression' || node.type === 'CallExpression' && node.callee?.type === 'Import') throw new Error(`Source slice ${path} has an uncontrolled dynamic import.`);
        if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type) && node.source && node.importKind !== 'type' && node.exportKind !== 'type') imports.push(node.source.value);
        for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') visit(value);
    };
    visit(ast.program);
    return [...new Set(imports.map((specifier) => {
            if (!specifier.startsWith("."))
                throw new Error(`Source slice ${path} imports an uncontrolled package or platform capability: ${specifier}`);
            const resolved = posix.normalize(posix.join(posix.dirname(path), specifier));
            if (!safeSlicePath(resolved))
                throw new Error(`Source slice ${path} imports an invalid path: ${specifier}`);
            return resolved;
        }))].sort();
}
export function safeSlicePath(value) {
    return !value.includes("\\") && posix.normalize(value) === value && /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+\.(?:ts|js|mjs)$/u.test(value);
}

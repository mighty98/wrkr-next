/** Validate exactly the import edges substituted by the wrkr's loader. */
export function assertControlledImportEdges(source: string, importerPath: string, bindings: readonly {moduleSpecifier: string; exportName: string}[]): Array<{moduleSpecifier: string; exportName: string; localName: string}>;

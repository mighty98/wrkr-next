export interface ExecutableSliceFile {
    path: string;
    content: string;
}
export declare function validateExecutableSlice(files: ExecutableSliceFile[], maximumFiles?: number, maximumBytes?: number): ExecutableSliceFile[];
export declare function sliceImports(path: string, content: string): string[];
export declare function safeSlicePath(value: string): boolean;

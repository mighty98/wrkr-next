import { type WorldProgram } from './world-program.mjs';
export declare function observeWorldStage(input: unknown): {
    outcome: 'ok';
    output: unknown;
};
export declare function observeWorldPort(input: unknown): {
    outcome: 'ok';
    output: unknown;
};
export declare function observeWorldHistory(input: unknown): {
    outcome: 'ok';
    output: unknown;
};
export declare function validExecution(value: unknown, program: WorldProgram): boolean;

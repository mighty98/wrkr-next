import { type BrowserSimulationPlan, type SimulationReceipt } from "@thewrkr/worlds-contracts/browser-simulation";
/** Installs only schema/case/capture-bound browser boundaries before navigation. */
export declare class BrowserSimulator {
    #private;
    constructor(value: BrowserSimulationPlan, options?: {sourceOwnedOrigin:string;deadline:number});
    install<Context>(context: Context, baseUrl: string): Promise<void>;
    prepare<Page>(page: Page): Promise<void>;
    receipt(): SimulationReceipt;
    private http;
    private fallbackHttp;
    private installed;
    private unexpected;
    private block;
}

export interface BrowserWindows<Page=any,BrowserContext=any> {
 active:string; entries:Map<string,{page:Page;origin:string|null}>;
 guard:any;context:BrowserContext;storageState:any;sessionScript:any;
 events:Array<{action:'open'|'identify'|'switch'|'close';name:string;origin:string}>;
 transfers:Array<{direction:'upload'|'download';name:string;mimeType:string|null;bytes:number;digest:string}>;
 sessionTransitions:Array<{action:'clear'|'restore';stateDigest:string|null}>;
 deadline:()=>number;
}
export function browserWindows<Page,Context>(page:Page,baseUrl:string,guard:any,context:Context,options?:Record<string,any>):BrowserWindows<Page,Context>;
export function activeWindow<Page>(state:BrowserWindows<Page>):{page:Page;origin:string|null};
export function refreshWindowOwner(state:BrowserWindows):void;
export function act(state:BrowserWindows,action:any,baseUrl:string):Promise<any>;
export function observeBrowser(page:any,expectation:any,baseUrl:string,expiresAt?:number):Promise<{expectation:any;origin:string;path:string;locator:{count:number;visibleCount:number}|null;matched:boolean}>;
export function localBrowserDownload(page:any,action:any,timeout:number):Promise<BrowserWindows['transfers'][number]>;
export function assertJourneyHealthy(state:BrowserWindows):void;

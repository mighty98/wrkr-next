export function installBrowserSession(context:any,state:any,replaceCredentials?:boolean):Promise<{dispose():Promise<void>;[Symbol.asyncDispose]():Promise<void>}|null>;
export function clearBrowserSession(context:any,timeoutMs?:number):Promise<void>;

export interface BrowserCookie {
  name: string; value: string; domain: string; path: string; expires: number;
  httpOnly: boolean; secure: boolean; sameSite: "Strict" | "Lax" | "None";
}

export interface BrowserOriginState {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
  indexedDB?: unknown[];
}

export interface BrowserCredential {
  id: string; rpId: string; userHandle: string; privateKey: string; publicKey: string;
}

export interface BrowserSessionState {
  cookies: BrowserCookie[];
  origins: BrowserOriginState[];
  credentials?: BrowserCredential[];
  sessionStorage?: Array<{ origin: string; items: Array<{ name: string; value: string }> }>;
}

export function validateBrowserSession(value:unknown,expectedOrigin?:string):BrowserSessionState;
export function browserSessionDigest(value:BrowserSessionState):string;
export function assertBrowserSessionScope(state:BrowserSessionState,expectedOrigin:string):void;
export function playwrightState(value:BrowserSessionState):{cookies:BrowserCookie[];origins:BrowserOriginState[]};

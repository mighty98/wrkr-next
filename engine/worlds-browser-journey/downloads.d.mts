export interface OwnedDownloadLease {
  downloadDirectory: string;
  readDownload(guid: string, maximumBytes: number): Promise<{bytes:number;digest:string}>;
}
export interface OwnedDownloads {
  (page:any,action:{role:string;name:string;expectedName:string|null;maximumBytes:number},timeout:number):Promise<{direction:'download';name:string;mimeType:null;bytes:number;digest:string}>;
  assertHealthy():void;
  dispose():Promise<void>;
}
export function ownedDownloads(browser:any,page:any,lease:OwnedDownloadLease,origin:string):Promise<OwnedDownloads>;

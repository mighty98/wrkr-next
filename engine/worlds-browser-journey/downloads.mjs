export async function ownedDownloads(browser,page,lease,origin){
 const pageCdp=await page.context().newCDPSession(page);let targetInfo;try{({targetInfo}=await pageCdp.send('Target.getTargetInfo'));}finally{await pageCdp.detach();}
 const cdp=await browser.newBrowserCDPSession();let permitted=false,violation=null;const unreviewed=event=>{if(!permitted){violation='Unreviewed download began';void cdp.send('Browser.cancelDownload',{guid:event.guid}).catch(()=>{});}};cdp.on('Browser.downloadWillBegin',unreviewed);const browserContextId=targetInfo.browserContextId;
 try{await cdp.send('Browser.setDownloadBehavior',{behavior:'allowAndName',browserContextId,downloadPath:lease.downloadDirectory,eventsEnabled:true});}catch(error){await cdp.detach().catch(()=>{});throw error;}
 const download=async(activePage,action,timeout)=>{
  if(violation)throw Error(violation);if(permitted)throw Error('A reviewed download is already active');
  const frameSession=await activePage.context().newCDPSession(activePage);let frameTree;try{({frameTree}=await frameSession.send('Page.getFrameTree'));}finally{await frameSession.detach();}
  let guid,name,settle,reject;const done=new Promise((resolve,fail)=>{settle=resolve;reject=fail;});done.catch(()=>{});
  const refused=(event,error)=>{violation=error.message;void cdp.send('Browser.cancelDownload',{guid:event.guid,browserContextId}).catch(()=>{});reject(error);};
  const started=event=>{if(guid){refused(event,Error('Multiple downloads from one reviewed action'));return;}try{if(event.frameId!==frameTree.frame.id)throw Error('Download did not originate in reviewed active window');if(new URL(event.url).origin!==origin)throw Error('Download left owned origin');guid=event.guid;name=event.suggestedFilename;if(action.expectedName!==null&&name!==action.expectedName)throw Error('Download name differs from review');}catch(error){refused(event,error);}};
  const progress=event=>{if(event.guid!==guid)return;if(Math.max(event.receivedBytes,event.totalBytes)>action.maximumBytes)reject(Error('Download exceeded reviewed byte bound'));else if(event.state==='completed')settle();else if(event.state==='canceled')reject(Error('Reviewed download canceled'));};
  permitted=true;cdp.on('Browser.downloadWillBegin',started);cdp.on('Browser.downloadProgress',progress);
  const timer=setTimeout(()=>reject(Error('Reviewed download deadline expired')),timeout);let complete=false;
  try{await activePage.getByRole(action.role,{name:action.name,exact:true}).click({timeout});await done;const measured=await lease.readDownload(guid,action.maximumBytes);if(violation)throw Error(violation);complete=true;return {direction:'download',name,mimeType:null,...measured};}
  finally{permitted=false;clearTimeout(timer);cdp.off('Browser.downloadWillBegin',started);cdp.off('Browser.downloadProgress',progress);if(!complete&&guid)await cdp.send('Browser.cancelDownload',{guid,browserContextId}).catch(()=>{});}
 };
 download.assertHealthy=()=>{if(violation)throw Error(violation);};download.dispose=async()=>{cdp.off('Browser.downloadWillBegin',unreviewed);await cdp.detach();};return download;
}

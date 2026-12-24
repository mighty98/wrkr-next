/** Exact bytes occupied by the events array value in two-space formatted root JSON. */
export const recentEventBytes=events=>Buffer.byteLength(JSON.stringify({events},null,2),'utf8')-Buffer.byteLength('{\n  "events": ','utf8')-2;
export function boundRecentEvents(events,{maxBytes,maxCount=10000}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<4096||!Number.isSafeInteger(maxCount)||maxCount<1)throw new Error('Invalid recent event budget');
 let start=Math.max(0,events.length-maxCount);
 if(recentEventBytes(events.slice(start))>maxBytes){
  let low=start,high=events.length;
  while(low<high){const middle=Math.floor((low+high)/2);if(recentEventBytes(events.slice(middle))>maxBytes)low=middle+1;else high=middle;}
  start=low;
 }
 const retained=events.slice(start);return {events:retained,bytes:recentEventBytes(retained),evicted:start};
}

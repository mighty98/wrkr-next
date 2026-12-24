import { createHash } from "node:crypto";
/** Source verification only: native symbols describe bodies, while formals can
 * precede the body on earlier lines. Recover an unambiguous header from the
 * already digest-bound file; this does not infer types or create call facts. */
interface Token { text: string; offset: number; line: number; column: number; endOffset: number }
interface Formal { token: Token | null; typeStart: number }
interface Header { startOffset: number; endOffset: number; bodyOffset: number; identity: string; startLine: number; endLine: number; receiver: Formal[]; parameters: Formal[]; results: Formal[] }
const identifier = /^[\p{L}_][\p{L}\p{Nd}_]*$/u;
const keywords = new Set("break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var".split(" "));
const isName = (value: string | undefined) => value !== undefined && identifier.test(value) && !keywords.has(value);

export function goSourceFormalVerifier(content: Buffer, path: string) {
  if (content.length > 16_000_000) throw new Error("Go formal source scan exceeds its byte bound.");
  const text = content.toString("utf8"), tokens: Token[] = [];
  let cursor = 0, byte = 0, line = 1, column = 1;
  const advance = (end: number) => {
    const value = text.slice(cursor, end), length = Buffer.byteLength(value), newline = value.lastIndexOf("\n");
    if (newline >= 0) { line += value.split("\n").length - 1; column = Buffer.byteLength(value.slice(newline + 1)) + 1; } else column += length;
    byte += length; cursor = end;
  };
  const name = /[\p{L}_][\p{L}\p{Nd}_]*/uy;
  while (cursor < text.length) {
    if (/\s/u.test(text[cursor]!)) { let end = cursor + 1; while (end < text.length && /\s/u.test(text[end]!)) end++; advance(end); continue; }
    if (text.startsWith("//", cursor)) { const end = text.indexOf("\n", cursor + 2); advance(end < 0 ? text.length : end); continue; }
    if (text.startsWith("/*", cursor)) { const end = text.indexOf("*/", cursor + 2); if (end < 0) throw new Error("Unterminated Go source comment."); advance(end + 2); continue; }
    const start = { offset: byte, line, column }, quote = text[cursor]!;
    if (quote === '"' || quote === "'" || quote === "`") {
      let end = cursor + 1, closed = false;
      for (; end < text.length; end++) {
        if (quote !== "`" && text[end] === "\\") { end++; continue; }
        if (text[end] === quote) { end++; closed = true; break; }
      }
      if (!closed) throw new Error("Unterminated Go source literal.");
      tokens.push({ text: "<literal>", ...start, endOffset: start.offset+Buffer.byteLength(text.slice(cursor,end)) }); advance(end);
    } else {
      name.lastIndex = cursor;
      const match = name.exec(text), value = match?.[0] ?? (text.startsWith("...", cursor) ? "..." : text.startsWith("<-", cursor) ? "<-" : text[cursor]!);
      tokens.push({ text: value, ...start, endOffset: start.offset+Buffer.byteLength(value) }); advance(cursor + value.length);
    }
    if (tokens.length > 500_000) throw new Error("Go formal source scan exceeds its token bound.");
  }
  const pairs = new Map<number, number>(), stack: number[] = [], close: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i]!.text;
    if (value === "(" || value === "[" || value === "{") { stack.push(i); if (stack.length > 512) throw new Error("Go source delimiter depth exceeds its bound."); }
    else if (close[value]) { const open = stack.pop(); if (open === undefined || tokens[open]!.text !== close[value]) throw new Error("Unbalanced Go source delimiters."); pairs.set(open, i); }
  }
  if (stack.length) throw new Error("Unbalanced Go source delimiters.");
  const at = (i: number) => tokens[i]?.text;
  const groupEnd = (i: number, value: string) => at(i) === value ? (pairs.get(i) ?? -2) + 1 : -1;
  const typeEnd = (i: number, depth = 0): number => {
    if (depth > 64 || i >= tokens.length) return -1;
    const value = at(i);
    if (value === "*" || value === "...") return typeEnd(i + 1, depth + 1);
    if (value === "[") { const end = groupEnd(i, "["); return end < 0 ? -1 : typeEnd(end, depth + 1); }
    if (value === "map") { const end = groupEnd(i + 1, "["); return end < 0 ? -1 : typeEnd(end, depth + 1); }
    if (value === "chan") return typeEnd(i + (at(i + 1) === "<-" ? 2 : 1), depth + 1);
    if (value === "<-") return at(i + 1) === "chan" ? typeEnd(i + 2, depth + 1) : -1;
    if (value === "struct" || value === "interface") return groupEnd(i + 1, "{");
    if (value === "(") { const end=groupEnd(i,"("); return end>i+1&&typeEnd(i+1,depth+1)===end-1?end:-1; }
    if (value === "func") {
      const params = groupEnd(i + 1, "("); if (params < 0) return -1;
      if (at(params) === "(") return groupEnd(params, "(");
      const result = typeEnd(params, depth + 1); return result < 0 ? params : result;
    }
    if (!isName(value)) return -1;
    let end = i + 1;
    if (at(end) === ".") { if (!isName(at(end + 1))) return -1; end += 2; }
    if (at(end) === "[") end = groupEnd(end, "[");
    return end;
  };
  const formals = (open: number): Formal[] | null => {
    const end = pairs.get(open); if (at(open) !== "(" || end === undefined) return null;
    const segments: Array<[number, number]> = []; let begin = open + 1;
    for (let i = begin; i < end; i++) {
      if (pairs.has(i)) { i = pairs.get(i)!; continue; }
      if (at(i) === ",") { if (begin === i) return null; segments.push([begin, i]); begin = i + 1; }
    }
    if (begin < end) segments.push([begin, end]);
    const named = segments.some(([a, b]) => isName(at(a)) && a + 1 < b && typeEnd(a + 1) === b);
    const result: Formal[] = [], pending: number[] = [];
    for (const [a, b] of segments) {
      if (!named) { if (typeEnd(a) !== b) return null; result.push({ token: null, typeStart: a }); continue; }
      if (!isName(at(a))) return null;
      if (a + 1 === b) { pending.push(a); continue; }
      if (typeEnd(a + 1) !== b) return null;
      for (const p of [...pending, a]) result.push({ token: tokens[p]!, typeStart: a + 1 });
      pending.length = 0;
    }
    return pending.length ? null : result;
  };
  const headers = new Map<string, Header[]>();
  for (let i = 0; i < tokens.length; i++) {
    if (at(i) !== "func") continue;
    let next = i + 1, receiver: Formal[] = [], identity = "";
    if (at(next) === "(" && isName(at(groupEnd(next, "("))) && at(groupEnd(next, "(") + 1) === "(") {
      const found = formals(next), end = groupEnd(next, "("); if (!found || found.length !== 1 || end < 0) continue;
      receiver = found; let type = found[0]!.typeStart; if (at(type) === "*") type++;
      if (!isName(at(type))) continue;
      identity = `${at(type)}.${at(end)}`; next = end + 1;
    } else if (isName(at(next))) { identity = at(next)!; next++; if (at(next) === "[") next = groupEnd(next, "["); }
    else identity = `${path}:func@${tokens[i]!.line}:${tokens[i]!.column}`;
    const parameters = formals(next), end = groupEnd(next, "("); if (!parameters || end < 0) continue;
    next = end;
    let results: Formal[] = [];
    if (at(next) === "(") { const parsed = formals(next); if (!parsed) continue; results = parsed; next = groupEnd(next, "("); }
    else if (at(next) !== "{") {const typeStart=next;next=typeEnd(next);if(next>typeStart)results=[{token:null,typeStart}];}
    if (at(next) !== "{") continue;
    const bodyEnd = pairs.get(next); if (bodyEnd === undefined) continue;
    const header = { startOffset: tokens[i]!.offset, endOffset: tokens[bodyEnd]!.offset + 1, bodyOffset: tokens[next]!.offset, identity, startLine: tokens[next]!.line, endLine: tokens[bodyEnd]!.line, receiver, parameters, results }, key = JSON.stringify([identity, header.startLine, header.endLine]);
    headers.set(key, [...(headers.get(key) ?? []), header]);
    if (identity === "init" && receiver.length === 0 && parameters.length === 0 && results.length === 0) {
      const physical = { ...header, identity: `init@${path}:${header.startOffset}` }, physicalKey = JSON.stringify([physical.identity, physical.startLine, physical.endLine]);
      headers.set(physicalKey, [...(headers.get(physicalKey) ?? []), physical]);
    }
  }
  const verify = (owner: string, startLine: number, endLine: number, kind: "receiver" | "argument", index: number | undefined, offset: number) => {
    const identity = owner.slice(owner.indexOf("#") + 1), matches = headers.get(JSON.stringify([identity, startLine, endLine])) ?? [];
    if (matches.length !== 1) return false;
    const candidate = kind === "receiver" ? matches[0]!.receiver[0] : matches[0]!.parameters[index ?? -1];
    return candidate?.token?.offset === offset && candidate.token.text !== "_";
  };
  return Object.assign(verify, { result(owner: string, startLine: number, endLine: number, index: number, offset: number) {
    const identity = owner.slice(owner.indexOf("#") + 1), matches = headers.get(JSON.stringify([identity, startLine, endLine])) ?? [];
    if (matches.length !== 1 || !Number.isSafeInteger(index) || index < 0) return false;
    const candidate = matches[0]!.results[index];
    return candidate?.token?.offset === offset && candidate.token.text !== "_";
  }, typeSpan(startOffset: number, endOffset: number) {
    // Reuse this source scanner's type grammar. A widened type argument must
    // not swallow allocation value operands (and thereby hide their effects).
    let lo=0,hi=tokens.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(tokens[mid]!.offset<startOffset)lo=mid+1;else hi=mid;}
    if(tokens[lo]?.offset!==startOffset)return false;
    const end=typeEnd(lo);if(end<=lo)return false;
    const last=tokens[end-1];return Boolean(last&&last.offset+Buffer.byteLength(last.text)===endOffset);
  }, tupleDefinition(identifierOffset:number,initializerStart:number,initializerEnd:number,ordinal:number,arity:number,kind:"call"|"assertion"="call") {
    if(!Number.isSafeInteger(ordinal)||!Number.isSafeInteger(arity)||arity<2||arity>64||ordinal<0||ordinal>=arity)return false;
    const identifierIndex=tokens.findIndex(t=>t.offset===identifierOffset),rhs=tokens.findIndex(t=>t.offset===initializerStart);
    if(identifierIndex<0||rhs<0||!isName(at(identifierIndex))||at(identifierIndex)==='_')return false;
    let begin=identifierIndex;
    for(let i=0;i<ordinal;i++){if(at(begin-1)!==','||!isName(at(begin-2)))return false;begin-=2;}
    let next=begin;const names:Token[]=[];
    for(let i=0;i<arity;i++){if(!isName(at(next)))return false;names.push(tokens[next]!);next++;if(i<arity-1){if(at(next)!==',')return false;next++;}}
    if(names[ordinal]!.offset!==identifierOffset)return false;
    if(at(next)===':'&&at(next+1)==='='){next+=2;}
    else if(at(next)==='='){
      if(at(begin-1)!=='var'){
        // A grouped ValueSpec must sit directly in the nearest var (...) group,
        // not inside a nested expression or function body in that declaration.
        let enclosing=-1,close=-1;
        for(const [open,end] of pairs)if(open<begin&&end>next&&open>enclosing){enclosing=open;close=end;}
        if(at(enclosing)!=='('||at(enclosing-1)!=='var'||tokens[close]!.offset<initializerEnd)return false;
      }
      next++;
    }
    else return false;
    if(next!==rhs)return false;
    // The single initializer is one balanced ordinary call (possibly parenthesized).
    let callStart=rhs,callEnd=tokens.findIndex(t=>t.endOffset===initializerEnd);
    if(callEnd<callStart)return false;
    while(at(callStart)==='('&&pairs.get(callStart)===callEnd){callStart++;callEnd--;}
    if(at(callEnd)!==')')return false;
    let callOpen=-1;for(let i=callStart;i<callEnd;i++){if(at(i)==='('&&pairs.get(i)===callEnd){callOpen=i;break;}const end=pairs.get(i);if(end!==undefined)i=end;}
    if(callOpen<=callStart)return false;
    if(kind==='assertion'&&(arity!==2||at(callOpen-1)!=='.'||typeEnd(callOpen+1)!==callEnd))return false;
    const after=tokens[callEnd+1];if(after?.text===',')return false;
    // No preceding LHS can be hidden, even if the selected ordinal looks valid.
    if(at(begin-1)===','||at(begin-1)==='.')return false;
    return true;
  }, newArgument(startOffset:number,endOffset:number) {
    const begin=tokens.findIndex(t=>t.offset===startOffset);if(begin<0||at(begin)!=='new'||at(begin+1)!=='(')return undefined;
    const close=pairs.get(begin+1);if(close===undefined||tokens[close]!.offset+1!==endOffset||close<=begin+2)return undefined;
    for(let i=begin+2;i<close;i++){if(at(i)===',')return undefined;const end=pairs.get(i);if(end!==undefined&&end>i)i=end;}
    return {startOffset:tokens[begin+2]!.offset,endOffset:tokens[close-1]!.endOffset};
  }, finiteTableLoop(startOffset:number,endOffset:number) {
    const begin=tokens.findIndex(t=>t.offset===startOffset);if(begin<0||at(begin)!=='for')return undefined;
    let open=begin+1;while(open<tokens.length&&at(open)!=='{')open++;const close=pairs.get(open);if(close===undefined||tokens[close]!.offset+1!==endOffset)return undefined;
    const header=tokens.slice(begin+1,open),semis=header.flatMap((t,i)=>t.text===';'?[i]:[]);if(semis.length!==2)return undefined;
    const init=header.slice(0,semis[0]),condition=header.slice(semis[0]!+1,semis[1]),post=header.slice(semis[1]!+1),name=init[0]?.text;
    if(!name||!isName(name)||init[1]?.text!==':'||init[2]?.text!=='='||condition[0]?.text!==name||condition[1]?.text!=='<'||post.map(t=>t.text).join('')!==name+'++')return undefined;
    const integer=(ts:Token[])=>{const raw=ts.map(t=>t.text).join('');return /^(?:0|[1-9][0-9]*)$/u.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):undefined;};
    const start=integer(init.slice(3));if(start===undefined)return undefined;const boundTokens=condition.slice(2),bound=integer(boundTokens),array=boundTokens.length===4&&boundTokens[0]!.text==='len'&&boundTokens[1]!.text==='('&&isName(boundTokens[2]!.text)&&boundTokens[3]!.text===')'?boundTokens[2]!.text:undefined;if(bound===undefined&&!array)return undefined;
    let body=tokens.slice(open+1,close);if(body.at(-1)?.text===';')body=body.slice(0,-1);if(body.length<6||!isName(body[0]?.text)||body[1]?.text!=='['||body[2]?.text!==name||body[3]?.text!==']'||body[4]?.text!=='='||array&&body[0]!.text!==array)return undefined;
    const rhs=body.slice(5);if(rhs.some((t,i)=>[';','{','}','&','<-','func','go','defer','return','break','continue'].includes(t.text)||t.text==='('&&i>0&&isName(rhs[i-1]!.text)))return undefined;
    const extent=(ts:Token[])=>({startOffset:ts[0]!.offset,endOffset:ts.at(-1)!.offset+Buffer.byteLength(ts.at(-1)!.text)});
    return {inductionOffset:init[0]!.offset,inductionName:name,start,bound,array:body[0]!.text,usesArrayLength:array!==undefined,init:extent(init),condition:extent(condition),post:extent(post),assignment:extent(body),lhs:extent(body.slice(0,4)),rhs:extent(rhs)};
  }, declaration(owner:string,startOffset:number,endOffset:number) {
    const identity=owner.slice(owner.indexOf("#")+1);
    const found=[...headers.values()].flat().filter(header=>header.identity===identity&&header.startOffset===startOffset&&header.endOffset===endOffset);
    return found.length===1?{startOffset:found[0]!.startOffset,endOffset:found[0]!.endOffset,bodyOffset:found[0]!.bodyOffset,startLine:found[0]!.startLine,endLine:found[0]!.endLine,parameterCount:found[0]!.parameters.length,resultCount:found[0]!.results.length,receiver:found[0]!.receiver.length>0}:undefined;
  }, functionLiteral(startOffset:number,endOffset:number) {
    const found=[...headers.values()].flat().filter(header=>header.identity.startsWith(`${path}:func@`)&&header.startOffset===startOffset&&header.endOffset===endOffset&&header.receiver.length===0);
    if(found.length!==1)return undefined;const header=found[0]!;
    return {bodyOffset:header.bodyOffset,startOffset:header.startOffset,endOffset:header.endOffset,parameters:header.parameters.map(p=>p.token?.offset??null),results:header.results.map(p=>p.token?.offset??null)};
  }, namedFunctionType(name:string,startOffset:number,endOffset:number) {
    const matches:Array<{parameterCount:number;resultCount:number;variadic:boolean;parameterTypeTokens:string[][];resultTypeTokens:string[][]}>=[];
    const check=(spec:number)=>{if(at(spec)!==name||tokens[spec]?.offset!==startOffset||at(spec+1)!=='func')return;const end=typeEnd(spec+1);if(end<=spec+1||tokens[end-1]?.endOffset!==endOffset)return;const parameters=formals(spec+2),after=groupEnd(spec+2,'(');if(!parameters||after<0)return;let results:Formal[]=[];if(at(after)==='('){const parsed=formals(after);if(!parsed)return;results=parsed;}else if(after<end)results=[{token:null,typeStart:after}];matches.push({parameterCount:parameters.length,resultCount:results.length,variadic:parameters.some(parameter=>at(parameter.typeStart)==='...'),parameterTypeTokens:parameters.map(parameter=>tokens.slice(parameter.typeStart,typeEnd(parameter.typeStart)).map(token=>token.text)),resultTypeTokens:results.map(result=>tokens.slice(result.typeStart,typeEnd(result.typeStart)).map(token=>token.text))});};
    let depth=0;for(let i=0;i<tokens.length;i++){if(at(i)==='{'){depth++;continue;}if(at(i)==='}'){depth--;continue;}if(depth!==0||at(i)!=='type')continue;if(at(i+1)==='('){const close=pairs.get(i+1);if(close===undefined)return undefined;for(let j=i+2;j<close;j++){check(j);const end=pairs.get(j);if(end!==undefined)j=end;}i=close;}else check(i+1);}
    return matches.length===1?matches[0]:undefined;
  }, controlTokens(startOffset:number,endOffset:number) {return tokens.filter(token=>token.offset>=startOffset&&token.endOffset<=endOffset).map(token=>({...token}));
  }, embeddedStructField(ownerName:string,fieldIndex:number,fieldName:string,startOffset:number,endOffset:number) {
    let matches=0;
    const check=(spec:number)=>{if(at(spec)!==ownerName)return;let body=spec+1;if(at(body)==='[')body=(pairs.get(body)??-2)+1;if(at(body)!=='struct'||at(body+1)!=='{')return;const open=body+1,close=pairs.get(open);if(close===undefined)return;let ordinal=0,begin=open+1;
      const field=(first:number,last:number)=>{while(first<last&&at(first)===';')first++;if(first===last)return;let typeLast=last;if(at(typeLast-1)==='<literal>')typeLast--;
        let cursor=first;if(at(cursor)==='*')cursor++;let name=at(cursor);if(!isName(name))return;cursor++;if(at(cursor)==='.'){name=at(cursor+1);cursor+=2;}if(at(cursor)==='[')cursor=(pairs.get(cursor)??-2)+1;
        const embedded=cursor===typeLast;let count=1;if(!embedded){let n=first;while(at(n+1)===','&&isName(at(n+2))){count++;n+=2;}}
        if(ordinal===fieldIndex&&embedded&&name===fieldName&&tokens[first]!.offset===startOffset&&tokens[last-1]!.endOffset===endOffset)matches++;
        ordinal+=count;
      };
      for(let j=begin;j<close;j++){if(at(j)===';'){field(begin,j);begin=j+1;continue;}const end=pairs.get(j);if(end!==undefined){if(end>=close)return;j=end;}const t=tokens[j]!,next=tokens[j+1];if(next&&j+1<close&&(isName(t.text)||['<literal>',')',']','}'].includes(t.text))&&content.subarray(t.endOffset,next.offset).includes(10)){field(begin,j+1);begin=j+1;}}
      field(begin,close);
    };
    let depth=0;for(let i=0;i<tokens.length;i++){if(at(i)==='{'){depth++;continue;}if(at(i)==='}'){depth--;continue;}if(depth!==0||at(i)!=='type')continue;if(at(i+1)==='('){const close=pairs.get(i+1);if(close===undefined)return false;for(let j=i+2;j<close;j++){check(j);const end=pairs.get(j);if(end!==undefined)j=end;}i=close;}else check(i+1);}
    return matches===1;
  }, callDesignator(startOffset:number,endOffset:number,designatorStartOffset:number,designatorEndOffset:number) {
    const begin=tokens.findIndex(token=>token.offset===startOffset),end=tokens.findIndex(token=>token.endOffset===designatorEndOffset);
    if(begin<0||end<begin||designatorStartOffset!==startOffset||at(end+1)!=='(')return false;
    const close=pairs.get(end+1);return close!==undefined&&tokens[close]!.endOffset===endOffset;
  }, ownerExtent(owner: string, startLine: number, endLine: number, entryId?: string) {
    const identity=owner.slice(owner.indexOf("#")+1);
    const matches=(headers.get(JSON.stringify([identity,startLine,endLine]))??[]).filter(header=>entryId===undefined||createHash("sha256").update(`${path}:${header.bodyOffset}`).digest("hex")===entryId);
    return matches.length===1?{startOffset:matches[0]!.startOffset,endOffset:matches[0]!.endOffset,bodyOffset:matches[0]!.bodyOffset}:undefined;
  }});
}

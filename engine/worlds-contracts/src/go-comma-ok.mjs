// Only source-bound type-assertion tuples are supported. This proves value
// dependency, not assertion success, dynamic type, or a successful call.
export function validateGoCommaOkResult(node,nodes,types){
 const fail=()=>{throw Error('Invalid Go comma-ok result provenance');};
 const tuple=nodes[node?.tuple];if(node?.kind!=='comma-ok-result'||![0,1].includes(node.resultIndex)||tuple?.kind!=='operation'||tuple.operation!=='type-assert'||tuple.operands.length!==1||tuple.operands[0].evaluation!=='always'||!Array.isArray(types)||!node.unknowns.includes('evaluation-dynamic-type-assertion-unresolved')||node.operands.length!==1||node.operands[0].node!==node.tuple||node.operands[0].evaluation!=='always'||node.source.startOffset!==tuple.source.startOffset||node.source.endOffset!==tuple.source.endOffset)fail();
 const table=new Map(types.map(row=>[row.id,row.type])),shape=table.get(tuple.typeKey);if(shape?.kind!=='tuple'||shape.elements.length!==2||node.typeKey!==shape.elements[node.resultIndex]||!table.has(shape.elements[0])||table.get(shape.elements[1])?.kind!=='basic'||table.get(shape.elements[1])?.name!=='bool')fail();
 return node;
}

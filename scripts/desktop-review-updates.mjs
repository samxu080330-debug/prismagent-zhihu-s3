// Apply the reviewed desktop updates at packaging time; the approved artwork stays unchanged.
function once(ui, from, to) {
  if(ui.split(from).length!==2)throw Error('Unexpected desktop review integration point: '+from.slice(0,90));
  return ui.replace(from,()=>to);
}
function replaceBlock(ui,start,end,replacement){
  const a=ui.indexOf(start),b=ui.indexOf(end,a);
  if(a<0||b<=a)throw Error('Unexpected desktop review block: '+start);
  return ui.slice(0,a)+replacement+ui.slice(b);
}
export function updateDesktopReview(ui) {
  ui=once(ui,"function ReviewEvidenceCard(",[
    "function prismSourceUrl(material) {",
    "  for (const value of [material.url,material.href,material.source]) {",
    "    if (typeof value!=='string') continue;",
    "    try { const url=new URL(value); if(['http:','https:'].includes(url.protocol))return url.href; } catch {}",
    "  }",
    "  return null;",
    "}",
    "function prismIsZhihu(material) {",
    "  if (['知乎','zhihu'].includes(String(material.platform||'').trim().toLowerCase())) return true;",
    "  const url=prismSourceUrl(material);",
    "  if (!url) return false;",
    "  const host=new URL(url).hostname.toLowerCase();",
    "  return host==='zhihu.com'||host.endsWith('.zhihu.com');",
    "}",
    "function PrismZhihuBadge({material}) {",
    "  return prismIsZhihu(material)?H('span',{className:'prism-zhihu-badge'},'知乎'):null;",
    "}",
    "",
    "function ReviewEvidenceCard("
  ].join("\n"));
  ui=once(ui,"H('dt',null,'来源'),H('dd',null,[material.source","H('dt',null,'来源'),H('dd',null,H(PrismZhihuBadge,{material}),[material.source");
  ui=once(ui,"i=e.platform===`知乎`","i=prismIsZhihu(e)");
  ui=once(ui,"z(`div`,{className:`v2d-tags`},e.relation","z(`div`,{className:`v2d-tags`},z(PrismZhihuBadge,{material:e}),e.relation");
  ui=once(ui,"children:[e.source,(0,w.jsx)(`span`,{className:`state st-plain`","children:[H(PrismZhihuBadge,{material:e}),e.source,(0,w.jsx)(`span`,{className:`state st-plain`");
  ui=once(ui,"return H('li',{key:material.id},url?H('a'","return H('li',{key:material.id},H(PrismZhihuBadge,{material}),url?H('a'");
  ui=once(ui,"      if(point)setRouteDialog({route,point});","      setRouteDialog({route,point:point??null});");
  ui=once(ui,"H(\"section\",{className:\"lab-reading-choices\",\"aria-labelledby\":\"lab-reading-topic\"},\n        H(\"p\",{className:\"lab-reading-label\"},\"当前事项\")","H(\"section\",{className:\"lab-reading-choices\",\"aria-labelledby\":\"lab-reading-topic\"},\n        H(\"p\",{className:\"lab-plan-hint\"},\"点击不同方案，查看不同情形\"),\n        H(\"p\",{className:\"lab-reading-label\"},\"当前事项\")");
  ui=once(ui,"H('small',{style:{flex:'none',whiteSpace:'nowrap'}},material.platform||(material.source===url?'用户链接':material.status))","H('small',{style:{flex:'none',whiteSpace:'nowrap'}},prismIsZhihu(material)?H(PrismZhihuBadge,{material}):material.platform||(material.source===url?'用户链接':material.status))");
  ui=replaceBlock(ui,"function ReviewBlind(","\nfunction ClueRelationMap",[
    "function ReviewBlind({matter,data,items,openEvidence,annotations,annotate,onBack,continueTo}) {",
    "  const {blind:rows,context}=reviewBlindRows(items,data);",
    "  function renderItem(item,index) {",
    "    const status=verificationFor(item,annotations).status;",
    "    const title=item.text;",
    "    const basis=item.quote||(item.links??[]).map(id=>matter.clues.find(clue=>clue.id===id&&clue.status!=='不相关')?.text).find(Boolean);",
    "    return H('li',{key:item.id,className:'prism-numbered-blind'},",
    "      H('details',{className:'prism-blind-card',open:index===0},",
    "        H('summary',{className:'prism-blind-card-head'},",
    "          H('span',{className:'prism-blind-number'},String(index+1).padStart(2,'0')),",
    "          H('span',{className:'prism-blind-title'},title),",
    "          H('span',{className:'review-blind-status'},status),",
    "          H('span',{className:'prism-blind-chevron','aria-hidden':true},'⌄')),",
    "        H('div',{className:'prism-blind-card-body'},",
    "          basis&&H('p',{className:'prism-blind-reason'},'关联判断：'+basis),",
    "          H('details',{className:'prism-blind-sources',open:true},",
    "            H('summary',null,'支持材料与信息来源（'+(item.materials.length?item.materials.length+' 条':'待补充')+'）'),",
    "            item.materials.length?H('ul',null,item.materials.map(source=>{",
    "              const url=prismSourceUrl(source);",
    "              return H('li',{key:source.id,className:'prism-blind-source'},",
    "                prismIsZhihu(source)?H(PrismZhihuBadge,{material:source}):",
    "                  H('span',{className:'prism-source-kind'},source.platform||'关联材料'),",
    "                H('div',{className:'prism-source-main'},",
    "                  H('strong',null,source.source),",
    "                  (source.supports||source.excerpt||source.quote)&&H('p',null,'摘要：'+(source.supports||source.excerpt||source.quote)),",
    "                  (source.author||source.published)&&H('small',null,[source.author&&'作者：'+source.author,source.published].filter(Boolean).join(' · '))),",
    "                H('div',{className:'prism-source-actions'},",
    "                  url&&H('a',{href:url,target:'_blank',rel:'noopener noreferrer'},prismIsZhihu(source)?'查看原文 ↗':'查看来源 ↗'),",
    "                  H('button',{type:'button',className:'prism-source-evidence',onClick:()=>openEvidence(source.id)},'查看对应证据')));",
    "            })):H('p',null,'暂无直接关联的外部材料。')),",
    "          item.howToVerify&&H('p',{className:'prism-blind-relevance'},H('strong',null,'建议核实：'),item.howToVerify),",
    "          H(BlindVerificationActions,{item,annotations,annotate}))));",
    "  }",
    "  return H('section',{className:'review-panel review-blind prism-numbered-blinds'},",
    "    H('h2',null,'对照后还有哪些盲区？'),",
    "    !rows.length&&H('p',null,'暂无需要进一步核对的盲区。'),",
    "    H('ol',{className:'prism-blind-list'},rows.slice(0,3).map(renderItem)),",
    "    rows.length>3&&H('details',{className:'blind-disclosure'},",
    "      H('summary',null,H('span',{className:'blind-show-more'},'展开其余 '+(rows.length-3)+' 条盲区'),",
    "        H('span',{className:'blind-show-less'},'收起其余盲区')),",
    "      H('ol',{className:'prism-blind-list',start:4},rows.slice(3).map((item,index)=>renderItem(item,index+3)))),",
    "    H(BlindContextQuestions,{rows:context,annotations,annotate}),",
    "    H(ReviewFooter,{onBack,continueTo}));",
    "}",
    ""
  ].join("\n"));
  ui=replaceBlock(ui,"      plans.flatMap(({route,checkpoints},index)=>","      plans.map(({route},index)=>", "");
  ui=replaceBlock(ui,"          checkpoints?.slice(0,3).map(","\n      }))\n", "          null);");
  return ui;
}

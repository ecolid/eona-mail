import {parse,parseFragment,serialize} from 'parse5';
import {htmlToText} from './text.js';

const tags = new Set('a address b blockquote br center col colgroup dd div dl dt em font h1 h2 h3 h4 h5 h6 hr i img li ol p pre s section small span strong sub sup table tbody td th thead tfoot tr u ul'.split(' '));
const discard = new Set('applet audio embed form frame frameset head iframe link math meta object script style svg template video'.split(' '));
const declarations = new Set('background-color border border-top border-right border-bottom border-left border-color border-radius border-style border-width border-collapse border-spacing color display font-family font-size font-style font-weight height line-height margin margin-top margin-right margin-bottom margin-left max-width padding padding-top padding-right padding-bottom padding-left text-align text-decoration vertical-align white-space width word-break'.split(' '));
const structural = new Set('align alt bgcolor border cellpadding cellspacing colspan dir height rowspan span title valign width'.split(' '));
const cssValue = /^(?:[-#%\w .,'"]|rgba?\([\d.,% ]+\))*$/i;
const assetPattern = /^\/api\/mail-workspace\/assets\/([a-zA-Z0-9-]{1,80})$/;

function quotedStyle(value) {
 return value.split(';').map(declaration=>{
  const colon=declaration.indexOf(':');
  if(colon<0)return '';
  const key=declaration.slice(0,colon).trim().toLowerCase(),v=declaration.slice(colon+1).trim();
  return declarations.has(key)&&v&&cssValue.test(v)?key+':'+v:'';
 }).filter(Boolean).join(';');
}

function remoteURL(value,protocols) {
 try{
  if(!/^[^\s\x00-\x1f\x7f]+$/.test(value))return false;
  const url=new URL(value);
  return protocols.includes(url.protocol)&&!url.username&&!url.password;
 }catch{return false}
}

function imageURL(value){
 return assetPattern.test(value)||remoteURL(value,['https:','http:']);
}

function cleanChildren(node) {
 node.childNodes=(node.childNodes||[]).flatMap(child=>{
  if(child.nodeName==='#text')return [child];
  if(child.namespaceURI!=='http://www.w3.org/1999/xhtml'||discard.has(child.tagName))return [];
  cleanChildren(child);
  if(!tags.has(child.tagName))return child.childNodes;
  child.attrs=(child.attrs||[]).flatMap(attr=>{
   if(structural.has(attr.name))return [attr];
   if(attr.name==='style'){const value=quotedStyle(attr.value);return value?[{...attr,value}]:[]}
   if(child.tagName==='a'&&attr.name==='href'&&remoteURL(attr.value,['https:','http:','mailto:','tel:']))return [attr];
   if(child.tagName==='img'&&attr.name==='src'&&imageURL(attr.value))return [attr];
   return [];
  });
  if(child.tagName==='img'&&!child.attrs.some(a=>a.name==='src')){
   const alt=child.attrs.find(a=>a.name==='alt')?.value?.trim()||'[图片]';
   return [{nodeName:'#text',value:alt}];
  }
  return [child];
 });
 for(const child of node.childNodes)child.parentNode=node;
}

export function normalizeMailQuote(value) {
 if(!value||typeof value.title!=='string'||value.title.length>340||typeof value.html!=='string'||value.html.length>180000||typeof value.text!=='string'||value.text.length>50000)throw Error('邮件引用内容过长或无效。');
 const tree=parse(value.html,{scriptingEnabled:false});
 const body=tree.childNodes.find(n=>n.tagName==='html')?.childNodes.find(n=>n.tagName==='body');
 cleanChildren(body);
 const html=serialize(body).trim();
 return {title:value.title,html,text:html?htmlToText(html).split('\n').map(line=>line.trim()).join('\n'):value.text};
}

function quoteImages(html,visit) {
 const tree=parseFragment(html);
 const walk=node=>{
  if(node.tagName==='img'){
   const src=node.attrs.find(a=>a.name==='src'),id=assetPattern.exec(src?.value||'')?.[1];
   if(id)visit(src,id);
  }
  for(const child of node.childNodes||[])walk(child);
 };
 walk(tree);
 return tree;
}

export function mailQuoteAssets(quote){
 const ids=[];
 quoteImages(quote.html,(_,id)=>ids.push(id));
 return ids;
}

export function renderMailQuote(quote,imageSource) {
 const html=serialize(quoteImages(quote.html,(src,id)=>{
  const resolved=imageSource(id);
  if(!resolved)throw Error('图片已失效，请重新插入。');
  src.value=resolved;
 }));
 return {html,text:quote.text};
}

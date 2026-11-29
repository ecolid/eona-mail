// Quill owns editing/history/selection. Eona owns the controls and draft lifecycle.
export function createMailEditor(host,{onChange,onUpload,onRemove,onStatus}){
 const svg=path=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+path+'</svg>';
 const icons={image:svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m21 15-5-5L5 21"/>'),link:svg('<path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0"/>'),clip:I.clip,undo:I.undo,redo:svg('<path d="m15 4 5 5-5 5M20 9H9a5 5 0 0 0 0 10h3"/>'),bold:svg('<path d="M6 4h7a4 4 0 0 1 0 8H6zm0 8h8a4 4 0 0 1 0 8H6z"/>'),italic:svg('<path d="M10 4h9M5 20h9M15 4 9 20"/>'),underline:svg('<path d="M6 4v7a6 6 0 0 0 12 0V4M4 21h16"/>'),strike:svg('<path d="M17 5c-4-3-11-1-11 3 0 2 3 3 6 4s6 2 6 4c0 4-8 6-12 2M3 12h18"/>'),bullet:svg('<path d="M9 5h12M9 12h12M9 19h12M3 5h.1M3 12h.1M3 19h.1"/>'),ordered:svg('<path d="M10 5h11M10 12h11M10 19h11M3 3h2v5M3 12c4-3 4 2 0 4h3M3 20h3"/>'),indent:svg('<path d="M3 4h18M10 9h11M10 15h11M3 20h18m0-12 4 4-4 4"/>'),quote:svg('<path d="M10 6H4v7h6V6Zm10 0h-6v7h6V6ZM10 13c0 4-2 5-4 5m14-5c0 4-2 5-4 5"/>'),code:svg('<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-2-14-4 18"/>'),rule:svg('<path d="M4 12h16"/>'),clean:svg('<path d="m4 14 9-10 7 7-9 10H7l-3-4zm4-4 8 7M12 21h9"/>'),save:svg('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12l4 4v12a2 2 0 0 1-2 2ZM7 3v6h10V3M7 21v-8h10v8"/>')};
 const button=(action,title,icon,label='')=>'<button type="button" class="mail-editor-tool" data-editor="'+action+'" aria-label="'+title+'" title="'+title+'">'+icon+(label?'<span>'+label+'</span>':'')+'</button>';
 const format=(name,title,icon,value='')=>'<button type="button" class="mail-editor-tool" data-format="'+name+'" data-value="'+value+'" aria-label="'+title+'" aria-pressed="false" title="'+title+'">'+icon+'</button>';
 host.innerHTML='<div class="mail-editor-insert" role="toolbar" aria-label="插入内容">'+button('undo','撤销',icons.undo)+button('redo','重做',icons.redo)+'<span class="mail-editor-separator"></span>'+button('image','插入图片',icons.image,'图片')+button('attachment','添加附件',icons.clip,'附件')+button('link','插入链接',icons.link,'链接')+'<button type="button" class="mail-editor-tool mail-format-toggle" data-editor="format" aria-expanded="false" aria-controls="mail-editor-formats" aria-label="展开或收起排版工具"><span class="mail-format-symbol">Aa</span><span>格式</span></button></div><div class="mail-editor-formats" id="mail-editor-formats" role="toolbar" aria-label="文字排版"><select data-editor-select="font" aria-label="字体"><option value="">默认字体</option><option value="serif">衬线字体</option><option value="monospace">等宽字体</option></select><select data-editor-select="size" aria-label="字号"><option value="small">小号</option><option value="" selected>标准</option><option value="large">大号</option><option value="huge">特大</option></select><select data-editor-select="header" aria-label="段落样式"><option value="">正文</option><option value="1">标题一</option><option value="2">标题二</option><option value="3">标题三</option></select><span class="mail-editor-separator"></span>'+format('bold','加粗',icons.bold)+format('italic','斜体',icons.italic)+format('underline','下划线',icons.underline)+format('strike','删除线',icons.strike)+'<label class="mail-color-tool" title="文字颜色"><span>文字颜色</span><input type="color" data-editor-color="color" value="#172033" aria-label="文字颜色"></label><label class="mail-color-tool" title="高亮颜色"><span>高亮颜色</span><input type="color" data-editor-color="background" value="#fff0a6" aria-label="高亮颜色"></label><span class="mail-editor-separator"></span>'+format('list','无序列表',icons.bullet,'bullet')+format('list','有序列表',icons.ordered,'ordered')+format('indent','增加缩进',icons.indent,'+1')+'<select data-editor-select="align" aria-label="对齐"><option value="">左对齐</option><option value="center">居中</option><option value="right">右对齐</option><option value="justify">两端对齐</option></select>'+format('blockquote','引用',icons.quote)+format('code-block','代码块',icons.code)+button('rule','插入分隔线',icons.rule)+button('clean','清除格式',icons.clean)+'</div><div class="mail-editor-content"></div><div class="mail-editor-files" aria-label="邮件附件"></div><input type="file" data-editor-file hidden multiple><input type="file" data-editor-image hidden multiple accept="image/png,image/jpeg,image/gif,image/webp">';
 const BlockEmbed=Quill.import('blots/block/embed');class Divider extends BlockEmbed{static blotName='divider';static tagName='hr';static value(){return true}}Quill.register(Divider,true);
 class MailQuote extends BlockEmbed{
  static blotName='mailQuote';
  static tagName='div';
  static className='mail-editor-quote';
  static create(quote){
   const node=super.create();
   node.mailQuote=quote;
   node.contentEditable='false';
   const label=document.createElement('strong');
   label.textContent=quote.title;
   const frame=document.createElement('iframe');
   frame.setAttribute('sandbox','allow-same-origin');
   frame.setAttribute('title',quote.title);
   frame.tabIndex=-1;
   frame.addEventListener('load',()=>{
    const doc=frame.contentDocument;
    if(!doc?.body)return;
    doc.addEventListener('click',event=>{if(event.target.closest('a'))event.preventDefault()});
    makeMailResponsive(doc,doc.body);
    const fit=()=>{frame.style.height=doc.body.scrollHeight+'px'};
    fit();
    doc.defaultView.addEventListener('resize',fit);
   });
   const contents=quote.html||'<p>'+esc(quote.text).replaceAll('\n','<br>')+'</p>';
   frame.srcdoc='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src \'self\' https:; style-src \'unsafe-inline\'"><style>body{margin:0;font:15px/1.65 Arial,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>'+contents;
   node.append(label,frame);
   return node;
  }
  static value(node){return node.mailQuote}
 }
 Quill.register(MailQuote,true);
 const Image=Quill.import('formats/image');class MailImage extends Image{static create(value){const node=super.create(value);node.setAttribute('alt','插入的图片');return node}static sanitize(url){return /^(?:https?:\/\/[^/]+)?\/api\/mail-workspace\/assets\/[a-zA-Z0-9-]{1,80}$/.test(url)?url:super.sanitize(url)}}Quill.register(MailImage,true);
 host.insertBefore(host.querySelector('.mail-editor-files'),host.querySelector('.mail-editor-content'));
 const editor=new Quill(host.querySelector('.mail-editor-content'),{theme:null,placeholder:'写下邮件内容…',formats:['bold','italic','underline','strike','code','font','size','color','background','script','link','header','list','indent','align','direction','blockquote','code-block','image','divider','mailQuote'],modules:{toolbar:false,history:{delay:800,maxStack:100,userOnly:true}}});
 editor.root.setAttribute('role','textbox');editor.root.setAttribute('aria-label','邮件正文');editor.root.setAttribute('aria-multiline','true');
 let muted=false,locked=false,busy=false,files=[],range={index:0,length:0};
 const selection=()=>editor.getSelection()||range||{index:Math.max(0,editor.getLength()-1),length:0};
 const changed=()=>{if(!muted)onChange()};
 editor.on('text-change',changed);editor.on('selection-change',value=>{if(value)range=value;const f=editor.getFormat(selection());for(const b of host.querySelectorAll('[data-format]'))b.setAttribute('aria-pressed',String(f[b.dataset.format]===(b.dataset.value||true)));for(const s of host.querySelectorAll('[data-editor-select]')){s.value=String(f[s.dataset.editorSelect]||'');EonaUI.bindSelect(s)?.sync()}});
 const fileList=()=>{host.querySelector('.mail-editor-files').innerHTML=files.map(f=>'<div class="mail-editor-file"><a href="'+esc(f.url)+'" target="_blank" rel="noopener">'+icons.clip+'<span>'+esc(f.name)+'</span><small>'+Math.max(1,Math.round(f.size/1024))+' KB</small></a><button type="button" class="mail-editor-tool" data-file-remove="'+esc(f.id)+'" aria-label="移除 '+esc(f.name)+'">'+svg('<path d="m6 6 12 12M6 18 18 6"/>')+'</button></div>').join('')};
 let transfer=Promise.resolve();
 const upload=(list,inline)=>(transfer=(async()=>{
  if(locked||busy||!list.length)return;busy=true;onStatus('正在添加文件…');
  try{for(const file of list){if(file.size>5*1024*1024)throw Error('每个文件最多5MB。');const item=await onUpload(file);if(inline){const s=selection();let at=s.index;if(at>0&&editor.getText(at-1,1)!=='\n'){editor.insertText(at,'\n','user');at++}editor.insertEmbed(at,'image',location.origin+item.url,'user');editor.insertText(at+1,'\n','user');editor.setSelection(at+2,0,'silent')}else{files.push(item);fileList();changed()}}onStatus('')}
  catch(error){onStatus(error.message)}finally{busy=false}
 })());
 const linkDialog=()=>{
  const s=selection(),dialog=document.createElement('dialog');dialog.className='e-dialog mail-editor-link-dialog';dialog.setAttribute('aria-labelledby','mail-link-title');dialog.innerHTML='<form class="e-modal-surface" novalidate><h2 id="mail-link-title">插入链接</h2><label>显示文字<input name="text" autocomplete="off"></label><label>链接地址<input name="url" aria-describedby="mail-link-error" type="url" placeholder="https://" required autocomplete="off"></label><p role="alert" id="mail-link-error"></p><div class="e-dialog-actions"><button type="button" class="e-button" data-cancel>取消</button><button type="submit" class="e-button mail-dialog-primary">插入</button></div></form>';
  document.body.append(dialog);dialog.querySelector('[name=text]').value=editor.getText(s.index,s.length);const bindings=EonaUI.bindForms(dialog),lifecycle=openMailDialog(dialog,{dispose:()=>bindings.dispose(),onClosed:()=>{if(host.isConnected)editor.focus()},initialFocus:dialog.querySelector('[name=url]')}),cleanup=lifecycle.close;dialog.querySelector('[data-cancel]').onclick=cleanup;dialog.querySelector('form').onsubmit=event=>{event.preventDefault();if(lifecycle.closing)return;const url=dialog.querySelector('[name=url]').value.trim(),text=dialog.querySelector('[name=text]').value.trim()||url;if(!/^https?:\/\/[^\s<>"\x00-\x1f]+$/i.test(url)){dialog.querySelector('[role=alert]').textContent='请输入完整的 http 或 https 链接。';dialog.querySelector('[name=url]').setAttribute('aria-invalid','true');dialog.querySelector('[name=url]').focus();return}editor.deleteText(s.index,s.length,'user');editor.insertText(s.index,text,{link:url},'user');cleanup()};
 };
 host.addEventListener('pointerdown',event=>{if(event.target.closest('[data-format],[data-editor]')&&!event.target.closest('input,select')){range=selection();event.preventDefault()}});
 host.addEventListener('click',event=>{
  const remove=event.target.closest('[data-file-remove]');if(remove&&!locked){const id=remove.dataset.fileRemove;files=files.filter(f=>f.id!==id);fileList();changed();onRemove?.(id);return}
  const b=event.target.closest('[data-editor],[data-format]');if(!b||locked)return;editor.setSelection(range,'silent');
  if(b.dataset.format){const value=b.dataset.value||!editor.getFormat(selection())[b.dataset.format];editor.format(b.dataset.format,b.dataset.format==='indent'?value:value,'user');editor.focus();return}
  switch(b.dataset.editor){case'undo':editor.history.undo();break;case'redo':editor.history.redo();break;case'format':host.classList.toggle('mail-formats-open');b.setAttribute('aria-expanded',String(host.classList.contains('mail-formats-open')));break;case'image':host.querySelector('[data-editor-image]').click();break;case'attachment':host.querySelector('[data-editor-file]').click();break;case'link':linkDialog();break;case'rule':editor.insertEmbed(selection().index,'divider',true,'user');break;case'clean':{const s=selection();editor.removeFormat(s.index,s.length||editor.getLength()-s.index,'user');break}}
 });
 for(const input of host.querySelectorAll('[data-editor-select]'))input.onchange=()=>{if(locked)return;editor.setSelection(range,'silent');editor.format(input.dataset.editorSelect,input.dataset.editorSelect==='header'?(Number(input.value)||false):input.value||false,'user');editor.focus()};
 for(const input of host.querySelectorAll('[data-editor-color]'))input.oninput=()=>{if(!locked){editor.setSelection(range,'silent');editor.format(input.dataset.editorColor,input.value,'user')}};
 host.querySelector('[data-editor-image]').onchange=event=>{upload([...event.target.files],true);event.target.value=''};host.querySelector('[data-editor-file]').onchange=event=>{upload([...event.target.files],false);event.target.value=''};
 editor.root.addEventListener('paste',event=>{if(locked)return;const images=[...event.clipboardData.files].filter(f=>f.type.startsWith('image/'));if(images.length){event.preventDefault();upload(images,true)}});
 editor.root.addEventListener('dragover',event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault()});editor.root.addEventListener('drop',event=>{if(event.dataTransfer.files.length){event.preventDefault();const list=[...event.dataTransfer.files];upload(list,list.every(f=>/^image\/(png|jpeg|gif|webp)$/.test(f.type)))}});
 EonaUI.bindForms(host);
 return {icons,get busy(){return busy},settled(){return transfer},get(){const document=JSON.parse(JSON.stringify(editor.getContents()));for(const op of document.ops){const id=/\/api\/mail-workspace\/assets\/([a-zA-Z0-9-]{1,80})$/.exec(op.insert?.image||'')?.[1];if(id)op.insert.image='/api/mail-workspace/assets/'+id}return {body:document.ops.map(op=>typeof op.insert==='string'?op.insert:op.insert.image?'[图片]':'\n').join('').trimEnd(),document,attachments:[...files]}},set(draft){muted=true;try{if(draft.document)editor.setContents(draft.document,'silent');else editor.setText(draft.body||'','silent');editor.history.clear();files=[...(draft.attachments||[])];fileList();range={index:Math.max(0,editor.getLength()-1),length:0}}finally{muted=false}},lock(value){locked=value;editor.enable(!value);for(const b of host.querySelectorAll('button,input,select'))b.disabled=value},focus(){editor.focus()}};
}
export function mailEditorBrowserScript(){return createMailEditor.toString()+';('+installMailEditorTips.toString()+')();';}

// One delegated tooltip owner covers initial and dynamically inserted compose controls.
export function installMailEditorTips(){
 const tip=document.createElement('div');tip.className='mail-control-tip';tip.id='mail-control-tip';tip.setAttribute('role','tooltip');tip.popover='manual';document.body.append(tip);let target=null,timer=0;
 const hide=()=>{clearTimeout(timer);if(tip.matches(':popover-open'))tip.hidePopover();if(target){const ids=(target.getAttribute('aria-describedby')||'').split(' ').filter(id=>id&&id!==tip.id);if(ids.length)target.setAttribute('aria-describedby',ids.join(' '));else target.removeAttribute('aria-describedby')}target=null};
 const find=event=>event.target.closest('.mail-compose button,.mail-compose input[type=color],.mail-editor-link-dialog button');
 const show=(node,delay)=>{if(!node||node===target)return;hide();const title=node.getAttribute('title');if(title)node.dataset.mailTip=title;const label=title||node.getAttribute('aria-label')||node.dataset.mailTip;if(!label)return;node.removeAttribute('title');target=node;timer=setTimeout(()=>{if(!node.isConnected)return hide();tip.textContent=label;tip.showPopover();const r=node.getBoundingClientRect(),t=tip.getBoundingClientRect(),left=Math.max(8,Math.min(innerWidth-t.width-8,r.left+r.width/2-t.width/2)),top=r.top>t.height+12?r.top-t.height-7:Math.min(innerHeight-t.height-8,r.bottom+7);tip.style.left=left+'px';tip.style.top=top+'px';node.setAttribute('aria-describedby',((node.getAttribute('aria-describedby')||'')+' '+tip.id).trim())},delay)};
 document.addEventListener('pointerover',e=>{if(e.pointerType!=='touch')show(find(e),350)});
 document.addEventListener('pointerout',e=>{if(target&&!target.contains(e.relatedTarget))hide()});
 document.addEventListener('focusin',e=>show(find(e),0));document.addEventListener('focusout',hide);document.addEventListener('pointerdown',hide);document.addEventListener('keydown',e=>{if(e.key==='Escape')hide()});document.addEventListener('scroll',hide,true);window.addEventListener('resize',hide);
}

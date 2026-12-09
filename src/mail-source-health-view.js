export function mailSourceHealthMarkup(value){
 const labels={connected:'已联通',error:'检查失败',stale:'待核对',complete:'已覆盖',pending:'有待核记录'};
 const time=value=>value?new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'尚未检查';
 const accounts=value?.accounts||[];
 if(!accounts.length)return '<p class="mail-source-empty">尚未接入收信来源</p>';
 return accounts.map(account=>{
  const missing=account.folders.reduce((sum,folder)=>sum+(folder.missing_count??0),0);
  const headline=missing?'已确认缺 '+missing+' 封'
   :account.connection==='error'?'连接失败':account.connection==='stale'?'收件状态待确认'
   :labels[account.coverage]||'待核对';
  const folders=account.folders.map(folder=>{
   const result=folder.state==='error'?'核对失败':folder.state==='stale'?'待核对':folder.remote_count===null?'目录已不在来源'
    :folder.missing_count?'缺 '+folder.missing_count+' 封':folder.archived_count+' / '+folder.remote_count+' 封';
   const pending=folder.pending_count?' · 待核 '+folder.pending_count+' 条':'';
   return '<div class="mail-source-folder"><span>'+esc(folder.name)+'</span><span>'+esc(result+pending)+'</span></div>';
  }).join('');
  return '<details class="e-disclosure mail-source-account" data-source-account="'+esc(account.id)+'"><summary><span class="mail-source-identity">'
   +esc(account.address)+'<small>'+esc(time(account.checked_at))+'</small></span><span class="mail-source-state" data-state="'+esc(account.coverage)+'">'
   +(account.connection==='connected'?'<span>已联通</span>':'')+'<strong>'+esc(headline)+'</strong></span>'+I.caret
   +'</summary><div class="mail-source-folders"><p>'+(account.discovery==='all'?'全部可读取目录':'已配置目录')+'</p>'+folders+'</div></details>';
 }).join('');
}
export function mountMailSourceHealth(panel){
 panel.innerHTML='<div class="mail-settings-section-head"><h2>来源检查</h2><button type="button" class="e-button" data-refresh-source>刷新状态</button></div><p role="status" class="mail-source-load">正在读取…</p><div data-source-health></div>';
 const output=panel.querySelector('[data-source-health]'),status=panel.querySelector('[role=status]'),button=panel.querySelector('button');let pending=false,timer,opened=new Set();
 const load=async()=>{if(pending||!panel.isConnected)return;pending=true;button.disabled=true;button.setAttribute('aria-busy','true');button.textContent='正在刷新';status.textContent=output.children.length?'':'正在读取…';
  try{const value=await api('/api/mail-workspace/source-health',{fresh:true});if(!panel.isConnected)return;if(output.children.length)opened=new Set([...output.querySelectorAll('details[open]')].map(d=>d.dataset.sourceAccount));output.innerHTML=mailSourceHealthMarkup(value);for(const d of output.querySelectorAll('details'))if(opened.has(d.dataset.sourceAccount))d.open=true;status.textContent='';}
  catch{
   if(panel.isConnected){
    if(output.children.length)opened=new Set([...output.querySelectorAll('details[open]')].map(d=>d.dataset.sourceAccount));
    output.replaceChildren();
    status.textContent='状态暂时无法读取，请重试。';
   }
  }
  finally{pending=false;button.disabled=false;button.removeAttribute('aria-busy');button.textContent='刷新状态';clearTimeout(timer);if(panel.isConnected)timer=setTimeout(()=>{if(panel.hidden)return;load()},60000);}
 };button.onclick=load;load();return load;
}
export function mailSourceHealthBrowserScript(){return mailSourceHealthMarkup.toString()+';'+mountMailSourceHealth.toString()+';';}

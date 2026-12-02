export function mountMailTransport(host,api,esc){
  let routes=[],selected='',filter='',observer,frame,request=0;
  const labels={delivered:'已送达',pending:'等待回执',unconfirmed:'未收到',send_error:'发送失败',unknown:'待巡检'};
  const icon=kind=>'<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+({
    mail:'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/>',
    cloud:'<path d="M7 18a4 4 0 0 1-.8-7.9A6 6 0 0 1 17.7 9a4.5 4.5 0 0 1-.2 9Z"/>',
    server:'<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.1M7 16.5h.1m4-9h6m-6 9h6"/>',
    refresh:'<path d="M20 11a8 8 0 1 0-2 6m2-10v5h-5"/>'
  }[kind])+'</svg>';
  const date=x=>x?new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(x)):'';
  host.innerHTML='<section class="mail-transport"><header><div><h2>投递链路</h2><span data-link-summary></span></div><button type="button" class="e-button" data-link-refresh>'+icon('refresh')+'<span>刷新</span></button></header><p role="status" data-link-status></p><div class="mail-link-filters" data-link-filters hidden></div><div class="mail-link-board" data-link-board hidden><svg class="mail-link-wires" role="presentation"></svg><div class="mail-link-stage"><div><span class="mail-link-stage-label">源邮箱</span><div data-link-sources></div></div><div><span class="mail-link-stage-label">实测入口</span><div data-link-hops></div></div><div><span class="mail-link-stage-label">归档</span><div data-link-sink></div></div></div></div><div data-link-detail></div></section>';
  const q=x=>host.querySelector(x);
  const board=q('[data-link-board]'),wires=board.querySelector('svg'),status=q('[data-link-status]');
  const provider=r=>r.mailbox.split('@')[1];
  function pathFor(route){
    const facts=Array.isArray(route.receipts)?route.receipts:[];
    if(facts.length)return [...new Map(facts.map(item=>[item.via+':'+item.endpoint,{name:item.via==='cloudflare'?'Cloudflare 收件':'IMAP 直读',address:item.endpoint,kind:item.via==='cloudflare'?'cloud':'server',at:item.received_at}])).values()];
    if(route.hop)return [{name:'转发邮箱',address:route.hop,kind:'mail'}];
    return [{name:route.direct?'IMAP 直读':'预计收件入口',address:route.alias||route.mailbox,kind:route.direct?'server':'cloud'}];
  }
  function measure(){
    if(board.hidden||!board.isConnected)return;
    const parent=board.getBoundingClientRect(),paths=[];
    const large=getComputedStyle(q('.mail-link-stage')).gridTemplateColumns.split(' ').length>1;
    wires.setAttribute('viewBox','0 0 '+parent.width+' '+parent.height);
    function connect(a,b,state){
      if(!a||!b)return;
      const u=a.getBoundingClientRect(),v=b.getBoundingClientRect();
      const x1=(large?u.right:u.left+u.width/2)-parent.left;
      const x2=(large?v.left:v.left+v.width/2)-parent.left;
      const y1=(large?u.top+u.height/2:u.bottom)-parent.top;
      const y2=(large?v.top+v.height/2:v.top)-parent.top;
      const mid=large?(x1+x2)/2:(y1+y2)/2;
      paths.push('<path class="mail-link-wire" data-state="'+state+'" d="M '+x1+' '+y1+' C '+(large?mid+' '+y1+' '+mid+' '+y2:x1+' '+mid+' '+x2+' '+mid)+' '+x2+' '+y2+'"/>');
    }
    const actual=board.querySelector('[aria-pressed=true]');
    for(const endpoint of q('[data-link-hops]').children){
      const state=endpoint.dataset.state;
      connect(actual,endpoint,state);connect(endpoint,q('[data-link-sink] .mail-link-final'),state);
    }
    wires.innerHTML=paths.join('');
  }
  function queue(){
    cancelAnimationFrame(frame);frame=requestAnimationFrame(measure);
  }
  function draw(){
    const domains=[...new Set(routes.map(provider))];
    const visible=routes.filter(r=>!filter||provider(r)===filter);
    if(!visible.some(r=>r.mailbox===selected))selected=visible.find(r=>r.state==='delivered')?.mailbox||visible[0]?.mailbox||'';
    const route=visible.find(r=>r.mailbox===selected);
    q('[data-link-summary]').textContent=routes.filter(r=>r.state==='delivered').length+' / '+routes.length+' 已送达';
    const filters=q('[data-link-filters]');
    filters.hidden=domains.length<2;
    filters.innerHTML=['',...domains].map(d=>'<button type="button" data-filter-domain="'+esc(d)+'" aria-pressed="'+(d===filter)+'">'+esc(d||'全部邮箱')+'</button>').join('');
    board.hidden=!route;
    if(!route){q('[data-link-detail]').replaceChildren();return}
    q('[data-link-sources]').innerHTML=visible.map(r=>'<button type="button" class="mail-link-node" data-link-source="'+esc(r.mailbox)+'" data-state="'+esc(r.state)+'" aria-pressed="'+(r.mailbox===selected)+'"><span class="mail-link-icon">'+icon('mail')+'</span><span class="mail-link-node-text"><strong>'+esc(r.mailbox.split('@')[0])+'</strong><small>'+esc(provider(r))+'</small></span><i title="'+esc(labels[r.state])+'" aria-label="'+esc(labels[r.state])+'"></i></button>').join('');
    const hops=pathFor(route);
    q('[data-link-hops]').innerHTML=hops.map(h=>'<div class="mail-link-node mail-link-endpoint" data-state="'+(h.at?'delivered':'unknown')+'"><span class="mail-link-icon">'+icon(h.kind)+'</span><span class="mail-link-node-text"><strong>'+esc(h.name)+'</strong><small>'+esc(h.address)+'</small></span></div>').join('');
    q('[data-link-sink]').innerHTML='<div class="mail-link-node mail-link-endpoint mail-link-final"><span class="mail-link-icon">'+icon('server')+'</span><span class="mail-link-node-text"><strong>Mail</strong><small>SV</small></span></div>';
    q('[data-link-detail]').innerHTML='<div class="mail-link-detail"><strong>'+esc(route.mailbox)+'</strong><span data-state="'+esc(route.state)+'">'+esc(labels[route.state])+'</span><span>'+esc(date(hops[0].at||route.tested_at))+'</span></div>';
    queue();
  }
  async function load(){
    const ticket=++request;
    status.textContent='正在读取投递回执…';
    try{
      const result=await api('/api/mail-transport',{cache:'no-store'});
      if(ticket!==request||!host.isConnected)return;
      if(!Array.isArray(result.routes))throw new Error();
      routes=result.routes;
      draw();status.textContent=routes.length?'':'暂无已登记邮箱';
    }catch{
      if(ticket===request&&host.isConnected)status.textContent='暂时无法读取投递回执';
    }
  }
  host.onclick=event=>{
    const node=event.target.closest('[data-link-source],[data-filter-domain],[data-link-refresh]');
    if(!node)return;
    if(node.matches('[data-link-refresh]')){load();return}
    if(node.matches('[data-link-source]')){selected=node.dataset.linkSource;draw();[...q('[data-link-sources]').children].find(x=>x.dataset.linkSource===selected)?.focus({preventScroll:true});return}
    filter=node.dataset.filterDomain;draw();[...q('[data-link-filters]').children].find(x=>x.dataset.filterDomain===filter)?.focus({preventScroll:true});
  };
  observer=new ResizeObserver(()=>{if(host.isConnected)queue();else observer.disconnect()});observer.observe(board);
  load();
  return load;
}

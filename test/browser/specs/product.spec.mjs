import {test,expect} from '@playwright/test';
import {prepare,evidence} from '../runner.mjs';

// Real page wiring, synthetic workspace. No external connector or SMTP exists.
test('filter-live-continuity-and-anchor',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'});
  const trigger=f.locator('.mail-list-filter'),select=f.locator('[data-mail-select-toggle]');
  await trigger.click();const panel=f.locator('.mail-list-filter-panel');
  const before=await trigger.evaluate(n=>n.getBoundingClientRect().toJSON()),selectBefore=await select.boundingBox();
  await f.evaluate(()=>{
    window.__filterFrames=[];window.__filterSampling=true;
    window.__filterNodes={panel:document.querySelector('.mail-list-filter-panel'),trigger:document.querySelector('.mail-list-filter'),scroll:document.getElementById('mail-list-scroll')};
    const sample=()=>{if(!window.__filterSampling)return;const p=document.querySelector('.mail-list-filter-panel'),b=document.querySelector('.mail-list-filter');
      window.__filterFrames.push({rows:document.querySelectorAll('#list .mail-open').length,placeholder:!!document.querySelector('#list .mail-page-skeleton'),same:p===__filterNodes.panel&&b===__filterNodes.trigger&&document.getElementById('mail-list-scroll')===__filterNodes.scroll,open:p.matches(':popover-open'),x:b.getBoundingClientRect().x});requestAnimationFrame(sample)};sample();
  });
  // Hold the actual list request. Assertions inspect the waiting interval itself.
  let release;const gate=new Promise(r=>release=r);let requested=false;
  await page.route('**/api/emails?**',async route=>{requested=true;await gate;await route.continue()});
  await panel.locator('[data-filter-name=has][data-filter-value=yes]').click();
  await expect.poll(()=>requested).toBe(true);
  await expect(f.locator('#q')).toHaveValue('has:attachment');
  expect(await f.locator('#list .mail-open').count()).toBeGreaterThan(0);
  expect(await panel.evaluate(n=>n.matches(':popover-open'))).toBe(true);
  release();await page.unroute('**/api/emails?**');
  await expect(f.locator('#list .mail-open')).toHaveCount(1);
  await panel.locator('[data-filter-name=has][data-filter-value=yes]').click();
  await expect(f.locator('#q')).toHaveValue('');
  await expect.poll(()=>f.locator('#list .mail-open').count()).toBeGreaterThan(1);
  await panel.locator('[data-filter-name=read][data-filter-value=unread]').click();
  await expect(trigger).toHaveAttribute('aria-label','清除全部筛选');await trigger.click();
  await expect(f.locator('#q')).toHaveValue('');
  const samples=await f.evaluate(()=>{__filterSampling=false;return __filterFrames});
  expect(samples.length).toBeGreaterThan(1);
  expect(samples.every(s=>s.rows>0&&!s.placeholder&&s.same)).toBe(true);
  expect(samples.filter(s=>s.open).every(s=>Math.abs(s.x-before.x)<1)).toBe(true);
  expect((await trigger.evaluate(n=>n.getBoundingClientRect().toJSON())).width).toBeCloseTo(before.width,1);
  expect((await select.boundingBox()).x).toBeCloseTo(selectBefore.x,1);
  await evidence(info,{method:'browser-click-and-controlled-response',samples,before,after:await trigger.boundingBox()});
});

for(const folder of ['inbox','sent','drafts','contacts','important','subscriptions','trash'])test(`selection-${folder}`,async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'});
  await f.evaluate(folder=>{state.folder=folder;state.q='';state.cur=null;return loadList()},folder);
  const toggle=f.locator('[data-mail-select-toggle]');await expect(toggle).toBeVisible();
  const before=await toggle.boundingBox();
  // Empty scope keeps its disabled action slot; it must not appear selectable.
  const rows=f.locator('.mail-action-row');const count=await rows.count();
  if(!count){await expect(toggle).toBeDisabled();await evidence(info,{folder,count,emptyDisabled:true});return}
  await toggle.click();await expect(toggle).toHaveAttribute('aria-label','取消选择');
  const toolbar=f.locator('.mail-selection-toolbar');await toolbar.locator('[data-list-action=all]').click();
  await expect(f.locator('.mail-action-row[data-selected]')).toHaveCount(count);
  await expect(toolbar.locator('[data-list-action=all]')).toHaveAttribute('aria-pressed','true');
  // The only selected count is in the fixed heading.
  expect(await toolbar.textContent()).not.toMatch(/已选\s*\d/);
  await toolbar.locator('[data-list-action=all]').click();await expect(f.locator('.mail-action-row[data-selected]')).toHaveCount(0);
  await toggle.click();await expect(f.locator('#app')).not.toHaveAttribute('data-mail-selecting');
  const after=await toggle.boundingBox();expect(after.x).toBeCloseTo(before.x,1);expect(after.width).toBeCloseTo(before.width,1);
  await evidence(info,{folder,count,before,after,selectAllAndClear:true});
});

test('search-first-press-clear-close-and-submit',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'});
  await f.locator('#mail-search-toggle').click();
  const words=f.locator('input[name=words]');await words.fill('邮件主题 1259');await words.focus();
  // Reduced viewport models keyboard occlusion; actual OS IME remains device evidence.
  await page.locator('#screen').evaluate(n=>n.style.height='400px');
  const clear=f.locator('.mail-search-options-panel .e-search-clear');
  await clear.dispatchEvent('pointerdown',{pointerType:'touch',pointerId:31,isPrimary:true,button:0});
  await expect(words).toHaveValue('');
  await words.fill('邮件主题 1259');await f.locator('.mail-search-options-panel [type=submit]').click();
  await expect(f.locator('#q')).toHaveValue('邮件主题 1259');
  await expect(f.locator('#list .mail-open')).toHaveCount(1);
  await f.locator('#mail-search-toggle').click();await words.focus();
  await f.locator('.mail-search-sheet-close').dispatchEvent('pointerdown',{pointerType:'touch',pointerId:32,isPrimary:true,button:0});
  await expect(f.locator('.mail-search-sheet[open]')).toHaveCount(0);
  await evidence(info,{method:'synthetic-touch-press-and-browser-submit',keyboard:'viewport-height-model',matchedRows:1,clearFirstPress:true,closeFirstPress:true});
});

test('row-swipe-tray-reversal-and-staggered-pair',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/row-actions'});
  const row=f.locator('.mail-action-row').first();
  const swipe=async (moves,{delay=0,cancel=false,fromTray=false,touchFirst=false,sample=false}={})=>row.evaluate(async(wrap,{moves,delay,cancel,fromTray,touchFirst,sample})=>{
    const face=wrap.querySelector('.mail'),control=fromTray?wrap.querySelector('.mail-row-tray button'):face.querySelector('.mail-open');
    const rect=control.getBoundingClientRect(),x=Math.max(25,Math.min(rect.left+rect.width*.5,innerWidth-25)),y=rect.top+rect.height/2;
    const point=(dx=0,dy=0)=>({identifier:1,clientX:x+dx,clientY:y+dy});
    const emit=(type,touches,changedTouches=touches)=>{
      const event=new Event(type,{bubbles:true,cancelable:true});Object.defineProperties(event,{touches:{value:touches},changedTouches:{value:changedTouches}});control.dispatchEvent(event);return event.defaultPrevented;
    };
    const pointer=type=>control.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:12,pointerType:'touch',isPrimary:true,clientX:x,clientY:y}));
    if(touchFirst)pointer('pointerdown');
    emit('touchstart',[point()]);
    const handled=[];
    for(const [dx,dy] of moves){if(delay)await new Promise(resolve=>setTimeout(resolve,delay));handled.push(emit('touchmove',[point(dx,dy)]))}
    let drag=null;
    if(sample){
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const viewport=wrap.getBoundingClientRect(),edge=face.getBoundingClientRect().right;
      drag={displacement:viewport.right-edge,icons:[...wrap.querySelectorAll('.mail-quick-icon')].map(icon=>{
        const box=icon.getBoundingClientRect();
        return {width:box.width,opacity:Number(getComputedStyle(icon).opacity),within:box.left>=edge-.5&&box.right<=viewport.right+.5};
      })};
    }
    if(touchFirst)pointer('pointerup');
    emit(cancel?'touchcancel':'touchend',[],[point(...moves.at(-1))]);
    await Promise.all(wrap.getAnimations().map(animation=>animation.finished.catch(()=>{})));
    return {open:wrap.hasAttribute('data-open'),dragging:wrap.hasAttribute('data-dragging'),handled,inert:wrap.querySelector('.mail-row-tray').inert,drawer:document.body.classList.contains('sideopen'),drag};
  },{moves,delay,cancel,fromTray,touchFirst,sample});
  const short=await swipe([[-4,1],[-9,3],[-18,5],[-37,9]],{delay:55});
  expect(short).toMatchObject({open:false,dragging:false,inert:true,handled:[false,true,true,true]});
  const deliberate=await swipe([[-15,1],[-65,3],[-112,5]],{sample:true,delay:40});
  expect(deliberate).toMatchObject({open:true,dragging:false,inert:false});
  expect(deliberate.drag.displacement).toBeCloseTo(112,0);
  expect(deliberate.drag.icons).toHaveLength(3);
  expect(deliberate.drag.icons.every(icon=>icon.opacity>0&&icon.width>0&&icon.within)).toBe(true);
  const actionBoxes=await row.locator('.mail-row-tray button').evaluateAll(buttons=>buttons.map(button=>{
    const {width,height,y}=button.getBoundingClientRect(),icon=button.querySelector('.mail-quick-icon');
    const glyph=icon.getBoundingClientRect(),css=getComputedStyle(icon);
    return {width,height,y,glyphWidth:glyph.width,glyphHeight:glyph.height,radius:css.borderRadius,background:css.backgroundColor,color:css.color,
      name:button.getAttribute('aria-label'),title:button.title,label:button.querySelector('.mail-quick-label').textContent,
      labelOpacity:Number(getComputedStyle(button.querySelector('.mail-quick-label')).opacity),danger:button.hasAttribute('data-danger')};
  }));
  expect(actionBoxes).toHaveLength(3);
  expect(actionBoxes.every(b=>b.width>=44&&b.height>=44&&b.glyphWidth<b.width&&b.glyphHeight<b.height&&b.radius===actionBoxes[0].radius&&b.y===actionBoxes[0].y)).toBe(true);
  expect(actionBoxes.every(b=>b.background===actionBoxes[0].background&&b.name&&b.title===b.name&&b.labelOpacity>.98)).toBe(true);
  expect(actionBoxes.map(button=>button.label)).toEqual(['更多','星标','删除']);
  expect(actionBoxes[2].color).not.toBe(actionBoxes[0].color);
  expect(actionBoxes[2].danger).toBe(true);
  const layout=await row.evaluate(wrap=>{
    const face=wrap.querySelector('.mail'),tray=wrap.querySelector('.mail-row-tray');
    return {reveal:wrap.getBoundingClientRect().right-face.getBoundingClientRect().right,trayWidth:tray.offsetWidth,
      trayInset:getComputedStyle(tray).paddingRight,rowBorder:getComputedStyle(wrap).borderBottomWidth,
      faceBorder:getComputedStyle(face).borderBottomWidth,uniformBackground:getComputedStyle(wrap).backgroundColor===getComputedStyle(face).backgroundColor};
  });
  expect(layout.reveal).toBeCloseTo(layout.trayWidth,1);
  expect(layout).toMatchObject({trayInset:'16px',rowBorder:'1px',faceBorder:'0px',uniformBackground:true});
  await info.attach('open-swipe-row',{body:await row.screenshot(),contentType:'image/png'});
  const close=await swipe([[9,0],[48,2],[110,2]],{fromTray:true,touchFirst:true});expect(close).toMatchObject({open:false,drawer:false,inert:true});
  const flick=await swipe([[-10,1],[-65,2]]);expect(flick.open).toBe(true);
  const closeFromFace=await swipe([[9,1],[45,1],[105,2]],{touchFirst:true});
  expect(closeFromFace).toMatchObject({open:false,drawer:false,inert:true});
  const drawer=await swipe([[10,1],[140,2]],{touchFirst:true});expect(drawer.drawer).toBe(true);
  await f.locator('#mask').click({position:{x:335,y:120},force:true});
  await expect(f.locator('body')).not.toHaveClass(/sideopen/);
  const reverseShort=await swipe([[-10,0],[-40,2],[-5,2]]);expect(reverseShort.open).toBe(false);
  const vertical=await swipe([[-2,-8],[-8,-21],[-14,-44]]);expect(vertical.handled).toEqual([false,false,false]);expect(vertical.open).toBe(false);
  const cancelled=await swipe([[-10,0],[-38,3]],{cancel:true});expect(cancelled).toMatchObject({open:false,dragging:false,inert:true});
  const command=async (name,expected=name)=>{await page.locator(`[data-test="${name}"]`).click();await expect(page.locator('#result')).toHaveAttribute('data-command',expected);return JSON.parse(await page.locator('#result').textContent()).latest};
  const reverse=await command('swipe-cycle','cycle-closed-settled');expect(reverse.openRows).toBe(0);expect(reverse.reading).toBe(false);
  const pair=await command('two-sequential','two-sequential-drag');expect(pair.selecting).toBe(true);expect(pair.selected.length).toBeGreaterThan(1);
  const end=await command('release');expect(end.reading).toBe(false);expect(end.pressed).toBe(0);
  await f.locator('[data-mail-select-toggle]').click();
  await expect(f.locator('#app')).not.toHaveAttribute('data-mail-selecting');
  let nativeFlick=false;
  if(info.project.name==='chromium'){
    const input=await page.context().newCDPSession(page);
    try{
      const bounds=await row.locator('.mail-open').boundingBox(),x=Math.round(bounds.x+bounds.width*.52),y=Math.round(bounds.y+bounds.height*.5);
      const dispatch=(type,dx,dy)=>input.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x:x+dx,y:y+dy,id:0}]});
      await dispatch('touchStart',0,0);await dispatch('touchMove',-9,1);await dispatch('touchMove',-112,3);await dispatch('touchEnd',0,0);
      await expect(row).toHaveAttribute('data-open');nativeFlick=true;
      const list=f.locator('.mail-pull-clip'),before=await list.evaluate(n=>n.scrollTop);
      const second=await f.locator('.mail-open').nth(1).boundingBox(),sx=Math.round(second.x+second.width*.5),sy=Math.round(second.y+24);
      const scrollTouch=(type,dx,dy)=>input.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x:sx+dx,y:sy+dy,id:0}]});
      await scrollTouch('touchStart',0,0);
      for(const [dx,dy] of [[-1,-7],[-4,-18],[-7,-42],[-13,-80]])await scrollTouch('touchMove',dx,dy);
      await scrollTouch('touchEnd',0,0);
      await expect.poll(()=>list.evaluate(n=>n.scrollTop)).toBeGreaterThan(before);
      await expect(f.locator('.mail-action-row[data-open]')).toHaveCount(0);
    }finally{await input.detach()}
  }
  await evidence(info,{method:'source-events-and-Chromium-browser-touch',short,deliberate,layout,flick,close,closeFromFace,drawer,vertical,cancelled,actionBoxes,nativeFlick,reverse,pair,end});
});

test('draft-save-reopen-and-single-isolated-send',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'},1280);
  const control=mode=>page.request.post('http://127.0.0.1:8793/__review/control',{data:{group:'draft',mode}});
  const subject='CI synthetic draft '+info.project.name;
  await f.locator('[data-new-mail]').click();
  const form=f.locator('#mail-compose-form');await expect(form).toBeVisible();
  await form.locator('[name=to]').fill('friend@example.test');await form.locator('[name=subject]').fill(subject);
  await form.locator('[contenteditable=true]').fill('Persist this synthetic body.');
  await control('fail');await f.locator('[data-compose-save]').click();
  await expect(f.locator('[data-compose-retry]')).toBeVisible();
  await expect(form.locator('[name=subject]')).toHaveValue(subject);
  await control('normal');await f.locator('[data-compose-retry]').click();
  const drafts=async()=>{const r=await page.request.get('http://127.0.0.1:8793/api/mail-workspace');return (await r.json()).drafts};
  await expect.poll(async()=>(await drafts()).find(d=>d.subject===subject)?.body||'').toContain('Persist this synthetic body.');
  await f.locator('[data-compose-close]').click();await expect(form).not.toBeVisible();
  await f.evaluate(()=>{state.folder='drafts';state.q='';return loadList()});
  await f.locator('.mail-action-row').filter({hasText:subject}).locator('.mail-open').click();
  await f.locator('[data-workspace-edit]').click();await expect(form).toBeVisible();
  await expect(form.locator('[contenteditable=true]')).toContainText('Persist this synthetic body.');
  const trace=async()=>{const r=await page.request.get('http://127.0.0.1:8793/__review/trace');return r.json()};
  const before=(await trace()).sends;
  await f.locator('[data-compose-send]').evaluate(b=>{b.click();b.click()});
  await expect.poll(async()=>(await trace()).sends).toBe(before+1);
  await expect(form).not.toBeVisible();
  expect((await drafts()).some(d=>d.subject===subject)).toBe(false);
  await evidence(info,{method:'browser-form-and-isolated-transport',saveFailurePreservesInput:true,retryPersisted:true,reopened:true,sends:1});
});



test('draft-return-waits-for-save-and-retries-in-place',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'},390);
  const control=mode=>page.request.post('http://127.0.0.1:8793/__review/control',{data:{group:'draft',mode}});
  await control('normal');
  const subject='CI return draft '+info.project.name;
  await f.evaluate(()=>openMailCompose());
  const form=f.locator('#mail-compose-form'),body=form.locator('[contenteditable=true]'),back=f.locator('[data-compose-close]');
  const status=f.locator('.mail-compose-status'),retry=f.locator('[data-compose-retry]');
  await expect(form).toBeVisible();
  await form.locator('[name=subject]').fill(subject);
  await body.fill('Original content before the delayed write.');
  await control('fail');
  await back.click();
  await expect(retry).toHaveText('重试保存并返回');
  await expect(retry).toBeInViewport();
  await expect(f.locator('[data-compose-copy]')).toBeHidden();
  await expect(f.locator('[data-compose-check]')).toBeHidden();
  await expect(form).toBeVisible();
  await expect(body).toContainText('Original content');
  await f.evaluate(()=>pick('sent'));
  expect(await f.evaluate(()=>state.folder)).toBe('inbox');
  await control('normal');
  let release;
  const gate=new Promise(resolve=>release=resolve);
  let requested=false;
  const target=/\/api\/mail-workspace\/drafts\/[^/?]+$/;
  await page.route(target,async route=>{if(route.request().method()==='PUT'){requested=true;await gate}await route.continue()});
  try{
    await retry.click();
    await expect.poll(()=>requested).toBe(true);
    await expect(status).toHaveText('正在保存草稿…');
    await expect(back).toBeDisabled();
    await body.fill('Latest content typed while saving.');
    await expect(form).toBeVisible();
  }finally{release();await page.unroute(target)}
  await expect(form).not.toBeVisible();
  const receipt=f.locator('.e-toast-message').filter({hasText:'草稿已保存'});
  await expect(receipt).toHaveCount(1);
  const {drafts}=await (await page.request.get('http://127.0.0.1:8793/api/mail-workspace')).json();
  const draft=drafts.find(d=>d.subject===subject);
  expect(draft?.body).toContain('Latest content typed while saving.');
  await f.evaluate(()=>pick('drafts'));
  await f.locator('.mail-action-row').filter({hasText:subject}).locator('.mail-open').click();
  await f.locator('[data-workspace-edit]').click();
  await expect(body).toContainText('Latest content typed while saving.');
  await expect(back).toBeEnabled();
  await back.click();
  await expect(form).not.toBeVisible();
  await expect(receipt).toHaveCount(1);
  await evidence(info,{method:'browser-return-and-controlled-save-receipt',retainedOnFailure:true,stayedInScope:true,latestEditSaved:true,noRepeatedConfirmation:true});
});

test('draft-sync-feedback-follows-confirmed-revision',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'},390);
  let baseRev=2;
  const url='**/api/mail-workspace?view=compact';
  await page.route(url,async route=>{
    const response=await route.fetch({headers:{...route.request().headers(),'if-none-match':''}}),value=await response.json();
    const draft=value.drafts.find(d=>d.id==='draft-one');
    value.sync={configured:true,accounts:[{account:'fixture',state:'error',error:'state_operation_pending'}]};
    draft.sync={account:'fixture',base_rev:baseRev,state:'synced',conflict_of:''};
    await route.fulfill({response,json:value,headers:{...response.headers(),etag:'"draft-sync-'+baseRev+'"'}});
  });
  await f.evaluate(()=>MailWorkspace.load(true));
  await f.evaluate(()=>openMailDraft('draft-one'));
  const status=f.locator('.mail-compose-status');
  await expect(status).toHaveText('草稿已保存 · 等待原邮箱同步');
  await expect(status).toHaveAttribute('data-error','false');
  baseRev=3;
  await f.evaluate(()=>MailWorkspace.load(true));
  await expect(status).toHaveText('草稿已保存 · 已同步到原邮箱');
  await expect(status).toHaveAttribute('data-error','false');
  await f.locator('[data-compose-close]').click();
  await f.evaluate(()=>pick('drafts'));
  await expect(f.locator('#list [data-mail-sync-status]')).toContainText('部分邮件状态等待原邮箱确认');
  await evidence(info,{method:'existing-workspace-refresh-controlled-source-projection',olderReplyPending:true,currentRevisionConfirmed:true,accountWarningSeparate:true});
});

test('notification-deep-link-prioritizes-reader',async({page},info)=>{
 let release;const gate=new Promise(resolve=>release=resolve);const requested=[];
 await page.request.post('http://127.0.0.1:8793/api/email/1259/unread');
 page.on('request',r=>requested.push(new URL(r.url()).pathname));
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(['/api/emails','/api/routes','/api/aliases','/api/mail-workspace'].includes(path))await gate;
  await route.continue();
 });
 try{
  await page.setViewportSize({width:390,height:800});
  await page.goto('http://127.0.0.1:8793/?mail=1259');
  await expect(page.locator('#view .mail-reader-content')).toBeVisible();
  expect(requested).toContain('/api/email/1259');
  expect(requested).not.toContain('/api/me');
  expect(await page.locator('#list .mail-open').count()).toBe(0);
  release();await expect.poll(()=>page.locator('#list .mail-open').count()).toBeGreaterThan(0);
  await expect(page.locator('#view .mail-reader-content')).toBeVisible();
  await page.locator('#back').click();
  await expect(page.locator('body')).not.toHaveClass(/viewing/);
  await evidence(info,{method:'blocked-list-and-sidebar',readerBeforeAuxiliary:true,duplicateIdentityReads:0});
 }finally{release()}
});

test('unread batch keeps a nearby row and header actions work while scrolling',async({page},info)=>{
  const f=await prepare(page,{port:8793,path:'/journeys'},320);
  const scroller=f.locator('#mail-list-scroll'),filter=f.locator('.mail-list-filter');
  const scrollPoint=await scroller.boundingBox();
  await page.mouse.move(scrollPoint.x+100,scrollPoint.y+180);
  await page.mouse.wheel(0,800);
  await expect.poll(()=>scroller.evaluate(n=>n.scrollTop)).toBe(800);
  await filter.tap();
  const panel=f.locator('.mail-list-filter-panel');
  await expect(panel).toBeVisible();
  const top=f.getByRole('button',{name:'回到顶部',exact:true});
  await expect(top).toBeVisible();
  const geometry=await f.evaluate(()=>{
    const list=document.querySelector('#list').getBoundingClientRect();
    const top=document.querySelector('.mail-scroll-top').getBoundingClientRect();
    return {inside:top.bottom<=list.bottom&&top.bottom>list.bottom-50&&top.top>list.top};
  });
  expect(geometry.inside).toBe(true);
  await panel.locator('[data-filter-name=read][data-filter-value=unread]').tap();
  await expect(f.locator('#q')).toHaveValue('is:unread');
  await expect(f.locator('[data-mail-result-count]')).toBeVisible();
  await expect(f.locator('#list')).toHaveAttribute('aria-busy','false');
  await expect(f.locator('#list .mail:not(.unread)')).toHaveCount(0);
  await f.evaluate(()=>EonaUI.dismissPopovers());
  const select=f.locator('[data-mail-select-toggle]');
  await select.tap();
  await expect(select).toHaveAttribute('aria-pressed','true');
  const selectionViewport=await scroller.boundingBox();
  await page.mouse.move(selectionViewport.x+100,selectionViewport.y+180);
  await page.mouse.wheel(0,1200);
  await expect.poll(()=>scroller.evaluate(n=>n.scrollTop)).toBeGreaterThan(800);
  const batch=await f.evaluate(()=>{
    const clip=document.querySelector('#mail-list-scroll'),top=clip.getBoundingClientRect().top;
    const rows=[...clip.querySelectorAll('.mail-action-row')];
    const start=rows.findIndex(row=>row.getBoundingClientRect().top>=top);
    return rows.slice(start,start+3).map(row=>row.querySelector('.mail').dataset.mailId);
  });
  expect(batch).toHaveLength(3);
  for(const id of batch.slice(0,2)){
    const row=f.locator('.mail-action-row').filter({has:f.locator('[data-mail-id="'+id+'"]')});
    await expect(row.getByRole('checkbox')).toHaveAccessibleName(/未读/);
    expect(await row.locator('.mail-row-sender').evaluate(n=>{
      const marker=getComputedStyle(n,'::before');
      return {width:marker.width,display:marker.display,color:marker.backgroundColor};
    })).toEqual({width:'7px',display:'inline-block',color:'rgb(37, 99, 235)'});
    await row.getByRole('checkbox').tap();
  }
  expect(await f.locator('.mail-selection-toolbar button:visible').evaluateAll(
    controls=>controls.every(control=>control.scrollWidth<=control.clientWidth),
  )).toBe(true);
  // Native checkbox taps can scroll the list. Capture the row the reader
  // actually sees after selection, immediately before submitting the batch.
  const anchorID=await scroller.evaluate((clip,selected)=>{
    const viewport=clip.getBoundingClientRect();
    return [...clip.querySelectorAll('.mail-action-row')].find(row=>{
      const rect=row.getBoundingClientRect(),id=row.querySelector('.mail')?.dataset.mailId;
      return id&&!selected.includes(id)&&rect.height>0&&rect.bottom>viewport.top&&rect.top<viewport.bottom;
    })?.querySelector('.mail').dataset.mailId;
  },batch.slice(0,2));
  expect(anchorID).toBeTruthy();
  const request=page.waitForRequest(r=>r.url().endsWith('/api/emails/read-state')&&r.method()==='POST');
  await f.getByRole('button',{name:'标为已读',exact:true}).tap();
  expect((await request).postDataJSON()).toEqual({ids:batch.slice(0,2).map(Number),read:true});
  for(const id of batch.slice(0,2))await expect(f.locator('[data-mail-id="'+id+'"]')).toHaveCount(0);
  await expect(select).toHaveAttribute('aria-label','选择');
  const anchor=f.locator('[data-mail-id="'+anchorID+'"]');
  const [position,viewport]=await Promise.all([anchor.boundingBox(),scroller.boundingBox()]);
  expect(Math.abs(position.y-viewport.y)).toBeLessThan(200);
  await expect(top).toBeVisible();
  await top.tap();
  await expect.poll(()=>scroller.evaluate(n=>n.scrollTop)).toBe(0);
  await evidence(info,{batchSize:2,anchorRetained:true,firstTapOpenedFilter:true,topControl:geometry});
});

test('mail forward opens and reopens a formatted quote on narrow screens',async({page},info)=>{
  const f=await prepare(page,{port:8792,path:'/journeys'},390);
  const row=f.locator('.mail-action-row').filter({has:f.locator('[data-mail-id="1259"]')});
  await row.locator('.mail-open').click({button:'right'});
  await f.locator('.mail-action-sheet [data-list-action=forward]').click();
  const form=f.locator('#mail-compose-form');
  await expect(form).toBeVisible();
  const quote=form.frameLocator('.mail-editor-quote iframe');
  await expect(quote.locator('table')).toBeVisible();
  await expect(quote.getByRole('link',{name:'查看任务详情'}).first()).toHaveAttribute('href','https://example.test/item/0');
  const field=form.locator('[name=subject]');
  const subject=(await field.inputValue())+' · '+info.project.name;
  await field.fill(subject);
  const url='http://127.0.0.1:8792/api/mail-workspace';
  await expect.poll(async()=>{
    const {drafts}=await (await page.request.get(url)).json();
    return drafts.find(d=>d.subject===subject)?.document?.ops.some(op=>op.insert.mailQuote);
  }).toBe(true);
  await f.locator('[data-compose-close]').click();
  await expect(form).not.toBeVisible();
  await f.evaluate(()=>{state.folder='drafts';state.q='';return loadList()});
  await f.locator('.mail-action-row').filter({hasText:subject}).locator('.mail-open').click();
  await f.locator('[data-workspace-edit]').click();
  await expect(form).toBeVisible();
  await expect(quote.getByRole('link',{name:'查看任务详情'}).first()).toHaveAttribute('href','https://example.test/item/0');
  await evidence(info,{method:'browser-menu-and-draft-round-trip',narrow:390,table:true,labelledLink:true,restored:true});
});

// Each case runs against the one private physical-device context owned by the phone harness.
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

const dialog="document.querySelector('dialog[open]')"
function chromeBounds(h){
  const dump=h.command('shell','dumpsys','activity','top')
  const chrome=dump.slice(dump.lastIndexOf('ACTIVITY com.android.chrome/'))
  const stack=[]
  let holder,toolbarHeight
  for(const line of chrome.split('\n')){
    const match=line.match(/^(\s+).+\{[^{}]*? (-?\d+),(-?\d+)-(-?\d+),(-?\d+)(?:\s|})/)
    if(!match)continue
    const indent=match[1].length,x=Number(match[2]),y=Number(match[3]),width=Number(match[4])-x,height=Number(match[5])-y
    while(stack.length&&stack.at(-1).indent>=indent)stack.pop()
    const left=(stack.at(-1)?.left??0)+x,top=(stack.at(-1)?.top??0)+y
    stack.push({indent,left,top})
    if(line.includes('app:id/compositor_view_holder'))holder={left,top,width,height}
    if(line.includes('app:id/toolbar_container'))toolbarHeight=height
  }
  assert.ok(holder&&typeof toolbarHeight==='number','Own Chrome compositor/toolbar native bounds unavailable')
  return {...holder,toolbarHeight}
}
async function physicalHelpers(h){
  if(h.inputMode==='cdp'&&h.report.attempts.some(attempt=>attempt.error==='CDP timeout:Input.dispatchTouchEvent')){
    h.inputMode='dom';h.report.inputMode='dom';h.report.inputLimitation='Own physical target CDP input did not acknowledge; only DOM UI actions, no native/touch acceptance'
  }
  h.report.captureDeferred??=true
  h.capture=async(name,{offline=false}={})=>{
    const geometry=await h.evaluate(`({width:innerWidth,height:innerHeight,bodyWidth:document.body.scrollWidth,visualHeight:visualViewport.height,visualTop:visualViewport.offsetTop,dpr:devicePixelRatio,actions:[...document.querySelectorAll('dialog[open] .form-actions button,.chat-attach-menu button,[data-scroll-control]')].filter(n=>n.getClientRects().length).map(n=>{const r=n.getBoundingClientRect();return{tag:n.tagName,aria:n.getAttribute('aria-label'),top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height}})})`)
    assert.ok(geometry.bodyWidth<=geometry.width+1,'Own physical page has horizontal overflow')
    if(h.report.captureDeferred){h.report.captureRequests=[...(h.report.captureRequests??[]),{name,offline,physicalDevice:true,deferred:'Physical functional actions continue after repeated Chrome screenshot timeouts',geometry,keyboard:await h.keyboard()}];h.save();return}
    await h.send('Target.activateTarget',{targetId:h.target});await h.page('Page.bringToFront')
    assert.equal(await h.evaluate('location.origin'),h.origin)
    assert.equal(await h.evaluate('document.visibilityState'),'visible')
    const focus=h.command('shell','dumpsys','window')
    assert.ok(focus.split('\n').some(line=>/mCurrentFocus=.*com.android.chrome\/com.google.android.apps.chrome.Main/.test(line)),'Do not capture native picker/personal app')
    if(!h.report.nativeScreenshotLimitation&&h.nativeScreenshot){const bytes=h.nativeScreenshot();h.report.nativeScreenshotLimitation={exitCode:0,stdoutBytes:bytes.length,chromeWindowFlag:focus.includes('SECURE')?'SECURE':'not observed',settingsChanged:false};if(bytes.length)throw Error('Native capture availability changed; review before changing proof method')}
    let screenshot
    try{screenshot=await h.page('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,fromSurface:false})}
    catch(error){h.report.captureFailures=[...(h.report.captureFailures??[]),{name,error:error.message,physicalDevice:true,native:false,keyboard:await h.keyboard()}];h.save();return}
    const path=join(h.audit,'screenshots',`${Date.now()}-${name}.png`)
    writeFileSync(path,Buffer.from(screenshot.data,'base64'))
    h.report.nativeScreenshotLimitation??={exitCode:0,stdoutBytes:0,chromeWindowFlag:'SECURE',settingsChanged:false}
    h.report.captures.push({name,path,native:false,physicalDevice:true,source:'CDP own physical target web content, fromSurface=false; native IME excluded',offline,keyboard:await h.keyboard(),chromeBounds:chromeBounds(h),geometry})
    h.save()
  }
  const helperVersion=(h.inputMode??'adb')+'-v11'
  h.physicalHelpers=helperVersion
  h.assertNativeOrigin=async()=>{
    const document=await h.evaluate('({timeOrigin:performance.timeOrigin,ownOrigin:location.origin==="http://127.0.0.1:3550"})')
    assert.equal(document.ownOrigin,true)
    if(h.nativeOriginTime===document.timeOrigin)return
    const xml=h.command('shell','uiautomator','dump','--compressed','/dev/tty')
    const nodes=[...xml.matchAll(/<node\b[^>]*>/g)].map(match=>Object.fromEntries([...match[0].matchAll(/([\w-]+)="([^"]*)"/g)].map(attribute=>[attribute[1],attribute[2]])))
    const urls=nodes.filter(node=>/url_bar|location_bar/.test(node['resource-id']??'')).map(node=>({id:node['resource-id'],ownOrigin:/^(?:https?:\/\/)?127\.0\.0\.1:3550(?:\/|$)/.test(node.text??''),valueHash:createHash('sha256').update(node.text??'').digest('hex')}))
    h.report.nativeOriginChecks=[...(h.report.nativeOriginChecks??[]),{timeOrigin:document.timeOrigin,nodeCount:nodes.length,urls}];h.save()
    assert.ok(urls.some(node=>node.ownOrigin),'Native origin unavailable; stop ADB input without guessing the visible WebContents')
    h.nativeOriginTime=document.timeOrigin
  }
  h.nativeBack??=h.back
  if(!['cdp','dom'].includes(h.inputMode)){
    h.back=async()=>{await h.assertNativeOrigin();await h.nativeBack()}
    h.hideKeyboard=async()=>{if((await h.keyboard()).shown)await h.back()}
  }
  async function freshDocument(path,ready){
    const before=await h.evaluate('performance.timeOrigin')
    await h.page('Page.navigate',{url:h.origin+path})
    await h.until(async()=>{try{return await h.evaluate(`performance.timeOrigin!==${JSON.stringify(before)}&&document.readyState==='complete'&&(${ready})`)}catch{return false}},'Fresh own document did not become ready')
  }
  h.navigate=async(path='/')=>{await freshDocument(path,'!!document.querySelector(".sidebar")');await h.until(()=>h.evaluate('!document.body.innerText.includes("Нет связи с сервером")'),'Own App remains offline');await h.send('Target.activateTarget',{targetId:h.target});await h.page('Page.bringToFront');await h.delay(350)}
  const point=async selector=>{
    await h.until(()=>h.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),'Missing actual touch control:'+selector,5000)
    await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',inline:'nearest'})`)
    await h.delay(350)
    const read=()=>h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect(),visual=visualViewport;return {x:r.left+r.width/2-visual.offsetLeft,y:r.top+r.height/2-visual.offsetTop,width:visual.width,height:visual.height,offsetTop:visual.offsetTop,dpr:devicePixelRatio,tag:el.tagName,hit:el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}})()`)
    let previous
    const sample=await h.until(async()=>{const before=await read(),bounds=chromeBounds(h),css=await read();const toolbar=bounds.height-css.height*css.dpr;const consistent=Math.abs(before.height-css.height)<1&&Math.abs(before.offsetTop-css.offsetTop)<1&&toolbar>=-2&&toolbar<=bounds.toolbarHeight+2;const stable=consistent&&previous&&Math.abs(previous.css.y-css.y)<1&&Math.abs(previous.css.height-css.height)<1&&previous.bounds.height===bounds.height;previous={css,bounds};return stable&&previous},'Native/visual geometry did not settle:'+selector,8000)
    const {css,bounds}=sample
    assert.ok(css.hit,'DOM touch point is occluded:'+selector)
    assert.ok(css.x>0&&css.y>0&&css.x<css.width&&css.y<css.height,'Touch target is outside visual viewport:'+selector)
    assert.ok(Math.abs(bounds.width-css.width*css.dpr)<=3,'Unexpected own Chrome viewport scale')
    const offset={x:bounds.left,y:bounds.top+bounds.height-css.height*css.dpr}
    const actual={x:Math.round(offset.x+css.x*css.dpr),y:Math.round(offset.y+css.y*css.dpr)}
    h.report.touchSamples=[...(h.report.touchSamples??[]),{selector,css,bounds,offset,actual}]
    return actual
  }
  h.tap=async selector=>{
    await h.assertNativeOrigin()
    await h.send('Target.activateTarget',{targetId:h.target});await h.page('Page.bringToFront')
    assert.ok(await h.evaluate('document.visibilityState==="visible"&&document.hasFocus()'),'Own physical target is not foreground')
    const documentBefore=await h.evaluate('performance.timeOrigin')
    await h.evaluate(`(()=>{window.__phoneTapHits=[];if(!window.__phoneTapTracer){window.__phoneTapTracer=true;for(const type of ['pointerdown','pointerup','touchstart','touchend','click'])document.addEventListener(type,event=>{const point=event.touches?.[0]??event.changedTouches?.[0]??event;window.__phoneTapHits.push({type,x:point.clientX,y:point.clientY,tag:event.target.tagName,help:event.target.closest('[data-help]')?.getAttribute('data-help'),aria:event.target.getAttribute('aria-label')})},true)}return true})()`)
    for(let attempt=1;attempt<=2;attempt++){
      const p=await point(selector)
      h.command('shell','input','tap',String(p.x),String(p.y));await h.delay(400)
      const hits=await h.evaluate('window.__phoneTapHits??[]')
      h.report.tapHits=[...(h.report.tapHits??[]),{selector,attempt,point:p,hits}]
      if(hits.length||attempt===2)return
      const same=await h.evaluate(`performance.timeOrigin===${documentBefore}&&!!document.querySelector(${JSON.stringify(selector)})`)
      const windows=h.command('shell','dumpsys','window'),native=h.command('shell','dumpsys','activity','top')
      const main=windows.split('\n').some(line=>/mCurrentFocus=.*com.android.chrome\/com.google.android.apps.chrome.Main/.test(line))
      const popup=/select_dialog|SelectPopup|AlertController\$RecycleListView/.test(native.slice(native.lastIndexOf('ACTIVITY com.android.chrome/')))
      if(!same||!main||popup)return
      await h.send('Target.activateTarget',{targetId:h.target});await h.page('Page.bringToFront')
      const paint=await h.evaluate('Promise.race([new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve("paint")))),new Promise(resolve=>setTimeout(()=>resolve("timeout"),2000))])')
      h.report.zeroEventRetries=[...(h.report.zeroEventRetries??[]),{selector,paint,nativePopup:false}]
      if(paint!=='paint')throw Error('Own surface did not paint after a zero-event tap')
    }
  }
  h.mark=async expression=>{assert.ok(await h.evaluate(`(()=>{const el=${expression};if(!el)return false;document.querySelectorAll('[data-phone-target]').forEach(n=>n.removeAttribute('data-phone-target'));el.setAttribute('data-phone-target','');return true})()`),'Missing physical touch expression');await h.tap('[data-phone-target]')}
  h.tapText=(text,scope='document')=>h.mark(`[...${scope}.querySelectorAll('button,a,summary')].find(el=>el.textContent.trim()===${JSON.stringify(text)})`)
  h.fill=async(selector,value)=>{
    await h.hideKeyboard();await h.tap(selector)
    await h.until(()=>h.evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`),'Actual tap did not focus input:'+selector,5000)
    await h.page('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65})
    await h.page('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65})
    await h.page('Input.insertText',{text:value})
    assert.equal(await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(value)}`),true,'Physical input value did not match expected')
  }
  h.swipe=async(selector,direction,axis='x')=>{
    await h.assertNativeOrigin()
    await h.send('Target.activateTarget',{targetId:h.target});await h.page('Page.bringToFront')
    await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`);await h.delay(250)
    const rect=await h.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(),v=visualViewport;return {left:Math.max(4,r.left-v.offsetLeft),right:Math.min(v.width-4,r.right-v.offsetLeft),top:Math.max(4,r.top-v.offsetTop),bottom:Math.min(v.height-4,r.bottom-v.offsetTop),dpr:devicePixelRatio,height:v.height}})()`)
    const bounds=chromeBounds(h),top=bounds.top+bounds.height-rect.height*rect.dpr
    const a=axis==='x'?{x:direction===1?rect.right-24:rect.left+24,y:(rect.top+rect.bottom)/2}:{x:(rect.left+rect.right)/2,y:direction===1?rect.bottom-30:rect.top+30}
    const b=axis==='x'?{x:direction===1?rect.left+24:rect.right-24,y:a.y}:{x:a.x,y:direction===1?rect.top+30:rect.bottom-30}
    h.command('shell','input','swipe',String(Math.round(bounds.left+a.x*rect.dpr)),String(Math.round(top+a.y*rect.dpr)),String(Math.round(bounds.left+b.x*rect.dpr)),String(Math.round(top+b.y*rect.dpr)),'450')
    await h.delay(650)
  }
  h.login=async(who='o')=>{
    const user=h.credentials.users[who]
    await freshDocument('/','!!navigator.serviceWorker.controller&&!!document.querySelector(\'input[autocomplete="username"]\')')
    const insert=async(selector,value)=>{assert.ok(await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.focus();el.select();return true})()`));if(h.inputMode==='dom')await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);else await h.page('Input.insertText',{text:value});assert.equal(await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(value)}`),true)}
    await insert('input[autocomplete="username"]',user.login);await insert('input[autocomplete="current-password"]',user.password)
    await h.evaluate('document.querySelector("form").requestSubmit();true')
    await h.until(()=>h.evaluate('!!document.querySelector(".code-input")'),'Setup UI auth challenge missing')
    await h.evaluate('document.querySelector(".form-links button:first-child").click();true')
    await h.until(()=>h.evaluate('!!document.querySelector(".mono-input")'),'Setup UI recovery form missing')
    await insert('.mono-input',user.recoveryCodes.shift());await h.evaluate('document.querySelector("form").requestSubmit();true')
    await h.until(()=>h.evaluate('!!document.querySelector(".sidebar")'),'Setup UI login failed');await h.hideKeyboard();await h.navigate()
    h.report.checks.push({case:'login',who,method:h.inputMode==='dom'?'DOM UI prototype value setter/input/change/form submit; auth touch not claimed':'real DOM UI focus/insertText/form submit; auth touch not claimed'})
  }
  if(['cdp','dom'].includes(h.inputMode)){
    h.hideKeyboard=async()=>{}
    h.back=async()=>{await h.evaluate('history.back();true');await h.delay(550)}
    h.tap=async selector=>{
      assert.equal(await h.evaluate('location.origin'),h.origin)
      await h.until(()=>h.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),'Missing own-target touch control:'+selector)
      await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',inline:'nearest'})`);await h.delay(150)
      const p=await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2,hit:el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}})()`)
      if(h.inputMode==='dom'){
        await h.page('Runtime.evaluate',{expression:`document.querySelector(${JSON.stringify(selector)}).click();true`,userGesture:true,returnByValue:true})
        await h.delay(300);h.report.domActions=[...(h.report.domActions??[]),{selector,point:p,physicalDevice:true,touch:false,visibilityClaim:false}];return
      }
      assert.ok(p.hit,'Own-target CDP touch is occluded:'+selector)
      await h.page('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:p.x,y:p.y}]});await h.page('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await h.delay(300)
      h.report.cdpTouches=[...(h.report.cdpTouches??[]),{selector,point:p,physicalDevice:true,nativeADB:false}]
    }
    h.swipe=async(selector,direction,axis='x')=>{
      assert.notEqual(h.inputMode,'dom','DOM-only mode does not simulate native swipe')
      const r=await h.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{left:Math.max(4,r.left),right:Math.min(innerWidth-4,r.right),top:Math.max(4,r.top),bottom:Math.min(innerHeight-4,r.bottom)}})()`)
      const start=axis==='x'?{x:direction===1?r.right-24:r.left+24,y:(r.top+r.bottom)/2}:{x:(r.left+r.right)/2,y:direction===1?r.bottom-30:r.top+30}
      const end=axis==='x'?{x:direction===1?r.left+24:r.right-24,y:start.y}:{x:start.x,y:direction===1?r.top+30:r.bottom-30}
      await h.page('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]})
      for(let step=1;step<=8;step++){await h.page('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x+(end.x-start.x)*step/8,y:start.y+(end.y-start.y)*step/8}]});await h.delay(50)}
      await h.page('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await h.delay(650)
    }
    if(h.inputMode==='dom')h.fill=async(selector,value)=>{
      await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.focus();const prototype=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
      assert.equal(await h.evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(value)}`),true,'DOM UI input value did not match expected')
    }
  }
}
export async function initialize(h){await physicalHelpers(h)}
export async function login(h){await physicalHelpers(h);await h.login('o');await h.capture('phone-real-login')}
export async function opener(h){
  await physicalHelpers(h);await h.navigate();const before=h.requests.filter(n=>n.method==='POST'&&n.path==='/api/tasks').length
  await h.tap('[data-help="nav.create-task"]');await h.until(()=>h.evaluate('!!document.querySelector(\'[data-help="create.title"] input\')'),'Fresh UI opener missing')
  await h.tapText('Отмена',dialog);await closed(h)
  assert.equal(h.requests.filter(n=>n.method==='POST'&&n.path==='/api/tasks').length,before)
  h.report.checks.push({case:'opener',freshDocument:true,openedAndCancelled:true,noTaskWritten:true,inputMode:h.inputMode??'adb'})
}
async function field(h,label,scope='document'){
  assert.ok(await h.evaluate(`(()=>{document.querySelectorAll('[data-phone-field]').forEach(n=>n.removeAttribute('data-phone-field'));const label=[...${scope}.querySelectorAll('label.field')].find(n=>n.querySelector('.field-label')?.textContent===${JSON.stringify(label)});if(!label)return false;label.setAttribute('data-phone-field','');return true})()`),'Missing field:'+label)
  return '[data-phone-field] select'
}
async function choice(h,selector,value,settled){
  const state=await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return el?{value:el.value,options:[...el.options].map(n=>({value:n.value,disabled:n.disabled}))}:null})()`)
  assert.ok(state,'Missing native select:'+selector)
  const target=state.options.findIndex(n=>n.value===value);assert.ok(target>=0&&!state.options[target].disabled,'Invalid native option')
  if(['cdp','dom'].includes(h.inputMode)){
    await h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
    await h.until(()=>h.evaluate(settled??`document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(value)}`),'Fixture select change did not settle')
    h.report.fixtureChoices=[...(h.report.fixtureChoices??[]),{selector,value,nativePopupTested:false}];return
  }
  await h.tap(selector)
  // Real Android popup navigation; DOM change events are not synthesized for native choices.
  h.command('shell','input','keyevent',...Array(state.options.length+1).fill('19'))
  if(target)h.command('shell','input','keyevent',...Array(target).fill('20'))
  h.command('shell','input','keyevent','66')
  await h.until(()=>h.evaluate(settled??`document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(value)}`),'Native Android choice did not select '+value)
  h.report.nativeChoices=[...(h.report.nativeChoices??[]),{selector,before:state.value,after:value,physical:true}]
  await h.delay(250)
}
async function box(h,name,checked){
  const expression=`[...document.querySelectorAll('dialog[open] .structure-choice-list label')].find(n=>n.textContent.trim()===${JSON.stringify(name)})`
  const current=await h.evaluate(`(${expression})?.querySelector('input')?.checked`)
  assert.equal(typeof current,'boolean','Missing membership choice:'+name)
  if(current!==checked)await h.mark(expression)
}
async function pick(h,selector,name){
  await h.fill(selector,name)
  await h.mark(`[...document.querySelector(${JSON.stringify(selector)}).closest('.picker').querySelectorAll('.picker-option')].find(n=>n.querySelector('.picker-name')?.textContent===${JSON.stringify(name)})`)
  await h.until(()=>h.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(name)}&&document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-expanded')==='false'`),'Actual person selection did not settle:'+name)
}
async function fact(h,label){await h.mark(`[...document.querySelectorAll('.card-fact')].find(n=>n.querySelector('dt')?.textContent===${JSON.stringify(label)})?.querySelector('button')`)}
async function openPerson(h,name){await h.navigate('/?s=people');await h.mark(`[...document.querySelectorAll('.people-row')].find(n=>n.querySelector('.user-row-name')?.textContent.includes(${JSON.stringify(name)}))`);await h.until(()=>h.evaluate('!!document.querySelector(".card-facts")'),'Employee card missing')}
async function unitAction(h,name,text){await h.mark(`[...document.querySelectorAll('.admin-row')].find(n=>n.querySelector('.admin-row-name')?.textContent===${JSON.stringify(name)})&&[...[...document.querySelectorAll('.admin-row')].find(n=>n.querySelector('.admin-row-name')?.textContent===${JSON.stringify(name)}).querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(text)})`)}
async function closed(h){await h.until(()=>h.evaluate('!document.querySelector("dialog[open]")'),'Dialog remained open')}
async function taskOpen(h,id){await h.navigate('/?task='+id);await h.until(()=>h.evaluate('!!document.querySelector("dialog.panel[open]")'),'Task card missing')}
async function removalOpen(h,id){await taskOpen(h,id);await h.tap('.task-menu summary');await h.tap('.task-menu-items button');await h.until(()=>h.evaluate('!!document.querySelector(\'dialog[aria-label="Удалить задачу навсегда?"][open]\')'),'Removal sheet missing')}
async function make(h,title,extra={},who='o'){return h.api('POST','/tasks',{title,responsibleId:h.credentials.users.e1.id,dueDate:'2026-12-20',...extra},who)}
async function erase(h,id){const preview=await h.api('POST',`/tasks/${id}/removal-preview`);return h.api('DELETE',`/tasks/${id}`,{previewToken:preview.previewToken})}
async function logout(h){await h.navigate();await h.tap('[data-help="nav.menu"]');await h.tapText('Выйти',"document.querySelector('.sidebar-logout')");await h.until(()=>h.evaluate('!!document.querySelector(\'input[autocomplete="username"]\')'),'Own logout did not return login')}
async function metrics(h,selector,axis='x'){return h.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const controls=[...document.querySelectorAll('[data-scroll-control]')].filter(n=>n.getAttribute('aria-controls')===el.id);return {position:el[${JSON.stringify(axis==='x'?'scrollLeft':'scrollTop')}],size:el[${JSON.stringify(axis==='x'?'clientWidth':'clientHeight')}],extent:el[${JSON.stringify(axis==='x'?'scrollWidth':'scrollHeight')}],controls:controls.map(n=>({label:n.getAttribute('aria-label'),disabled:n.disabled,width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height}))}})()`)}
async function toEnd(h,selector,label,axis='x'){for(let count=0;count<12;count++){const state=await metrics(h,selector,axis);if(state.position>=state.extent-state.size-2)return state;await h.tap(`[data-scroll-control][aria-label=${JSON.stringify(label)}]`);await h.delay(600)}throw Error('Scroll end not reached:'+selector)}

export async function structure(h){
  await physicalHelpers(h)
  if(await h.evaluate('!!document.querySelector(\'input[autocomplete="username"]\')')){await h.login('o');await h.capture('phone-real-login')}
  else if(!h.report.captures.length)await h.capture('phone-real-login')
  const workspace=await h.api('GET','/workspace'),projectA=workspace.divisions.find(n=>n.name==='Проект Альфа'),projectB=workspace.divisions.find(n=>n.name==='Проект Бета'),projectC=workspace.divisions.find(n=>n.name==='Проект Гамма')
  await openPerson(h,'Кирилл Макетов')
  await fact(h,'Подразделения')
  const select=await field(h,'Подразделения',dialog)
  const before=await h.evaluate(`document.querySelector(${JSON.stringify(select)}).value`)
  await h.tap(select);await h.back()
  assert.equal(await h.evaluate(`document.querySelector(${JSON.stringify(select)}).value`),before,'Back changed native selection')
  assert.ok(await h.evaluate('!!document.querySelector(".card-facts")'),'Native selection cancel closed employee card')
  await choice(h,select,'selected');await box(h,'Проект Альфа',true);await box(h,'Проект Бета',false);await box(h,'Проект Гамма',false)
  await h.tapText('Сохранить',dialog)
  await h.until(async()=>{const person=(await h.api('GET','/workspace')).users.find(n=>n.id===h.credentials.users.e1.id);return person.divisionScope==='selected'&&person.divisionIds.length===1&&person.divisionIds[0]===projectA.id},'Single membership did not save')
  await fact(h,'Подразделения');await box(h,'Проект Бета',true)
  await h.fill('dialog[open] .structure-choices input[type="search"]','Бета')
  assert.equal((await h.keyboard()).shown,true,'Real keyboard did not open in membership search')
  await h.capture('phone-membership-search-keyboard')
  await h.hideKeyboard();await h.tapText('Сохранить',dialog)
  await h.until(async()=>{const person=(await h.api('GET','/workspace')).users.find(n=>n.id===h.credentials.users.e1.id);return person.divisionIds.length===2&&person.divisionIds.includes(projectB.id)},'Multiple membership did not save')
  await fact(h,'Подразделения');await choice(h,await field(h,'Подразделения',dialog),'all');await h.tapText('Сохранить',dialog)
  await h.until(async()=>(await h.api('GET','/workspace')).users.find(n=>n.id===h.credentials.users.e1.id).divisionScope==='all','All membership did not save')
  await h.capture('phone-membership-all-saved')
  await openPerson(h,'Вадим Примеров')
  assert.ok(await h.evaluate('[...document.querySelectorAll(".card-fact")].find(n=>n.querySelector("dt")?.textContent==="Руководит отделами")?.querySelector("dd")?.textContent.includes("Маркетинг")'))
  assert.ok(await h.evaluate('[...document.querySelectorAll(".card-fact")].find(n=>n.querySelector("dt")?.textContent==="Руководит отделами")?.querySelector("dd")?.textContent.includes("ИТ")'))
  await h.mark(`[...document.querySelectorAll('.card-fact')].find(n=>n.querySelector('dt')?.textContent==='Руководит отделами')`)
  await h.capture('phone-one-head-two-departments')
  await h.navigate('/?s=admin');await h.tapText('Структура компании');await h.tapText('Отделы',"document.querySelector('.admin [aria-label=\"Структура компании\"]')")
  await unitAction(h,'ИТ','Охват отдела');await choice(h,await field(h,'Охват отдела',dialog),'selected')
  for(const name of ['Проект Альфа','Проект Бета','Проект Гамма'])await box(h,name,name==='Проект Гамма')
  await h.tapText('Предварительный просмотр',dialog)
  await h.until(()=>h.evaluate('document.querySelector("dialog[open]")?.innerText.includes("Расхождения")'),'Department preview missing')
  await h.capture('phone-department-scope-preview')
  await h.tapText('Подтвердить охват отдела',dialog);await closed(h)
  await h.until(async()=>{const unit=(await h.api('GET','/workspace')).units.find(n=>n.name==='ИТ');return unit.divisionScope==='selected'&&unit.divisionIds.length===1&&unit.divisionIds[0]===projectC.id},'Department coverage did not save')
  await h.navigate('/?view=places&employeeDivisionId='+projectA.id)
  assert.equal(await h.evaluate('[...document.querySelectorAll(".office-unit-head")].some(n=>n.textContent.includes("ИТ"))'),false,'Project C only department leaked into Проект Альфа')
  await h.navigate('/?s=people&employeeDivisionId='+projectA.id)
  assert.ok(await h.evaluate('document.body.innerText.includes("Олег Макетов")'),'General directory lost an all-membership employee due to department scope')
  h.report.checks.push({case:'structure',membership:['one','multiple','all'],nativeChoiceCancel:true,keyboard:true,oneHeadTwoDepartments:true,scopePreviewConfirmed:true,projectAExcludesProjectCDepartment:true,directoryKeepsMembership:true})
}

export async function heads(h){
  await physicalHelpers(h)
  const before=await h.api('GET','/workspace'),it=before.units.find(n=>n.name==='ИТ'),gregory=h.credentials.users.d1.id
  const managers=before.users.map(n=>({id:n.id,managerId:n.managerId})).sort((a,b)=>a.id.localeCompare(b.id))
  await openPerson(h,'Вадим Примеров')
  await h.evaluate(`(()=>{window.__phoneHeadsPreviews=[];window.__phoneHeadsOriginal??=window.fetch.bind(window);window.fetch=async(...args)=>{const response=await window.__phoneHeadsOriginal(...args);if(String(args[0]).includes('/heads/preview'))window.__phoneHeadsPreviews.push(await response.clone().json());return response}})()`)
  await h.tapText('Изменить назначения',dialog)
  await h.until(()=>h.evaluate('!!document.querySelector(\'dialog[aria-label="Руководители отделов"][open]\')'),'Heads editor missing')
  const headDialog="document.querySelector('dialog[aria-label=\"Руководители отделов\"]')"
  const clear=`[...${headDialog}.querySelectorAll('button')].find(n=>n.textContent==='Снять назначение'&&n.parentElement.querySelector('p')?.textContent.startsWith('ИТ ·'))`
  async function preview(){await h.tapText('Предварительный просмотр',headDialog);await h.until(()=>h.evaluate(`${headDialog}?.innerText.includes('Будет изменено после подтверждения')`),'Heads preview missing');const plan=await h.evaluate('window.__phoneHeadsPreviews.at(-1)');assert.deepEqual(plan.transfers,[],'Head metadata preview proposed a transfer');assert.ok(plan.people.every(n=>n.managerBefore===n.managerAfter&&JSON.stringify(n.ancestorsBefore)===JSON.stringify(n.ancestorsAfter)&&!n.gainedReportIds.length&&!n.lostReportIds.length),'Head metadata preview changed access/tree');h.report.headPreviews=[...(h.report.headPreviews??[]),{assignments:plan.assignments,transfers:plan.transfers,unchangedPeople:plan.people.length}];await h.evaluate(`${headDialog}.querySelector('.btn-primary').scrollIntoView({block:'center'})`)}
  await h.mark(clear);await preview()
  await h.capture('phone-head-clear-preview-cancel');await h.tapText('Отмена',headDialog)
  await h.until(()=>h.evaluate('!document.querySelector(\'dialog[aria-label="Руководители отделов"][open]\')'),'Heads cancellation did not close')
  assert.equal((await h.api('GET','/workspace')).units.find(n=>n.id===it.id).headUserId,gregory,'Cancelled heads preview wrote metadata')
  await h.tapText('Изменить назначения',dialog);await h.mark(clear);await preview()
  await h.tapText('Подтвердить назначения и переводы',headDialog)
  await h.until(async()=>(await h.api('GET','/workspace')).units.find(n=>n.id===it.id).headUserId===null,'Clearing IT head did not save')
  await h.until(()=>h.evaluate('!document.querySelector(\'dialog[aria-label="Руководители отделов"][open]\')'),'Heads clear did not close')
  await h.tapText('Изменить назначения',dialog)
  // Marketing is still selected; native department choice adds IT with the same person.
  await choice(h,await field(h,'Добавить отдел в это назначение',headDialog),it.id,`${headDialog}.querySelectorAll('.picker').length===2`)
  await preview()
  await h.capture('phone-head-two-departments-confirm')
  await h.tapText('Подтвердить назначения и переводы',headDialog)
  await h.until(async()=>(await h.api('GET','/workspace')).units.filter(n=>n.headUserId===gregory).length===2,'IT head did not return')
  const after=await h.api('GET','/workspace')
  assert.deepEqual(after.users.map(n=>({id:n.id,managerId:n.managerId})).sort((a,b)=>a.id.localeCompare(b.id)),managers,'Head metadata-only change transferred people')
  h.report.checks.push({case:'heads',cancelNoWrite:true,clearConfirmed:true,nativeAddIT:true,addConfirmed:true,twoHeadsRestored:true,managerTreeUnchanged:true})
}

export async function tasks(h){
  await physicalHelpers(h)
  const workspace=await h.api('GET','/workspace'),projectB=workspace.divisions.find(n=>n.name==='Проект Бета'),projectA=workspace.divisions.find(n=>n.name==='Проект Альфа')
  const prior=workspace.tasks.find(task=>task.id===h.report.phoneTaskId)
  if(h.inputMode==='dom'&&prior?.divisionScope==='company'&&prior.responsibleId===h.credentials.users.e3.id){
    h.report.taskAffectedRetest={taskId:prior.id,existingCompanyContext:true,responsibleIsOleg:true,createEditReassignAssertionsPassedBeforePreviousFilterFailure:true}
    await taskFilters(h,prior,projectA,projectB);return
  }
  if(!await h.evaluate('!!document.querySelector(\'[data-help="create.title"] input\')')){await h.navigate();await h.tap('[data-help="nav.create-task"]')}
  await h.until(()=>h.evaluate('!!document.querySelector(\'[data-help="create.title"] input\')'),'Create form missing')
  const title='Телефон — независимое подразделение '+Date.now()
  await h.fill('[data-help="create.title"] input',title)
  if(!['cdp','dom'].includes(h.inputMode))assert.equal((await h.keyboard()).shown,true,'Real keyboard did not open in task title')
  await h.capture('phone-create-task-keyboard');await h.hideKeyboard()
  await pick(h,'[data-help="create.assignees"] .picker-input','Кирилл Макетов');await h.hideKeyboard()
  await choice(h,await field(h,'Подразделение задачи',dialog),projectB.id)
  assert.ok(await h.evaluate(`(()=>{const input=document.querySelector('[data-help="create.due"] input[type="date"]');const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,'2026-12-20');input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));return true})()`))
  await h.tapText('Создать задачу',dialog)
  const created=await h.until(async()=>(await h.api('GET','/workspace')).tasks.find(n=>n.title===title),'Task create UI did not save')
  assert.equal(created.divisionId,projectB.id);assert.equal(created.responsibleId,h.credentials.users.e1.id);h.report.phoneTaskId=created.id
  h.report.taskCreatedProof={id:created.id,divisionId:created.divisionId,responsibleId:created.responsibleId}
  await taskOpen(h,created.id)
  await h.tap('button[aria-label="Изменить: Подразделение задачи"]')
  await choice(h,await field(h,'Подразделение задачи',"document.querySelector('dialog.panel[open]')"),'company')
  await h.tapText('Сохранить',"document.querySelector('dialog.panel[open]')")
  await h.until(async()=>(await h.api('GET','/workspace')).tasks.find(n=>n.id===created.id).divisionScope==='company','Task context edit did not save')
  await h.tap('button[aria-label="Изменить: Ответственный"]')
  await pick(h,'dialog.panel[open] .picker-input','Олег Макетов');await h.hideKeyboard();await h.tapText('Сохранить',"document.querySelector('dialog.panel[open]')")
  const changed=await h.until(async()=>{const task=(await h.api('GET','/workspace')).tasks.find(n=>n.id===created.id);return task.responsibleId===h.credentials.users.e3.id&&task},'Task reassignment did not save')
  assert.equal(changed.divisionScope,'company');assert.equal(changed.divisionId,null)
  h.report.taskEditedProof={id:changed.id,divisionScope:changed.divisionScope,divisionId:changed.divisionId,responsibleId:changed.responsibleId}
  await h.capture('phone-task-context-independent')
  await taskFilters(h,created,projectA,projectB)
}
async function taskFilters(h,created,projectA,projectB){
  const title=created.title
  await h.navigate('/?view=board&mine=all')
  await choice(h,await field(h,'Сотрудники подразделения'),projectA.id,`new URLSearchParams(location.search).get('employeeDivisionId')===${JSON.stringify(projectA.id)}`)
  await choice(h,await field(h,'Подразделение задачи'),projectB.id,`new URLSearchParams(location.search).get('taskDivisionId')===${JSON.stringify(projectB.id)}`)
  await h.until(()=>h.evaluate(`!document.body.innerText.includes(${JSON.stringify(title)})`),'Company task leaked into division-only filter')
  await h.mark(`[...document.querySelectorAll('label.check-row')].find(n=>n.textContent.trim()==='Включить общие')`)
  await h.until(()=>h.evaluate(`document.body.innerText.includes(${JSON.stringify(title)})`),'Opt-in common filter did not include the company task')
  const url=await h.evaluate('location.pathname+location.search')
  assert.ok(url.includes('employeeDivisionId='+projectA.id)&&url.includes('taskDivisionId='+projectB.id)&&url.includes('includeCompany=true'))
  await h.capture('phone-independent-task-filters')
  h.report.checks.push({case:'tasks',created:created.id,contextCreated:'Проект Бета',contextEdited:'company',reassignedContextPreserved:true,inputMode:h.inputMode??'adb',nativeFilters:!['cdp','dom'].includes(h.inputMode),nativeKeyboard:!['cdp','dom'].includes(h.inputMode),dateInput:'fixture DOM setter; native date picker not tested',url})
}

export async function removal(h){
  await physicalHelpers(h)
  const previous=h.report.attempts.findLast(attempt=>attempt.name==='removal')
  if(h.inputMode==='dom'&&previous?.error?.includes('occluded')&&h.report.captureRequests?.some(capture=>capture.name==='phone-foreign-child-refusal')&&h.report.domActions?.at(-1)?.selector==='[data-help="nav.menu"]'){
    const tasks=(await h.api('GET','/workspace')).tasks,candidates=tasks.filter(task=>task.title==='Телефон — чужая подзадача защищена')
    assert.equal(candidates.length,1,'Ambiguous previous foreign-parent fixture')
    const parent=candidates[0],child=tasks.find(task=>task.parentId===parent.id)
    assert.equal(child.authorId,h.credentials.users.e1.id)
    h.report.removalAffectedRetest={foreignParentId:parent.id,foreignChildId:child.id,continuedAfterEarlierDeleteCancelAndForeignGuardAssertions:true}
    await removalIdentity(h,parent.id);return
  }
  const parent=await make(h,'Телефон — завершённая задача для удаления'),child=await make(h,'Телефон — завершённая подзадача',{parentId:parent.id})
  await h.api('POST',`/tasks/${child.id}/transition`,{to:'done'});await h.api('POST',`/tasks/${parent.id}/transition`,{to:'done'})
  await removalOpen(h,parent.id);await h.until(()=>h.evaluate('document.querySelectorAll(".removal-composition li").length===2'),'Closed descendants absent from confirmation')
  await h.capture('phone-done-removal-composition')
  const url=await h.evaluate('location.pathname+location.search')
  if(h.inputMode==='dom')await h.tapText('Оставить задачу',"document.querySelector('dialog[aria-label=\"Удалить задачу навсегда?\"]')")
  else await h.back()
  await h.until(()=>h.evaluate('!document.querySelector(\'dialog[aria-label="Удалить задачу навсегда?"][open]\')'),'Android Back failed to cancel removal sheet')
  assert.ok(await h.evaluate('!!document.querySelector("dialog.panel[open]")'),'Back closed underlying task')
  assert.equal(await h.evaluate('location.pathname+location.search'),url)
  await h.tap('.task-menu summary');await h.tap('.task-menu-items button');await h.until(()=>h.evaluate('document.querySelectorAll(".removal-composition li").length===2'),'Repeated exact preview missing')
  await h.tapText('Удалить навсегда',"document.querySelector('dialog[aria-label=\"Удалить задачу навсегда?\"]')")
  await h.until(async()=>(await h.api('GET','/tasks/'+parent.id,undefined,'o',true)).status===404,'Author removal did not delete done family')
  assert.equal((await h.api('GET','/tasks/'+child.id,undefined,'o',true)).status,404)
  const foreignParent=await make(h,'Телефон — чужая подзадача защищена'),foreignChild=await make(h,'Телефон — подзадача другого автора',{parentId:foreignParent.id},'e1')
  await h.api('POST',`/tasks/${foreignChild.id}/transition`,{to:'done'},'e1')
  await removalOpen(h,foreignParent.id);await h.until(()=>h.evaluate('!!document.querySelector("dialog[open] .error-note")'),'Foreign child refusal missing')
  assert.equal(await h.evaluate('[...document.querySelectorAll("dialog[open] button")].find(n=>n.textContent.trim()==="Удалить навсегда")?.disabled'),true)
  await h.capture('phone-foreign-child-refusal')
  if(h.inputMode==='dom')await h.tapText('Оставить задачу',"document.querySelector('dialog[aria-label=\"Удалить задачу навсегда?\"]')")
  else await h.back()
  assert.equal((await h.api('GET','/tasks/'+foreignParent.id,undefined,'o',true)).status,200)
  assert.equal((await h.api('GET','/tasks/'+foreignChild.id,undefined,'o',true)).status,200)
  h.report.removalProof={parentId:parent.id,childId:child.id,deletedBoth404:true,foreignParentId:foreignParent.id,foreignChildId:foreignChild.id,foreignBoth200:true}
  await removalIdentity(h,foreignParent.id)
}
async function removalIdentity(h,foreignParentId){
  await logout(h);await h.login('e1');await taskOpen(h,foreignParentId)
  assert.equal(await h.evaluate('!!document.querySelector(".task-menu")'),false,'Nonauthor received permanent removal menu')
  await h.capture('phone-nonauthor-no-remove-menu')
  await logout(h);await h.login('o')
  h.report.checks.push({case:'removal',doneParentChildDeleted:true,inputMode:h.inputMode??'adb',confirmationAndroidBackPreservedCardAndUrl:!['cdp','dom'].includes(h.inputMode),ownHistoryBackPreservedCardAndUrl:h.inputMode!=='dom',cancelButtonPreservedCardAndUrl:h.inputMode==='dom',foreignChildRefused:true,nonauthorNoMenu:true})
}

export async function scroll(h){
  await physicalHelpers(h)
  if(!['cdp','dom'].includes(h.inputMode)){await h.assertNativeOrigin();await h.rotate(false)}
  await h.navigate('/?view=board')
  const url=await h.evaluate('location.pathname+location.search')
  const initial=await metrics(h,'.board-scroll');assert.ok(initial.controls.length===2&&initial.controls[0].disabled)
  await h.tap('[data-scroll-control][aria-label="Следующая колонка"]');await h.delay(600)
  const middle=await metrics(h,'.board-scroll');h.report.scrollAttempt={initial,middle,inputMode:h.inputMode??'adb'};await h.capture('phone-board-arrow-geometry')
  assert.ok(initial.controls.every(n=>n.width>=44&&n.height>=44));assert.ok(middle.position>initial.position)
  if(h.inputMode!=='dom')await h.swipe('.board-scroll',1)
  const end=await toEnd(h,'.board-scroll','Следующая колонка');assert.ok(end.controls[1].disabled)
  await h.capture('phone-kanban-end')
  if(h.inputMode!=='dom')await h.swipe('.board-scroll',-1)
  else{await h.tap('[data-scroll-control][aria-label="Предыдущая колонка"]');await h.delay(600)}
  assert.ok((await metrics(h,'.board-scroll')).position<end.position)
  assert.equal(await h.evaluate('location.pathname+location.search'),url)
  await toEnd(h,'.toolbar-chips','Следующие быстрые фильтры');await h.capture('phone-chips-end')
  await h.navigate('/?s=help');const helpUrl=await h.evaluate('location.pathname+location.search')
  await toEnd(h,'.help-topics','Следующие разделы помощи')
  if(h.inputMode!=='dom')await h.swipe('.help-topics',-1)
  assert.equal(await h.evaluate('location.pathname+location.search'),helpUrl);await h.capture('phone-help-topics')
  const created=[]
  try{
    for(let index=0;index<14;index++)created.push(await h.api('POST','/units',{name:'Телефон прокрутка '+String(index+1).padStart(2,'0')}))
    await h.navigate('/?view=board');const menuDepth=await h.evaluate('history.state?.depth??0');await h.tap('[data-help="nav.menu"]')
    if(await h.evaluate('document.querySelector(".sidebar-section-toggle")?.getAttribute("aria-expanded")==="false"'))await h.tap('.sidebar-section-toggle')
    await h.until(()=>h.evaluate('document.querySelectorAll(".sidebar-unit-list button").length===18'),'Live long menu missing')
    const menuUrl=await h.evaluate('location.pathname+location.search')
    await h.tap('[data-scroll-control][aria-label="Прокрутить меню вниз"]')
    assert.ok(await h.evaluate('document.querySelector(".sidebar").classList.contains("is-open")'),'Menu arrow closed drawer')
    if(h.inputMode!=='dom')await h.swipe('.sidebar-scroll',1,'y')
    const last=await toEnd(h,'.sidebar-scroll','Прокрутить меню вниз','y')
    assert.ok(last.controls.every(n=>n.width>=44&&n.height>=44));await h.capture('phone-long-menu-last-action')
    const hasHistoryLayer=await h.evaluate(`(history.state?.depth??0)>${menuDepth}`)
    if(hasHistoryLayer)await h.back()
    else{assert.equal(h.inputMode,'dom','Native drawer did not create Back layer');await h.tap('button[aria-label="Закрыть меню"]')}
    await h.until(()=>h.evaluate('!document.querySelector(".sidebar").classList.contains("is-open")'),'Menu cancellation failed to close drawer')
    assert.equal(await h.evaluate('location.pathname+location.search'),menuUrl)
    await h.tap('[data-help="nav.menu"]');await h.tap('.sidebar-unit-list button:last-child')
    await h.until(()=>h.evaluate('!document.querySelector(".sidebar").classList.contains("is-open")'),'Menu selection did not close drawer')
    assert.equal(await h.evaluate('new URLSearchParams(location.search).get("unit")'),created.at(-1).id)
    let action=null
    if(!['cdp','dom'].includes(h.inputMode)){
      await h.rotate(true);await h.tap('[data-help="nav.menu"]');await toEnd(h,'.sidebar-scroll','Прокрутить меню вниз','y')
      action=await h.evaluate('(()=>{const a=document.querySelector(".sidebar-logout button:last-child").getBoundingClientRect(),b=document.querySelector(".sidebar-scroll").getBoundingClientRect();return {action:{top:a.top,bottom:a.bottom},viewport:{top:b.top,bottom:b.bottom}}})()')
      assert.ok(action.action.top>=action.viewport.top-1&&action.action.bottom<=action.viewport.bottom+1);await h.capture('phone-landscape-last-menu-action')
      await h.back();await h.rotate(false)
    }
    h.report.scroll={initial,middle,end,last,landscape:action,ownHistoryBack:hasHistoryLayer}
  }finally{for(const unit of created)await h.api('DELETE','/units/'+unit.id,{confirmPeople:0})}
  h.report.checks.push({case:'scroll',inputMode:h.inputMode??'adb',arrowsTested:true,swipeTested:h.inputMode!=='dom',nativeADBTapAndSwipe:!['cdp','dom'].includes(h.inputMode),chipsHelp:true,longMenu14:true,androidBackUrlUnchanged:!['cdp','dom'].includes(h.inputMode),ownHistoryBackUrlUnchanged:h.report.scroll.ownHistoryBack,closeButtonUrlUnchanged:!h.report.scroll.ownHistoryBack,lastSelection:true,landscape:!['cdp','dom'].includes(h.inputMode)})
}

export async function filepicker(h){
  await physicalHelpers(h)
  const focus=()=>h.command('shell','dumpsys','window').split('\n').find(line=>/mCurrentFocus=/.test(line))?.match(/u0 ([^}\s]+)/)?.[1]
  const chooser='android/com.android.internal.app.ChooserActivity'
  async function cancelPicker(pickerFocus,before,menuGeometry){
    const fileManager=/^(?:com\.(?:android|google\.android)\.documentsui|com\.android\.fileexplorer)\//.test(pickerFocus)
    assert.ok(fileManager||pickerFocus===chooser,'Unexpected foreground; do not send Back:'+pickerFocus)
    assert.equal(focus(),pickerFocus,'Foreground changed before own picker cancellation')
    h.command('shell','input','keyevent','4');await h.delay(550)
    await h.until(()=>focus()?.startsWith('com.android.chrome/com.google.android.apps.chrome.Main'),'Own picker cancellation did not return Chrome')
    await h.until(()=>h.evaluate('!!document.querySelector("dialog.panel[open]")&&document.visibilityState==="visible"'),'Picker Back unexpectedly closed the task')
    assert.equal(await h.evaluate('location.pathname+location.search'),before)
    assert.equal(await h.evaluate('document.querySelectorAll(".chat-tray-item").length'),0)
    await h.capture('phone-picker-back-task-retained')
    h.report.checks.push({case:'filepicker',nativeChooserOpened:pickerFocus===chooser,fileManagerStageReached:fileManager,inputMode:h.inputMode??'adb',nativeKeyboard:!['cdp','dom'].includes(h.inputMode),pickerFocus,menuGeometry,permissionGranted:false,personalFilesRead:false,filePicked:false,androidBackKeptTaskAndUrl:true})
  }
  const previous=h.report.attempts.some(attempt=>attempt.name==='filepicker'&&attempt.error?.includes(chooser))
  if(focus()===chooser&&previous){
    // Resume only the exact chooser already opened by this same own-target attempt.
    const id=await h.evaluate('new URLSearchParams(location.search).get("task")')
    assert.equal((await h.api('GET','/tasks/'+id)).task.title,'Телефон — отмена выбора вложения')
    await cancelPicker(chooser,await h.evaluate('location.pathname+location.search'),{resumedOwnChooser:true});return
  }
  const task=await make(h,'Телефон — отмена выбора вложения')
  await taskOpen(h,task.id);await h.tap('.chat-input')
  if(!['cdp','dom'].includes(h.inputMode))assert.equal((await h.keyboard()).shown,true)
  await h.capture('phone-task-chat-keyboard')
  await h.tap('.chat-attach');await h.until(()=>h.evaluate('!!document.querySelector(".chat-attach-menu")'),'Android attachment source menu missing')
  const menuGeometry=await h.evaluate('(()=>{const visual=visualViewport;return {keyboardVisibleHeight:visual.height,offsetTop:visual.offsetTop,buttons:[...document.querySelectorAll(".chat-attach-menu button")].map(n=>{const r=n.getBoundingClientRect();return {label:n.textContent.trim(),top:r.top-visual.offsetTop,bottom:r.bottom-visual.offsetTop,width:r.width,height:r.height}})}})()')
  assert.ok(menuGeometry.buttons.length===3&&menuGeometry.buttons.every(n=>n.top>=-1&&n.bottom<=menuGeometry.keyboardVisibleHeight+1&&n.height>=44),'Attachment last action is clipped by visual viewport')
  await h.capture('phone-attachment-source-menu')
  const before=await h.evaluate('location.pathname+location.search')
  await h.tapText('Файл',"document.querySelector('.chat-attach-menu')")
  // Do not capture or inspect personal picker contents. Only the foreground package/activity is observed.
  const pickerFocus=await h.until(()=>{const line=h.command('shell','dumpsys','window').split('\n').find(line=>/mCurrentFocus=/.test(line));const activity=line?.match(/u0 ([^}\s]+)/)?.[1];return activity&&!activity.startsWith('com.android.chrome/com.google.android.apps.chrome.Main')&&activity},'Native picker did not take foreground')
  await cancelPicker(pickerFocus,before,menuGeometry)
}

export async function offline(h){
  await physicalHelpers(h)
  const task=await make(h,'Телефон — удаление без пропущенного offline возврата')
  h.report.offlineTaskId=task.id;h.save()
  await taskOpen(h,task.id)
  const sw=(await h.send('Target.getTargets')).targetInfos.find(n=>n.type==='service_worker'&&n.browserContextId===h.context&&n.url.startsWith(h.origin))
  assert.ok(sw,'Own private service worker missing')
  const info=await(await fetch('http://127.0.0.1:9551/json/version')).json(),socket=new WebSocket(info.webSocketDebuggerUrl),pending=new Map(),requests=new Map(),failures=[]
  let sequence=0,worker
  socket.on('message',bytes=>{const event=JSON.parse(bytes),request=pending.get(event.id);if(request){pending.delete(event.id);clearTimeout(request.timer);event.error?request.reject(Error(event.error.message)):request.resolve(event.result)}else if(event.sessionId===worker){if(event.method==='Network.requestWillBeSent')requests.set(event.params.requestId,new URL(event.params.request.url).pathname);if(event.method==='Network.loadingFailed')failures.push({path:requests.get(event.params.requestId),error:event.params.errorText})}})
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)})
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error('Own worker CDP timeout:'+method))},15000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(worker?{sessionId:worker}:{})}))})
  worker=(await send('Target.attachToTarget',{targetId:sw.targetId,flatten:true})).sessionId
  await send('Network.enable')
  const network={offline:true,latency:0,downloadThroughput:0,uploadThroughput:0}
  try{
    await send('Network.emulateNetworkConditions',network);await h.page('Network.emulateNetworkConditions',network)
    await h.evaluate('window.__ownSockets.forEach(socket=>socket.close());true')
    await h.until(()=>h.evaluate('!!document.querySelector(".pwa-offline[role=status]")'),'Offline banner did not appear')
    const frameStart=h.frames.length
    await erase(h,task.id)
    assert.ok(!h.frames.slice(frameStart).some(frame=>frame.type==='task.removed'),'Own offline socket received removal')
    await h.capture('phone-own-context-offline',{offline:true})
    const online={offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1}
    await send('Network.emulateNetworkConditions',online);await h.page('Network.emulateNetworkConditions',online)
    await h.until(()=>h.evaluate('!document.querySelector("dialog.panel[open]")&&!document.querySelector(".pwa-offline[role=status]")'),'Reconnect retained deleted task or remained offline',45000)
    await h.until(async()=>h.evaluate(`caches.open('tm-api').then(async cache=>{const workspace=await cache.match('/api/workspace'),me=await cache.match('/api/auth/me');if(!workspace||!me)return false;const data=await workspace.json();return Array.isArray(data.users)&&data.users.length>0&&!JSON.stringify(data).includes(${JSON.stringify(task.id)})})`),'Nonempty workspace/identity cache missing or retained deleted task')
    await h.capture('phone-reconnected-removal-gone')
    await send('Network.emulateNetworkConditions',network);await h.page('Network.emulateNetworkConditions',network)
    await h.page('Page.reload')
    await h.until(()=>h.evaluate('!!document.querySelector(".sidebar")&&!!document.querySelector(".pwa-offline[role=status]")'),'Real physical offline reload did not restore App')
    assert.equal(await h.evaluate(`document.body.innerText.includes(${JSON.stringify(task.title)})`),false)
    const cachedResponses=await h.evaluate('Promise.all(["/api/workspace","/api/auth/me"].map(async path=>{const response=await fetch(path);return{path,status:response.status,cached:response.headers.get("x-tm-cached-at")}}))')
    assert.ok(cachedResponses.every(response=>response.status===200&&response.cached),'Offline reload did not use both cached snapshots')
    await h.until(()=>['/api/workspace','/api/auth/me'].every(path=>failures.some(failure=>failure.path===path)),'Own worker network failure not observed for both snapshots')
    h.report.offlineProof={cachedResponses,workerFailures:failures,missedRemovalFrames:0,nonemptyWorkspaceBeforeReload:true}
    await h.capture('phone-offline-reload-no-deleted-task',{offline:true})
    h.report.checks.push({case:'offline',onlyOwnPageAndSW:true,missedRemoval:true,reconnectRemoved:true,offlineFullReload:true,deletedTaskDidNotReturn:true})
  }catch(error){
    const document=await h.evaluate(`(async()=>{const snapshots=await Promise.all(['/api/workspace','/api/auth/me'].map(async path=>{const response=await(await caches.open('tm-api')).match(path);if(!response)return{path,present:false};const data=await response.clone().json();return{path,present:true,status:response.status,cached:response.headers.get('x-tm-cached-at'),users:data.users?.length,tasks:data.tasks?.length,containsDeletedId:JSON.stringify(data).includes(${JSON.stringify(task.id)})}}));return{readyState:document.readyState,timeOrigin:performance.timeOrigin,url:location.origin+location.pathname,sidebar:!!document.querySelector('.sidebar'),login:!!document.querySelector('input[autocomplete="username"]'),navigatorOnline:navigator.onLine,banner:document.querySelector('.pwa-offline[role=status]')?.innerText,offlineBanner:document.body.innerText.includes('Нет связи с сервером'),loading:document.body.innerText.includes('Загрузка'),controller:!!navigator.serviceWorker.controller,snapshots}})()`).catch(diagnostic=>({diagnosticError:diagnostic.message}))
    const cachedResponses=await h.evaluate(`Promise.all(['/api/workspace','/api/auth/me'].map(async path=>{try{const response=await fetch(path);return{path,status:response.status,cached:response.headers.get('x-tm-cached-at')}}catch(error){return{path,error:error.message}}}))`).catch(diagnostic=>({diagnosticError:diagnostic.message}))
    const frame=await h.page('Page.getFrameTree').catch(diagnostic=>({diagnosticError:diagnostic.message}))
    h.report.offlineFailures=[...(h.report.offlineFailures??[]),{at:Date.now(),error:error.message,document,cachedResponses,workerFailures:[...failures],frame:{id:frame.frameTree?.frame.id,loaderId:frame.frameTree?.frame.loaderId,url:frame.frameTree?.frame.url}}];h.save()
    throw error
  }finally{const online={offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1};try{await send('Network.emulateNetworkConditions',online);await h.page('Network.emulateNetworkConditions',online)}finally{socket.close()}}
  await h.navigate()
}

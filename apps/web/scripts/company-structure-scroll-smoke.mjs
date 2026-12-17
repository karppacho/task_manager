// Stage5 only: real candidate App/SW/API, measured controls and trusted browser gestures.
import assert from 'node:assert/strict'

export async function verifyScrollSmoke(h) {
  const { origin, report, credentials, send, evaluate, navigate, capture, trustedClick, fill, until, delay } = h
  report.scroll = { geometry: [], gestures: [], content: [] }
  const api = async (method, path, body) => {
    const response = await fetch(origin + '/api' + path, {
      method,
      headers: { Cookie: 'tm_session=' + credentials.users.o.sessionToken, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.ok(response.ok, `Own scroll fixture API:${method} ${path}:${response.status}`)
    return response.status === 204 ? null : response.json()
  }
  const viewport = async (width, height, mobile = true) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 1 })
    await delay(250)
  }
  const metrics = selector => evaluate(`(() => {
    const node=document.querySelector(${JSON.stringify(selector)});if(!node)return null;
    const y=node.classList.contains('sidebar-scroll');const rect=node.getBoundingClientRect();
    const controls=[...document.querySelectorAll('[data-scroll-control]')].filter(button=>button.getAttribute('aria-controls')===node.id);
    return {pos:y?node.scrollTop:node.scrollLeft,size:y?node.clientHeight:node.clientWidth,extent:y?node.scrollHeight:node.scrollWidth,
      controls:controls.map(button=>({label:button.getAttribute('aria-label'),disabled:button.disabled})),rect:{top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right}};
  })()`)
  const noBodyOverflow = async () => assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1 && document.body.scrollWidth<=innerWidth+1'), 'The page itself overflows sideways')
  const arrow = async label => { await trustedClick(`button[aria-label="${label}"]`); await delay(50) }
  async function bounds(selector, before, after) {
    await until(async () => { const value=await metrics(selector);return value?.controls.length===2 && value.controls[0].disabled===!before && value.controls[1].disabled===!after }, `Wrong measured direction state:${selector}`)
    const value=await metrics(selector)
    report.scroll.geometry.push({selector,...value})
    return value
  }
  async function finishStrip(selector, label) {
    for(let step=0;step<12;step++) {
      const current=await metrics(selector)
      if(current.controls[1].disabled)break
      await arrow(label)
      await until(async()=>{const next=await metrics(selector);return next.pos>current.pos+2 || next.controls[1].disabled},'A strip arrow did not move its viewport')
      await delay(250)
    }
    return bounds(selector,true,false)
  }
  async function touch(selector, xFrom, xTo, vertical = false) {
    const point=await evaluate(`(() => {const node=document.querySelector(${JSON.stringify(selector)});node.scrollIntoView({block:'center'});const box=node.getBoundingClientRect();return {x:Math.max(box.left+20,Math.min(box.right-20,innerWidth/2)),y:Math.max(100,Math.min(box.bottom-25,Math.max(box.top+45,innerHeight/2)))}})()`)
    const start=vertical?{x:point.x,y:xFrom}:{x:xFrom,y:point.y}
    const end=vertical?{x:point.x,y:xTo}:{x:xTo,y:point.y}
    await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]})
    for(let step=1;step<=8;step++) {
      await send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x+(end.x-start.x)*step/8,y:start.y+(end.y-start.y)*step/8}]})
      await delay(20)
    }
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await delay(450)
  }
  async function buttonGeometry() {
    const result=await evaluate(`(() => [...document.querySelectorAll('[data-scroll-control]')].filter(button=>getComputedStyle(button).visibility==='visible').map(button=>{
      const rect=button.getBoundingClientRect();return {label:button.getAttribute('aria-label'),width:rect.width,height:rect.height,left:rect.left,right:rect.right};
    }))()`)
    assert.ok(result.length)
    for(const button of result){assert.ok(button.width>=43.9&&button.height>=43.9,`Small arrow target:${button.label}`);assert.ok(button.left>=-1&&button.right<=await evaluate('innerWidth')+1,`Clipped arrow:${button.label}`)}
    report.scroll.buttonGeometry=result
  }
  const workspace=await api('GET','/workspace')
  const projectA=workspace.divisions.find(item=>item.name==='Проект Альфа').id
  const projectB=workspace.divisions.find(item=>item.name==='Проект Бета').id
  const address=`/?view=board&employeeDivisionId=${projectA}&taskDivisionId=${projectB}&includeCompany=true`
  const taskState=workspace.tasks.map(task=>({id:task.id,status:task.status,divisionScope:task.divisionScope,divisionId:task.divisionId}))
  await viewport(360,740)
  await navigate(address)
  const originalUrl=await evaluate('location.pathname+location.search')
  await bounds('.board-scroll',false,true)
  await buttonGeometry()
  const first=await evaluate('(() => {const row=document.querySelector(".board-scroll");const columns=[...row.querySelectorAll(".board-column")];return {left:columns[0].getBoundingClientRect().left,delta:columns[1].getBoundingClientRect().left-columns[0].getBoundingClientRect().left,end:row.scrollWidth-row.clientWidth}})()')
  await capture('stage5-mobile-board-start')
  await arrow('Следующая колонка')
  await until(async()=>Math.abs((await metrics('.board-scroll')).pos-Math.min(first.delta,first.end))<=2,'Board did not align to the actual next column')
  const aligned=await evaluate('document.querySelectorAll(".board-column")[1].getBoundingClientRect().left')
  assert.ok(Math.abs(aligned-first.left)<=2,'Next column did not align with the original first column')
  await bounds('.board-scroll',true,true)
  await capture('stage5-mobile-board-middle')
  await arrow('Следующая колонка')
  await bounds('.board-scroll',true,false)
  await capture('stage5-mobile-board-end')
  await arrow('Предыдущая колонка')
  await bounds('.board-scroll',true,true)
  await evaluate('document.querySelector(".board-scroll").scrollTo({left:0,behavior:"instant"})')
  await touch('.board-scroll',310,90)
  const swiped=await metrics('.board-scroll')
  assert.ok(swiped.pos>20,'A native horizontal swipe did not scroll the board')
  await touch('.board-scroll',18,240)
  const backSwipe=await metrics('.board-scroll')
  assert.ok(backSwipe.pos<swiped.pos-2,'Native back swipe did not scroll toward the first column')
  assert.equal(await evaluate('document.querySelector(".sidebar").classList.contains("is-open")'),false,'A scrolled board edge swipe opened the menu')
  report.scroll.gestures.push({kind:'board native forward/back',before:swiped.pos,after:backSwipe.pos,menuClosed:true})
  assert.equal(await evaluate('location.pathname+location.search'),originalUrl,'Board scrolling changed filters or URL')

  await bounds('.toolbar-chips',false,true)
  await finishStrip('.toolbar-chips','Следующие быстрые фильтры')
  await capture('stage5-mobile-chips-end')
  assert.equal(await evaluate('location.pathname+location.search'),originalUrl,'Scrolling quick filters selected one')
  await evaluate('window.__stage5ScrollCalls=[];window.__stage5ScrollTo=Element.prototype.scrollTo;Element.prototype.scrollTo=function(options){window.__stage5ScrollCalls.push({id:this.id,behavior:options.behavior});return window.__stage5ScrollTo.call(this,options)}')
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]})
  await arrow('Предыдущие быстрые фильтры')
  assert.equal(await evaluate('window.__stage5ScrollCalls.at(-1).behavior'),'auto')
  await evaluate('Element.prototype.scrollTo=window.__stage5ScrollTo')
  report.checks.push('Board actual-column geometry, all boundaries, native forward/back swipe, unchanged URL; chips reach end; reduced-motion uses auto')

  await viewport(1440,1000,false)
  await until(async()=>!(await metrics('.board-scroll')).controls.length,'Board arrows remained when desktop columns fit')
  assert.equal((await metrics('.toolbar-chips')).controls.length,0)
  await capture('stage5-desktop-board-no-overflow')
  await noBodyOverflow()

  await viewport(390,844)
  await navigate('/?s=help')
  await bounds('.help-topics',false,true)
  const helpUrl=await evaluate('location.pathname+location.search')
  await finishStrip('.help-topics','Следующие разделы помощи')
  assert.equal(await evaluate('location.pathname+location.search'),helpUrl,'Scrolling help topics selected a topic')
  await capture('stage5-mobile-help-end')
  await fill('input[aria-label="Поиск по вопросам"]','подразделение')
  await until(()=>evaluate('!document.querySelector(".help-topic-strip")'),'Help search left orphaned scroll controls')
  await fill('input[aria-label="Поиск по вопросам"]','')
  await until(()=>evaluate('!!document.querySelector(".help-topics")'),'Help topics did not remount')
  await viewport(1920,1000,false)
  await until(async()=>!(await metrics('.help-topics')).controls.length,'Help arrows remained when topics fit')
  report.checks.push('Existing HelpList topics reach end without selection, controls track conditional content/remount and disappear on wide viewport')

  await verifyMenu()
  assert.deepEqual((await api('GET','/workspace')).tasks.map(task=>({id:task.id,status:task.status,divisionScope:task.divisionScope,divisionId:task.divisionId})),taskState,'Scroll affordances changed task state')
  await noBodyOverflow()

  async function verifyMenu() {
    await viewport(360,1400)
    await navigate(address)
    await trustedClick('[data-help="nav.menu"]')
    if(await evaluate('document.querySelector(".sidebar-section-toggle").getAttribute("aria-expanded")==="false"'))await trustedClick('.sidebar-section-toggle')
    const base=await metrics('.sidebar-scroll')
    const padding=await evaluate('(()=>{const style=getComputedStyle(document.querySelector(".sidebar"));return parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)})()')
    const tall=Math.ceil(base.extent+padding+80)
    await viewport(360,tall)
    await until(async()=>!(await metrics('.sidebar-scroll')).controls.length,'Short initial menu should fit')
    const created=[]
    try {
      for(let index=1;index<=14;index++)created.push(await api('POST','/units',{name:`Проверка прокрутки ${String(index).padStart(2,'0')}`}))
      await until(()=>evaluate('document.querySelectorAll(".sidebar-unit-list button").length===18'),'Live menu did not receive added departments')
      await bounds('.sidebar-scroll',false,true)
      report.scroll.content.push({kind:'actual unit additions',viewportHeight:tall,before:base.extent,after:(await metrics('.sidebar-scroll')).extent})
      await viewport(360,640)
      await bounds('.sidebar-scroll',false,true)
      const menuUrl=await evaluate('location.pathname+location.search')
      await arrow('Прокрутить меню вниз')
      await bounds('.sidebar-scroll',true,true)
      assert.ok(await evaluate('document.querySelector(".sidebar").classList.contains("is-open")'),'Menu arrow closed the menu')
      assert.equal(await evaluate('location.pathname+location.search'),menuUrl)
      const region=await metrics('.sidebar-scroll')
      await touch('.sidebar-scroll',Math.min(region.rect.bottom-20,region.rect.top+200),region.rect.top+35,true)
      assert.ok((await metrics('.sidebar-scroll')).pos>region.pos,'Native vertical menu swipe did not scroll')
      await finishStrip('.sidebar-scroll','Прокрутить меню вниз')
      await buttonGeometry()
      const layout=await evaluate('(()=>{const nav=document.querySelector(".sidebar"),scroll=nav.querySelector(".sidebar-scroll"),controls=nav.querySelector(".scroll-arrows");const a=controls.getBoundingClientRect(),b=scroll.getBoundingClientRect();return {controlsBottom:a.bottom,contentTop:b.top}})()')
      assert.ok(layout.controlsBottom<=layout.contentTop+1,'Menu arrows overlap the content viewport')
      await capture('stage5-mobile-menu-end')
      await trustedClick('.sidebar-unit-list button:last-child')
      await until(()=>evaluate('!document.querySelector(".sidebar").classList.contains("is-open")'),'A normal menu selection failed to close the drawer')
      assert.equal(await evaluate('new URLSearchParams(location.search).get("unit")'),created.at(-1).id)
      await trustedClick('[data-help="nav.menu"]')
      await viewport(360,tall)
      for(const unit of created)await api('DELETE',`/units/${unit.id}`,{confirmPeople:0})
      created.length=0
      await until(()=>evaluate('document.querySelectorAll(".sidebar-unit-list button").length===4'),'Removed fixture departments remain in the live menu')
      await until(async()=>!(await metrics('.sidebar-scroll')).controls.length,'Arrows sustained overflow after content shrank')
      report.scroll.content.push({kind:'actual unit removals',viewportHeight:tall,after:(await metrics('.sidebar-scroll')).extent,controls:0})
      await boundaryProbe()
      await viewport(740,360)
      await until(async()=>(await metrics('.sidebar-scroll')).controls.length===2,'Landscape menu did not expose its overflow')
      await finishStrip('.sidebar-scroll','Прокрутить меню вниз')
      const last=await evaluate('(()=>{const scroll=document.querySelector(".sidebar-scroll").getBoundingClientRect(),last=document.querySelector(".sidebar-logout button:last-child").getBoundingClientRect();return {top:last.top,bottom:last.bottom,viewportTop:scroll.top,viewportBottom:scroll.bottom}})()')
      assert.ok(last.top>=last.viewportTop-1&&last.bottom<=last.viewportBottom+1,'The final menu action is not reachable in landscape')
      await capture('stage5-landscape-menu-last-action')
      await noBodyOverflow()
      await trustedClick('[data-help="nav.tasks"]')
      await until(()=>evaluate('!document.querySelector(".sidebar").classList.contains("is-open")'),'Ordinary menu section selection did not close')
      await viewport(360,740)
      await trustedClick('[data-help="nav.menu"]')
      await until(()=>evaluate('document.querySelector(".sidebar").classList.contains("is-open") && history.state?.depth>0'),'Trusted menu open did not create its history layer')
      const beforeBack=await evaluate('location.pathname+location.search')
      await evaluate('history.back()')
      await until(()=>evaluate('!document.querySelector(".sidebar").classList.contains("is-open")'),'Back failed to close the menu')
      const afterBack=await evaluate('location.pathname+location.search')
      assert.equal(afterBack,beforeBack,'Closing the menu with Back changed the underlying route')
      report.scroll.menuBack={before:beforeBack,after:afterBack,closed:true}
      report.checks.push('Sidebar actual content growth/shrink, native swipe, start/middle/end, arrows keep menu open, last department/landscape last action reachable, selection and Back close menu')
    } finally {
      for(const unit of created)await api('DELETE',`/units/${unit.id}`,{confirmPeople:0})
    }
  }

  async function boundaryProbe() {
    await evaluate('window.__stage5NavStyle=document.querySelector(".sidebar").getAttribute("style")')
    const extent=(await metrics('.sidebar-scroll')).extent
    const padding=await evaluate('(()=>{const style=getComputedStyle(document.querySelector(".sidebar"));return parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)})()')
    await viewport(360,Math.ceil(extent+padding+80))
    for(const pixels of [3,1,3,1]) {
      await evaluate(`(()=>{const nav=document.querySelector('.sidebar');nav.style.bottom='auto';nav.style.height=${JSON.stringify(extent+padding-pixels+'px')}})()`)
      await until(async()=>((await metrics('.sidebar-scroll')).controls.length===2)===(pixels>2),'Near-boundary menu state did not settle')
      const first=await metrics('.sidebar-scroll')
      await delay(500)
      assert.equal((await metrics('.sidebar-scroll')).controls.length,first.controls.length,'Menu controls oscillated near the boundary')
      report.scroll.content.push({kind:'controlled boundary probe',overflowPixels:pixels,controls:first.controls.length,size:first.size,extent:first.extent})
    }
    await evaluate('(()=>{const nav=document.querySelector(".sidebar");if(window.__stage5NavStyle===null)nav.removeAttribute("style");else nav.setAttribute("style",window.__stage5NavStyle)})()')
    report.checks.push('Real sidebar geometry at3px overflow and1px epsilon repeatedly settles without control oscillation')
  }
}

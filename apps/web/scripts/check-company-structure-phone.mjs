// Physical Android QA only. The shared phone Chrome/default contexts are never closed or cleared.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..')
const audit=process.env.COMPANY_AUDIT_DIR
assert.ok(audit&&isAbsolute(audit)&&basename(audit)==='company-structure-phone')
assert.equal(resolve(audit),resolve(root,'../task-qa/company-structure-phone'))
assert.equal(basename(root),'tm-company-structure')
assert.equal(execFileSync('git',['branch','--show-current'],{cwd:root,encoding:'utf8'}).trim(),'test/company-structure')
assert.ok(existsSync(join(audit,'web/index.html')),'Build only into the phone audit/web first')
const databaseUrl=new URL(process.env.TEST_DATABASE_URL??'')
assert.equal(databaseUrl.hostname,'127.0.0.1');assert.equal(databaseUrl.port,'5433')
const serial=process.env.COMPANY_PHONE_SERIAL
assert.match(serial ?? '', /^[a-zA-Z0-9_.-]+$/, 'Set COMPANY_PHONE_SERIAL')
assert.ok(process.env.COMPANY_PHONE_MODEL, 'Set COMPANY_PHONE_MODEL')
const origin='http://127.0.0.1:3550',cdpPort=9551
const adb=join(process.env.LOCALAPPDATA,'Android/Sdk/platform-tools/adb.exe')
const command=(...args)=>execFileSync(adb,['-s',serial,...args],{encoding:'utf8',windowsHide:true}).trim()
const delay=(ms=150)=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(read,label,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){const value=await read();if(value)return value;await delay()}throw Error(label)}
const hash=value=>createHash('sha256').update(value).digest('hex')
const free=port=>new Promise(resolve=>{const server=createServer();server.once('error',()=>resolve(false));server.listen(port,'127.0.0.1',()=>server.close(()=>resolve(true)))})
const report={head:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),serial,origin,cdpPort,captures:[],checks:[],attempts:[],runtimeErrors:[],websockets:[],createdMappings:[]}
const inputMode=process.env.COMPANY_PHONE_INPUT??'adb'
assert.ok(['adb','cdp','dom'].includes(inputMode),'Explicit physical input mode must be adb, cdp or dom')
report.inputMode=inputMode
report.initialInputMode=inputMode
const requiredCases=inputMode!=='adb'?['login','opener','tasks','removal','scroll','filepicker']:['login','opener','structure','heads','tasks','removal','scroll','filepicker','offline']
const save=()=>writeFileSync(join(audit,'phone-report.json'),JSON.stringify(report,null,2)+'\n')
const initial={state:command('get-state'),model:command('shell','getprop','ro.product.model'),android:command('shell','getprop','ro.build.version.release'),
  forward:execFileSync(adb,['forward','--list'],{encoding:'utf8',windowsHide:true}).trim(),reverse:command('reverse','--list'),
  accelerometer:command('shell','settings','get','system','accelerometer_rotation'),rotation:command('shell','settings','get','system','user_rotation'),
  lock:command('shell','dumpsys','window','policy').split('\n').filter(line=>/showing=|secure=|screenState=/.test(line)).map(line=>line.trim()),
  focus:command('shell','dumpsys','window').split('\n').filter(line=>/mCurrentFocus=/.test(line)).map(line=>line.trim())}
assert.equal(initial.state,'device');assert.equal(initial.model,process.env.COMPANY_PHONE_MODEL)
assert.ok(initial.lock.some(line=>line==='secure=false')&&initial.lock.some(line=>line==='showing=false'),'Phone locked; request owner unlock without asking for PIN')
assert.ok(initial.focus.some(line=>line.includes('com.android.chrome/')),'Chrome must already be foreground; no default tab navigation')
assert.ok(!initial.forward.includes('tcp:9551')&&!initial.reverse.includes('tcp:3550'),'Do not replace existing mappings')
assert.ok(await free(3550)&&await free(9551),'Own ports unavailable')
report.initial=initial;save();mkdirSync(join(audit,'screenshots'),{recursive:true})
let server,socket,context,target,session,credentials,ready,orientationChanged=false,sequence=0
const pending=new Map(),workerSessions=new Set(),requests=[],frames=[]
function send(method,params={},sessionId){return new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout:'+method))},20000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}))})}
const page=(method,params={})=>send(method,params,session)
async function evaluate(expression){const result=await page('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:false});if(result.exceptionDetails)throw Error('Own page evaluation: '+(result.exceptionDetails.exception?.description??result.exceptionDetails.text));return result.result.value}
async function navigate(path='/'){await page('Page.navigate',{url:origin+path});await until(()=>evaluate('document.readyState==="complete"&&!!document.querySelector(".sidebar")'),'Own App missing');await until(()=>evaluate('!document.body.innerText.includes("Нет связи с сервером")'),'Own App remains offline');await delay(400)}
async function back(){command('shell','input','keyevent','4');await delay(550)}
async function keyboard(){return {shown:/mInputShown=true/.test(command('shell','dumpsys','input_method')),visual:await evaluate('({height:innerHeight,visual:visualViewport.height,offsetTop:visualViewport.offsetTop,focused:document.activeElement?.tagName})')}}
async function hideKeyboard(){if((await keyboard()).shown)await back()}
async function api(method,path,body,who='o',allowFailure=false){const response=await fetch(origin+'/api'+path,{method,headers:{Cookie:'tm_session='+credentials.users[who].sessionToken,Origin:origin,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});const value=response.status===204?null:await response.json();if(!allowFailure)assert.ok(response.ok,'Own fixture API:'+method+' '+path+':'+response.status);return allowFailure?{status:response.status,value}:value}
async function rotate(landscape){orientationChanged=true;command('shell','settings','put','system','accelerometer_rotation','0');command('shell','settings','put','system','user_rotation',landscape?'1':'0');await until(()=>evaluate(landscape?'innerWidth>innerHeight':'innerWidth<innerHeight'),'Physical orientation did not change');await delay(500)}
async function waitExit(child){if(!child||child.exitCode!==null||child.signalCode!==null)return;await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Own server did not exit:'+child.pid)),30000);child.once('exit',()=>{clearTimeout(timer);resolve()})})}
async function cleanup(){const errors=[];try{if(socket?.readyState===WebSocket.OPEN){for(const worker of workerSessions){try{await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1},worker)}catch{}}if(session)try{await page('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1})}catch{}if(context)await send('Target.disposeBrowserContext',{browserContextId:context});const targets=(await send('Target.getTargets')).targetInfos;const contexts=(await send('Target.getBrowserContexts')).browserContextIds;report.cleanupTargets={ownContextGone:!targets.some(t=>t.browserContextId===context)&&!contexts.includes(context),initialContextsPreserved:report.initialContexts.every(id=>contexts.includes(id)),initialTargets:report.initialTargets.map(t=>({id:t.id,preserved:targets.some(n=>n.targetId===t.id&&hash(n.url)===t.urlHash)}))};assert.equal(report.cleanupTargets.ownContextGone,true);assert.equal(report.cleanupTargets.initialContextsPreserved,true);assert.ok(report.cleanupTargets.initialTargets.every(t=>t.preserved))}}catch(error){errors.push(error.message)}finally{socket?.close()}
  try{if(orientationChanged){command('shell','settings','put','system','user_rotation',initial.rotation);command('shell','settings','put','system','accelerometer_rotation',initial.accelerometer)}}catch(error){errors.push(error.message)}
  for(const mapping of [...report.createdMappings].reverse())try{mapping.kind==='forward'?command('forward','--remove','tcp:9551'):command('reverse','--remove','tcp:3550')}catch(error){errors.push(error.message)}
  try{if(server?.connected)server.send({type:'shutdown'});await waitExit(server)}catch(error){errors.push(error.message)}
  report.cleanup={errors,forward:execFileSync(adb,['forward','--list'],{encoding:'utf8',windowsHide:true}).trim(),reverse:command('reverse','--list'),rotation:command('shell','settings','get','system','user_rotation'),accelerometer:command('shell','settings','get','system','accelerometer_rotation'),portsFree:{3550:await free(3550),9551:await free(9551)},serverExitCode:server?.exitCode};try{assert.equal(report.cleanup.forward,initial.forward);assert.equal(report.cleanup.reverse,initial.reverse);assert.equal(report.cleanup.rotation,initial.rotation);assert.equal(report.cleanup.accelerometer,initial.accelerometer);assert.ok(Object.values(report.cleanup.portsFree).every(Boolean));if(server)assert.equal(server.exitCode,0)}catch(error){errors.push(error.message)}
  if(errors.length)process.exitCode=1
  const latest=Object.fromEntries(requiredCases.map(name=>[name,report.attempts.findLast(attempt=>attempt.name===name)??null]))
  const missing=requiredCases.filter(name=>!latest[name])
  const failed=requiredCases.filter(name=>latest[name]&&!latest[name].success)
  const initialFailures=report.attempts.filter(attempt=>!attempt.success)
  report.assessment={required:requiredCases,latest,missing,failed,initialFailures,fixedRetests:initialFailures.filter(attempt=>latest[attempt.name]?.success)}
  report.success=!report.fatalError&&!errors.length&&!report.runtimeErrors.length&&!missing.length&&!failed.length
  save()
  writeFileSync(join(audit,'phone-report-'+Date.now()+'.json'),JSON.stringify(report,null,2)+'\n')

}
try{
  const runtimeEnv=Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]))
  ready=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Own launcher readiness timed out')),60000);server=spawn(process.execPath,['--import','tsx',join(root,'apps/server/src/test/company-structure-local.ts')],{cwd:root,windowsHide:true,stdio:['ignore','ignore','pipe','ipc'],env:{...runtimeEnv,TEST_DATABASE_URL:databaseUrl.toString(),COMPANY_AUDIT_DIR:audit,COMPANY_SERVER_PORT:'3550',COMPANY_CHECK_STAGE:'4'}});server.on('message',message=>{if(message.type==='ready'){clearTimeout(timer);resolve(message)}});server.once('error',error=>{clearTimeout(timer);reject(error)});server.once('exit',code=>{clearTimeout(timer);reject(Error('Own launcher exited:'+code))});server.stderr.on('data',bytes=>writeFileSync(join(audit,'server-stderr.log'),bytes,{flag:'a'}))})
  report.server={pid:ready.pid,database:ready.database,schedule:ready.schedule,telegram:ready.telegram,push:ready.push,s3:ready.s3,storage:ready.storage};credentials=JSON.parse(readFileSync(ready.credentialsPath,'utf8'));save()
  command('reverse','tcp:3550','tcp:3550');report.createdMappings.push({kind:'reverse',local:'tcp:3550',remote:'tcp:3550'});save()
  command('forward','tcp:9551','localabstract:chrome_devtools_remote');report.createdMappings.push({kind:'forward',local:'tcp:9551',remote:'localabstract:chrome_devtools_remote'});save()
  const info=await(await fetch('http://127.0.0.1:9551/json/version')).json();report.browser=info.Browser
  socket=new WebSocket(info.webSocketDebuggerUrl)
  socket.on('message',bytes=>{const event=JSON.parse(bytes),request=pending.get(event.id);if(request){pending.delete(event.id);clearTimeout(request.timer);event.error?request.reject(Error(event.error.message)):request.resolve(event.result)}else if(event.method){if(event.sessionId===session){if(event.method==='Runtime.exceptionThrown')report.runtimeErrors.push(event.params.exceptionDetails.text);if(event.method==='Network.requestWillBeSent'&&event.params.request.url.startsWith(origin+'/api/'))requests.push({method:event.params.request.method,path:new URL(event.params.request.url).pathname});if(event.method==='Network.webSocketHandshakeResponseReceived')report.websockets.push({status:event.params.response.status,id:event.params.requestId});if(event.method==='Network.webSocketFrameReceived'){try{frames.push(JSON.parse(event.params.response.payloadData))}catch{}}}}})
  socket.on('close',()=>{for(const request of pending.values()){clearTimeout(request.timer);request.reject(Error('Own CDP disconnected'))}pending.clear()})
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)})
  report.initialTargets=(await send('Target.getTargets')).targetInfos.filter(t=>t.type==='page').map(t=>({id:t.targetId,type:t.type,urlHash:hash(t.url)}))
  report.initialContexts=(await send('Target.getBrowserContexts')).browserContextIds
  context=(await send('Target.createBrowserContext',{disposeOnDetach:true})).browserContextId
  target=(await send('Target.createTarget',{url:'about:blank',browserContextId:context})).targetId
  session=(await send('Target.attachToTarget',{targetId:target,flatten:true})).sessionId
  report.owned={context,target,session};save()
  await page('Page.enable');await page('Runtime.enable');await page('Network.enable')
  await page('Page.addScriptToEvaluateOnNewDocument',{source:'window.__ownSockets=[];const NativeWebSocket=window.WebSocket;window.WebSocket=class extends NativeWebSocket{constructor(...args){super(...args);window.__ownSockets.push(this)}};'})
  await send('Target.activateTarget',{targetId:target});await page('Page.bringToFront')
  const h={root,audit,report,inputMode,origin,credentials,ready,send,page,evaluate,navigate,back,keyboard,hideKeyboard,api,rotate,until,delay,command,save,workerSessions,requests,frames,context,target,session,
    nativeScreenshot:()=>execFileSync(adb,['-s',serial,'exec-out','screencap','-p'],{encoding:null,windowsHide:true,maxBuffer:12000000})}
  console.log(JSON.stringify({ready:true,device:initial.model,database:ready.database,commands:[...requiredCases,'finish']}))
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity})
  for await(const line of lines){
    const name=line.trim()
    if(!name)continue
    if(name==='finish')break
    assert.ok(requiredCases.includes(name),'Unknown phone QA command')
    const started=Date.now()
    try{
      const cases=await import('./company-structure-phone-cases.mjs?run='+Date.now())
      await cases.initialize(h)
      await cases[name](h)
      report.attempts.push({name,inputMode:h.inputMode??inputMode,success:true,started,ended:Date.now()})
      console.log(JSON.stringify({name,success:true}))
    }catch(error){
      report.attempts.push({name,inputMode:h.inputMode??inputMode,success:false,started,ended:Date.now(),error:error.message})
      console.log(JSON.stringify({name,success:false,error:error.message}))
      writeFileSync(join(audit,'last-failure.txt'),error.stack??error.message)
    }
    save()
  }
  lines.close();process.stdin.pause()
}catch(error){report.fatalError=error.message;process.exitCode=1}
finally{await cleanup();console.log(JSON.stringify({finished:true,report:join(audit,'phone-report.json'),cleanupErrors:report.cleanup.errors}))}

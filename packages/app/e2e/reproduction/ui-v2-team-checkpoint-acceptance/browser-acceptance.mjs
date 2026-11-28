import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir,readFile,writeFile,cp } from "node:fs/promises"
import { dirname,resolve,join,relative,extname } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { chromium,expect } from "@playwright/test"
import config from "./vite.config.mjs"

for(const name of Object.keys(process.env))if(/^(?:VITE_|ARFORGE_|OPENCODE_|OPENAI_|ANTHROPIC_|AWS_|AZURE_|GOOGLE_|GEMINI_|DEEPSEEK_|PW_|PLAYWRIGHT_)/i.test(name)||/(?:PASSWORD|SECRET|TOKEN|API_KEY)/i.test(name)||/^(?:NODE_OPTIONS|NODE_PATH|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(name))delete process.env[name]
const root=dirname(fileURLToPath(import.meta.url)),origin="http://127.0.0.1:4345",production=resolve(root,"results/production")
const args=process.argv.slice(2),reuse=args.includes("--reuse-build"),grep=args.includes("--grep")?new RegExp(args[args.indexOf("--grep")+1]):undefined
const id="before-"+new Date().toISOString().replaceAll(/[:.]/g,"-"),out=resolve(root,"results",id)
await mkdir(out,{recursive:true})
const report={id,pid:process.pid,origin,startedAt:new Date().toISOString(),build:"pending",status:"running",cases:[],findings:[],staticViolations:[],boundaries:["All business requests use legal in-memory protocol data; no real Team, message send, checkpoint or rewind","Actual SessionSettingsPanels, ServerSDKProvider and OperationsApi adapter","Provided sync accessor performs real adapter GET and validates exact sessionID plus force:true; full application SyncProvider is outside this harness","No Task, Goal, Feedback, Extension, native, installer, stress or visual redesign acceptance"]}
const save=()=>writeFile(join(out,"report.json"),JSON.stringify(report,null,2))
await save()
console.log(JSON.stringify({checkpoint:"started",pid:process.pid,report:join(out,"report.json"),grep:grep?.source??"all"}))
let server,browser
const mime={".html":"text/html",".js":"text/javascript",".css":"text/css",".json":"application/json",".svg":"image/svg+xml",".woff2":"font/woff2",".woff":"font/woff",".ttf":"font/ttf"}
const snapshot=page=>page.evaluate(()=>window.__teamCheckpoint.snapshot())
const action=(page,method,args=[])=>page.evaluate(({method,args})=>window.__teamCheckpoint[method](...args),{method,args})
const team=page=>page.getByTestId("session-team-control")
const checkpoints=page=>page.locator('section[aria-labelledby="operations-checkpoint-title"]')
const body=page=>page.getByTestId("session-operations")
const calls=(s,action)=>s.calls.filter(call=>call.action===action)
const writes=s=>s.calls.filter(call=>!["GET","HEAD"].includes(call.method))
const settled=page=>expect(body(page)).toHaveAttribute("aria-busy","false")
const member=(page,name)=>team(page).locator("article").filter({has:page.getByText(name,{exact:true})})
const retry=(page,section)=>page.locator('[data-section="'+section+'"]').getByRole("button",{name:/retry/i})
const refreshAll=page=>page.locator(".session-settings-context-actions").getByRole("button")
const teamRefresh=page=>team(page).getByRole("button",{name:"Refresh",exact:true})
const checkpointRow=page=>checkpoints(page).locator("article").filter({has:page.getByText("Before change",{exact:true})})
async function createTeam(page,name="Review team"){
 await team(page).getByRole("textbox",{name:"Team name (required)",exact:true}).fill(name)
 await team(page).getByRole("textbox",{name:"Collaboration goal",exact:true}).fill("Review the isolated fixture")
 await team(page).getByRole("button",{name:"Create collaboration team",exact:true}).click()
 await settled(page);await expect(team(page).getByText(name,{exact:true})).toBeVisible()
}
async function chooseRole(page,role="reviewer"){
 await team(page).locator("label").filter({hasText:"Subagent configuration"}).locator("[data-component=select-v2]").click()
 await page.getByRole("option",{name:role,exact:true}).click()
}
async function addMember(page,name="alice",role="reviewer"){
 await team(page).getByRole("textbox",{name:"Member name",exact:true}).fill(name);await chooseRole(page,role)
 await team(page).getByRole("button",{name:"Add member",exact:true}).click();await settled(page)
 await expect(member(page,name)).toBeVisible()
}
async function confirmed(page,control,locator,accept){
 const before=(await snapshot(page)).calls.length;control.answer=accept;const count=control.records.length
 await locator.click();await expect.poll(()=>control.records.length).toBe(count+1);control.answer=undefined
 assert.equal(control.records.at(-1).type,"confirm")
 if(!accept)assert.equal((await snapshot(page)).calls.length,before)
}
async function pending(page,name){await expect.poll(async()=>calls({calls:(await snapshot(page)).pending},name).length).toBe(1)}
async function preview(page){
 await checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true}).click()
 await expect(page.getByTestId("rewind-preview")).toBeVisible();await settled(page)
}
const applyButton=page=>page.getByTestId("rewind-preview").getByRole("button",{name:/^Confirm conversation Rewind/})
function finding(result,title,proof){
 const item={severity:"P2",case:result.name,title,...proof};report.findings.push(item)
 console.log("PRODUCT CHECKPOINT "+JSON.stringify(item))
}
async function run(name,tab,fn){
 const result={name,status:"running",phase:"setup",startedAt:new Date().toISOString(),pageErrors:[],network:[],dialogs:[]};report.cases.push(result);await save()
 const context=await browser.newContext({viewport:{width:1440,height:1100},locale:"en-US",serviceWorkers:"block"})
 await context.route("**/*",route=>{const request=route.request(),u=new URL(request.url());if(u.origin!==origin||!["GET","HEAD"].includes(request.method())||/^\/(?:api|experimental)\//.test(u.pathname)){result.network.push(request.method()+" "+u.origin+u.pathname);return route.abort()}return route.continue()})
 await context.routeWebSocket("**/*",socket=>{result.network.push("WebSocket "+socket.url());socket.close()})
 const page=await context.newPage();page.setDefaultTimeout(7000);page.on("pageerror",error=>result.pageErrors.push(error.stack??error.message))
 const control={answer:undefined,records:result.dialogs};page.on("dialog",async dialog=>{result.dialogs.push({type:dialog.type(),message:dialog.message(),answer:control.answer});if(control.answer===true)await dialog.accept();else await dialog.dismiss()})
 await context.tracing.start({screenshots:true,snapshots:true,sources:false})
 try{
  const start=performance.now();await page.goto(origin,{waitUntil:"domcontentloaded"})
  await expect(team(page)).toBeVisible();await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeEnabled();await settled(page)
  if(tab==="checkpoint"){await page.getByRole("tab",{name:"Checkpoints",exact:true}).click();await expect(checkpoints(page)).toBeVisible()}
  result.readyMs=performance.now()-start
  const startState=await snapshot(page);assert.deepEqual(startState.violations,[]);assert.equal(writes(startState).length,0)
  result.phase="product";result.proof=await fn(page,control,result)
  result.application=await snapshot(page);assert.deepEqual(result.application.violations,[]);assert.deepEqual(result.application.nativeAttempts,[]);assert.deepEqual(result.pageErrors,[]);assert.deepEqual(result.network,[])
  result.status="passed"
 }catch(error){result.status="failed";result.error=error.stack??String(error);result.application=await snapshot(page).catch(()=>undefined);result.body=await page.locator("body").innerText().catch(()=>"")}
 finally{result.finishedAt=new Date().toISOString();await page.screenshot({path:join(out,name+".png"),fullPage:true}).catch(()=>{});await context.tracing.stop({path:join(out,name+".zip")}).catch(()=>{});await context.close();await save();console.log(JSON.stringify({name,status:result.status,phase:result.phase,error:result.error?.slice(0,900)}))}
}
const cases=[
 ["00-team-production-baseline","team",async page=>{const s=await snapshot(page);assert.equal(writes(s).length,0);await expect(team(page).getByRole("button",{name:"Create collaboration team",exact:true})).toBeDisabled();return {source:s.state.source,sessionID:s.state.sessionID,reads:s.calls.length}}],
 ["01-checkpoint-production-baseline","checkpoint",async page=>{const s=await snapshot(page);assert.equal(writes(s).length,0);await expect(checkpoints(page).getByRole("textbox",{name:"Checkpoint label",exact:true})).toBeEnabled();await expect(checkpoints(page).getByRole("button",{name:"Preview Rewind",exact:true})).toBeEnabled();return {source:s.state.source,sessionID:s.state.sessionID,checkpoint:s.session.checkpoints[0]}}],
 ["02-team-create-member-exact-owner","team",async page=>{
  await createTeam(page);await addMember(page)
  const s=await snapshot(page),created=calls(s,"team:create")[0],added=calls(s,"team:add")[0]
  assert.equal(created.sessionID,"ses_team_checkpoint_a");assert.equal(added.sessionID,created.sessionID)
  assert.deepEqual(created.body,{name:"Review team",description:"Review the isolated fixture"})
  assert.deepEqual(added.body,{memberName:"alice",agentID:"reviewer"})
  assert.equal(s.session.team.sessionID,created.sessionID)
  assert.equal(s.session.team.members.find(m=>m.name==="lead").agentID,"build")
  assert.equal(s.session.team.members.find(m=>m.name==="alice").agentID,"reviewer")
  assert.equal(s.session.team.memberCount,1);return {created,added,team:s.session.team}
 }],
 ["03-team-member-conflict-retains-member-draft","team",async page=>{
  await createTeam(page);await addMember(page)
  await team(page).getByRole("textbox",{name:"Member name",exact:true}).fill("alice");await chooseRole(page,"tester")
  await team(page).getByRole("button",{name:"Add member",exact:true}).click();await settled(page)
  const rejected=calls(await snapshot(page),"team:add").at(-1);assert.equal(rejected.status,409)
  await expect(team(page).getByRole("textbox",{name:"Member name",exact:true})).toHaveValue("alice")
  await expect(team(page).locator("label").filter({hasText:"Subagent configuration"})).toContainText("tester")
  const before=writes(await snapshot(page)).length;await retry(page,"team").click();await settled(page)
  assert.equal(writes(await snapshot(page)).length,before);await expect(team(page).getByRole("textbox",{name:"Member name",exact:true})).toHaveValue("alice")
  return {rejected,memberCount:(await snapshot(page)).session.team.memberCount}
 }],
 ["04-team-shutdown-confirm-pending-status","team",async(page,control,result)=>{
  await createTeam(page);await addMember(page)
  const button=member(page,"alice").getByRole("button",{name:/^Request shutdown/})
  await confirmed(page,control,button,false);await confirmed(page,control,button,true);await settled(page)
  const s=await snapshot(page),request=calls(s,"team:shutdown")[0],current=s.session.team.members.find(m=>m.name==="alice")
  assert.equal(request.sessionID,"ses_team_checkpoint_a");assert.deepEqual(request.body,{reason:"Lead requested graceful shutdown."})
  assert.equal(current.status,"shutdown_requested");await expect(member(page,"alice").getByRole("button",{name:/^Remove/})).toHaveCount(0)
  await expect(team(page).getByRole("button",{name:/^Delete team/})).toBeDisabled()
  const displayed=await member(page,"alice").innerText()
  if(displayed.includes("Stopped"))finding(result,"Pending shutdown is displayed as Stopped",{current,displayed,request,suggestion:"Render shutdown_requested as waiting for member approval, not stopped."})
  assert.ok(!displayed.includes("Stopped"),"Pending shutdown must not be labelled stopped");return {request,current,displayed}
 }],
 ["05-team-approved-shutdown-remove-confirm","team",async(page,control)=>{
  await createTeam(page);await addMember(page)
  await confirmed(page,control,member(page,"alice").getByRole("button",{name:/^Request shutdown/}),true);await settled(page)
  await action(page,"respondShutdown",["alice","alice",true]);await teamRefresh(page).click();await settled(page)
  const remove=member(page,"alice").getByRole("button",{name:/^Remove/})
  await confirmed(page,control,remove,false);await confirmed(page,control,remove,true);await settled(page)
  await expect(member(page,"alice")).toHaveCount(0)
  const s=await snapshot(page),removed=calls(s,"team:remove")[0]
  assert.equal(removed.path,"/api/session/ses_team_checkpoint_a/team/member/alice");assert.equal(removed.status,200)
  assert.equal(s.session.team.memberCount,0);return {removed,shutdown:s.session.shutdowns}
 }],
 ["06-team-message-and-lead-inbox-isolation","team",async page=>{
  await createTeam(page);await addMember(page,"alice","reviewer");await addMember(page,"bob","tester")
  await team(page).locator("label").filter({hasText:"Recipient"}).locator("[data-component=select-v2]").click()
  await page.getByRole("option",{name:"alice",exact:true}).click()
  await team(page).getByRole("textbox",{name:"Message",exact:true}).fill("Bounded review request")
  await team(page).getByRole("button",{name:"Send",exact:true}).click();await settled(page)
  let s=await snapshot(page);const sent=calls(s,"team:send")[0]
  assert.deepEqual(sent.body,{recipient:"alice",message:"Bounded review request"});assert.equal(sent.sessionID,"ses_team_checkpoint_a")
  assert.equal(s.session.messages[0].sender,"lead");assert.deepEqual(s.session.messages[0].recipients,["alice"])
  await expect(team(page).getByText("Bounded review request",{exact:true})).toHaveCount(0)
  await action(page,"incoming",["alice","lead","Visible lead reply"]);await action(page,"incoming",["alice","bob","Private collaborator reply"])
  await teamRefresh(page).click();await settled(page)
  await expect(team(page).getByText("Visible lead reply",{exact:true}).last()).toBeVisible()
  await expect(team(page).getByText("Private collaborator reply",{exact:true})).toHaveCount(0)
  s=await snapshot(page);return {sent,messages:s.session.messages}
 }],
 ["07-team-delete-confirm-and-owner-gate","team",async(page,control)=>{
  await createTeam(page);await addMember(page)
  await expect(team(page).getByRole("button",{name:/^Delete team/})).toBeDisabled()
  await confirmed(page,control,member(page,"alice").getByRole("button",{name:/^Request shutdown/}),true);await settled(page)
  await action(page,"respondShutdown",["alice","alice",true]);await teamRefresh(page).click();await settled(page)
  const remove=team(page).getByRole("button",{name:/^Delete team/})
  await confirmed(page,control,remove,false);await confirmed(page,control,remove,true);await settled(page)
  await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeVisible()
  const s=await snapshot(page),deleted=calls(s,"team:delete")[0];assert.equal(deleted.status,204)
  assert.equal(deleted.sessionID,"ses_team_checkpoint_a");assert.equal(s.session.team,undefined);assert.deepEqual(s.session.messages,[]);assert.deepEqual(s.session.shutdowns,[])
  return {deleted}
 }],
 ["08-team-failed-create-draft-readonly-retry","team",async page=>{
  await team(page).getByRole("textbox",{name:"Team name (required)",exact:true}).fill("Kept team draft")
  await team(page).getByRole("textbox",{name:"Collaboration goal",exact:true}).fill("Kept collaboration goal")
  await action(page,"failNext",["team:create",409]);await team(page).getByRole("button",{name:"Create collaboration team",exact:true}).click();await settled(page)
  await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toHaveValue("Kept team draft")
  await expect(team(page).getByRole("textbox",{name:"Collaboration goal",exact:true})).toHaveValue("Kept collaboration goal")
  const before=writes(await snapshot(page)).length;await retry(page,"team").click();await settled(page)
  assert.equal(writes(await snapshot(page)).length,before);await expect(team(page).getByRole("button",{name:"Create collaboration team",exact:true})).toBeEnabled()
  return {create:calls(await snapshot(page),"team:create"),retryWrites:0}
 }],
 ["09-team-partial-read-disables-dependent-actions","team",async(page,control,result)=>{
  await createTeam(page)
  await team(page).getByRole("textbox",{name:"Member name",exact:true}).fill("alice");await chooseRole(page)
  await action(page,"failNext",["team:inbox",400]);await teamRefresh(page).click();await settled(page)
  await expect(retry(page,"team")).toBeVisible()
  const add=team(page).getByRole("button",{name:"Add member",exact:true}),remove=team(page).getByRole("button",{name:/^Delete team/})
  const addEnabled=await add.isEnabled(),deleteEnabled=await remove.isEnabled(),before=writes(await snapshot(page)).length
  if(addEnabled)await add.click()
  if(addEnabled||deleteEnabled)finding(result,"Partial Team read leaves dependent action buttons enabled",{addEnabled,deleteEnabled,writesBefore:before,writesAfter:writes(await snapshot(page)).length,suggestion:"Use blocked('team') in Add member and Delete team disabled predicates."})
  await expect(add).toBeDisabled();await expect(remove).toBeDisabled();return {addEnabled,deleteEnabled}
 }],
 ["10-team-busy-create-one-write","team",async page=>{
  await team(page).getByRole("textbox",{name:"Team name (required)",exact:true}).fill("Held team")
  await action(page,"hold",["team:create"]);await team(page).getByRole("button",{name:"Create collaboration team",exact:true}).click();await pending(page,"team:create")
  await expect(team(page).getByRole("button",{name:"Create collaboration team",exact:true})).toBeDisabled()
  await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeDisabled()
  assert.equal(calls(await snapshot(page),"team:create").length,1)
  await action(page,"release",["team:create"]);await settled(page);await expect(team(page).getByText("Held team",{exact:true})).toBeVisible()
  return {calls:calls(await snapshot(page),"team:create")}
 }],
 ["11-team-ack-partial-read-retries-only-read","team",async page=>{
  await createTeam(page);await action(page,"failNext",["team:inbox",400]);await addMember(page).catch(async()=>{await settled(page)})
  await expect(body(page)).toContainText("The write was confirmed.")
  const before=writes(await snapshot(page)).length;await retry(page,"team").click();await settled(page)
  await expect(member(page,"alice")).toBeVisible();assert.equal(writes(await snapshot(page)).length,before)
  assert.equal(calls(await snapshot(page),"team:add").length,1);return {mutation:calls(await snapshot(page),"team:add")[0],retryWrites:0}
 }],
 ["12-team-late-create-session-isolation","team",async page=>{
  await team(page).getByRole("textbox",{name:"Team name (required)",exact:true}).fill("Old session team")
  await action(page,"hold",["team:create"]);await team(page).getByRole("button",{name:"Create collaboration team",exact:true}).click();await pending(page,"team:create")
  await action(page,"switchSession");await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeEnabled();await settled(page)
  await action(page,"release",["team:create","a"]);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeEmpty()
  await expect(team(page).getByText("Old session team",{exact:true})).toHaveCount(0)
  const s=await snapshot(page);assert.equal(s.state.sessionID,"ses_team_checkpoint_b");assert.equal(writes(s).length,1)
  assert.equal(writes(s)[0].sessionID,"ses_team_checkpoint_a");assert.equal(s.session.team,undefined);return {write:writes(s)[0],current:s.state}
 }],
 ["13-checkpoint-create-busy-exact-payload","checkpoint",async page=>{
  const input=checkpoints(page).getByRole("textbox",{name:"Checkpoint label",exact:true}),button=checkpoints(page).getByRole("button",{name:"Create",exact:true})
  await input.fill("Before isolated experiment");await action(page,"hold",["checkpoint:create"]);await button.click();await pending(page,"checkpoint:create")
  await expect(input).toBeDisabled();await expect(button).toBeDisabled();await expect(input).toHaveValue("Before isolated experiment")
  await action(page,"release",["checkpoint:create"]);await settled(page);await expect(input).toBeEmpty()
  const s=await snapshot(page),request=calls(s,"checkpoint:create")[0];assert.deepEqual(request.body,{label:"Before isolated experiment"});assert.equal(request.sessionID,"ses_team_checkpoint_a")
  assert.equal(s.session.checkpoints[0].sequence,5);assert.equal(s.syncCalls.length,0);return {request,checkpoint:s.session.checkpoints[0]}
 }],
 ["14-rewind-preview-confirm-apply-force-sync","checkpoint",async(page,control)=>{
  await preview(page);let s=await snapshot(page);assert.deepEqual(s.session.visible,[1,2,3,4,5])
  await expect(page.getByTestId("rewind-preview")).toContainText("3 message(s)")
  await confirmed(page,control,applyButton(page),false);assert.equal(calls(await snapshot(page),"rewind:apply").length,0)
  await confirmed(page,control,applyButton(page),true);await settled(page)
  s=await snapshot(page);const applied=calls(s,"rewind:apply")[0];assert.deepEqual(applied.body,{checkpointID:"chk_ses_team_checkpoint_a",expectedLastSequence:5})
  assert.equal(applied.status,200);assert.deepEqual(s.session.visible,[1,2]);assert.equal(s.syncCalls.length,1)
  assert.equal(s.syncCalls[0].sessionID,"ses_team_checkpoint_a");assert.equal(s.syncCalls[0].force,true);assert.equal(s.syncCalls[0].settled,true)
  assert.ok(s.syncCalls[0].location.directory.includes("ses_team_checkpoint_a"));await expect(page.getByTestId("rewind-preview")).toHaveCount(0)
  return {applied,syncCalls:s.syncCalls}
 }],
 ["15-rewind-sync-failure-read-recovery","checkpoint",async(page,control)=>{
  await preview(page);await action(page,"failSyncOnce");await confirmed(page,control,applyButton(page),true);await settled(page)
  await expect(body(page)).toContainText("The write was confirmed.");await expect(page.getByTestId("rewind-preview")).toHaveCount(0)
  const before=writes(await snapshot(page)).length;await retry(page,"checkpoints").click();await settled(page)
  const s=await snapshot(page);assert.equal(calls(s,"rewind:apply").length,1);assert.equal(writes(s).length,before)
  assert.equal(s.syncCalls.length,2);assert.ok(s.syncCalls.every(call=>call.sessionID==="ses_team_checkpoint_a"&&call.force===true));assert.ok(s.syncCalls[0].error);assert.ok(s.syncCalls[1].location)
  return {apply:calls(s,"rewind:apply")[0],syncCalls:s.syncCalls,retryWrites:0}
 }],
 ["16-rewind-list-failure-keeps-read-recovery","checkpoint",async(page,control)=>{
  await preview(page);await action(page,"failNext",["checkpoint:list",400]);await confirmed(page,control,applyButton(page),true);await settled(page)
  await expect(body(page)).toContainText("The write was confirmed.")
  const before=writes(await snapshot(page)).length;await retry(page,"checkpoints").click();await settled(page)
  const s=await snapshot(page);assert.equal(calls(s,"rewind:apply").length,1);assert.equal(writes(s).length,before)
  assert.equal(s.syncCalls.length,2);assert.ok(s.syncCalls.every(call=>call.force===true&&call.location))
  return {syncCalls:s.syncCalls,apply:calls(s,"rewind:apply")[0],retryWrites:0}
 }],
 ["17-rewind-source-context-and-active-gates","checkpoint",async page=>{
  await preview(page);await action(page,"sourceSession",[false]);await expect(applyButton(page)).toBeDisabled()
  await expect(checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true})).toBeDisabled()
  await action(page,"sourceSession",[true]);await action(page,"active",[true]);await refreshAll(page).click();await settled(page)
  await expect(checkpoints(page).getByRole("textbox",{name:"Checkpoint label",exact:true})).toBeDisabled()
  await expect(checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true})).toBeDisabled();await expect(applyButton(page)).toBeDisabled()
  const s=await snapshot(page);assert.equal(calls(s,"rewind:apply").length,0);assert.equal(calls(s,"checkpoint:create").length,0);return {sourceContextGate:true,activeGate:true}
 }],
 ["18-rewind-real-stale-preview-recovery","checkpoint",async(page,control)=>{
  await preview(page);await action(page,"advanceConversation");await confirmed(page,control,applyButton(page),true);await settled(page)
  let s=await snapshot(page),first=calls(s,"rewind:apply")[0];assert.equal(first.body.expectedLastSequence,5);assert.equal(first.status,409);assert.deepEqual(s.session.visible,[1,2,3,4,5,6])
  await retry(page,"checkpoints").click();await settled(page);await preview(page)
  await confirmed(page,control,applyButton(page),true);await settled(page);s=await snapshot(page)
  const second=calls(s,"rewind:apply")[1];assert.equal(second.body.expectedLastSequence,6);assert.equal(second.status,200);assert.deepEqual(s.session.visible,[1,2])
  return {first,second,realSequenceAdvance:"5 -> 6"}
 }],
 ["19-rewind-late-preview-sdk-identity-fence","checkpoint",async page=>{
  await action(page,"hold",["rewind:preview"]);await checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true}).click();await pending(page,"rewind:preview")
  await action(page,"switchSource",[true]);await expect(checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true})).toBeEnabled();await settled(page)
  await action(page,"release",["rewind:preview","a"]);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  await expect(page.getByTestId("rewind-preview")).toHaveCount(0)
  const s=await snapshot(page);assert.equal(calls(s,"rewind:apply").length,0);assert.equal(s.syncCalls.length,0);assert.equal(s.state.source,"source-1")
  return {current:s.state,latePreview:calls(s,"rewind:preview")[0]}
 }],
 ["20-rewind-session-switch-removes-old-preview","checkpoint",async page=>{
  await preview(page);await action(page,"switchSession");await expect(checkpointRow(page).getByRole("button",{name:"Preview Rewind",exact:true})).toBeEnabled();await settled(page)
  await expect(page.getByTestId("rewind-preview")).toHaveCount(0);await preview(page)
  const s=await snapshot(page),latest=calls(s,"rewind:preview").at(-1);assert.equal(latest.sessionID,"ses_team_checkpoint_b");assert.equal(latest.body.checkpointID,"chk_ses_team_checkpoint_b");assert.equal(calls(s,"rewind:apply").length,0)
  return {current:s.state,latest}
 }],
 ["21-team-late-create-same-url-sdk-fence","team",async page=>{
  await team(page).getByRole("textbox",{name:"Team name (required)",exact:true}).fill("Old SDK team")
  await action(page,"hold",["team:create"]);await team(page).getByRole("button",{name:"Create collaboration team",exact:true}).click();await pending(page,"team:create")
  await action(page,"switchSource",[true]);await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeEnabled();await settled(page)
  await action(page,"release",["team:create","a"]);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  await expect(team(page).getByRole("textbox",{name:"Team name (required)",exact:true})).toBeEmpty();await expect(team(page).getByText("Old SDK team",{exact:true})).toHaveCount(0)
  const s=await snapshot(page);assert.equal(s.state.source,"source-1");assert.equal(writes(s).length,1);assert.equal(writes(s)[0].source,"a");assert.equal(s.session.team,undefined);return {current:s.state,write:writes(s)[0]}
 }],
]
try{
 const start=performance.now();if(!reuse)await build(config);report.buildMs=performance.now()-start;report.build=reuse?"reused":"passed"
 await cp(resolve(root,"results/source"),join(out,"source"),{recursive:true,errorOnExist:true})
 server=createServer(async(request,response)=>{try{const url=new URL(request.url,origin);if(!["GET","HEAD"].includes(request.method)){report.staticViolations.push(request.method+" "+url.pathname);response.writeHead(405).end();return}if(url.pathname==="/favicon.ico"){response.writeHead(204).end();return}const target=resolve(production,"."+(url.pathname==="/"?"/index.html":decodeURIComponent(url.pathname)));if(relative(production,target).startsWith("..")){response.writeHead(403).end();return}const data=await readFile(target);response.writeHead(200,{"content-type":mime[extname(target)]??"application/octet-stream","cache-control":"no-store","content-security-policy":"default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data: blob:; font-src 'self' data:"});response.end(data)}catch{response.writeHead(404).end()}})
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(4345,"127.0.0.1",resolve)})
 browser=await chromium.launch({executablePath:"C:/Program Files/Google/Chrome/Application/chrome.exe",headless:true,args:["--disable-background-networking","--disable-component-update","--disable-sync"]})
 const selected=cases.filter(([name])=>!grep||grep.test(name));assert.ok(selected.length,"No matching case")
 for(const [name,tab,fn]of selected){await run(name,tab,fn);const last=report.cases.at(-1);if(last.phase==="setup"&&last.status==="failed")break}
 report.status=report.cases.every(c=>c.status==="passed")&&report.cases.length===selected.length?"passed":"failed"
}catch(error){report.status="setup-failure";report.error=error.stack??String(error)}
finally{if(browser)await browser.close().catch(()=>{});if(server)await new Promise(resolve=>server.close(resolve));report.finishedAt=new Date().toISOString();report.cleanup={ownedChromeClosed:!!browser,owned4345Closed:!!server,otherProcessesTouched:false};await save();console.log(JSON.stringify({status:report.status,passed:report.cases.filter(c=>c.status==="passed").length,failed:report.cases.filter(c=>c.status==="failed").length,error:report.error,report:join(out,"report.json"),cleanup:report.cleanup},null,2));process.exitCode=report.status==="passed"?0:1}

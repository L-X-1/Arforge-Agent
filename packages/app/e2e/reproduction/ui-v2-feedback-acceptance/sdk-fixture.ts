import { createStore } from "solid-js/store"
import { createOperationsApiForServer, type OperationsApi } from "../../../src/utils/server"
import type { ServerSDK } from "../../../src/context/server-sdk"
import { ServerConnection } from "../../../src/context/server"
import { ServerScope } from "../../../src/utils/server-scope"
type Outcome="success"|"error"
type Call={id:number;source:string;body:Parameters<OperationsApi["feedback"]["submit"]>[0];location:{directory:string|null;workspace:string|null};settled:boolean;outcome?:Outcome;responseStatus?:number}
const [state,setState]=createStore({source:"a",sessionID:"ses_feedback_a",mounted:true,disabled:false})
const calls:Call[]=[],violations:string[]=[],nativeAttempts:string[]=[]
const reads:{source:string;path:string;sessionID:string}[]=[]
const pending:{call:Call;release:(outcome:Outcome)=>void}[]=[]
const sources=new Map<string,ReturnType<typeof makeSource>>()
function fail(message:string):never{violations.push(message);throw new Error(message)}
function locationFor(source:string,sessionID:string){return {directory:"C:/Arforge/FeedbackFixture/"+source+"/"+sessionID,workspaceID:"wrk_"+source+"_"+sessionID}}
function makeSource(name:string,url:string){
 let held=false,nextError=false
 const saved: Awaited<ReturnType<OperationsApi["feedback"]["list"]>>["items"][number][] = []
 const server:ServerConnection.Http={type:"http",http:{url}}
 const fetcher=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const request=new Request(input,init),u=new URL(request.url)
  if(u.origin===new URL(url).origin&&request.method==="GET"){
   const match=/^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(u.pathname),sessionID=match?decodeURIComponent(match[1]!):"",tail=match?.[2]??""
   let data:unknown
   if(u.pathname==="/api/feedback"){
    const selected = u.searchParams.get("sessionID")
    if (!selected) return fail("Session feedback history must carry a session ID")
    const expected = locationFor(name, selected)
    if (u.searchParams.get("location[directory]") !== expected.directory ||
      u.searchParams.get("location[workspace]") !== expected.workspaceID) return fail("Incorrect history location")
    const items = saved.filter(entry => entry.sessionID === selected)
    return Response.json({data:{schemaVersion:1,storedLocally:true,items,count:items.length,total:items.length}})
   }
   else if(u.pathname==="/api/session/active")data={}
   else if(u.pathname==="/api/trigger/profile")data={items:[{name:"local",kind:"local",baseUrl:"",timeout:30,headerNames:[]}],count:1}
   else if(match&&tail===""){
    const session:Awaited<ReturnType<OperationsApi["sessions"]["get"]>>={id:sessionID,projectID:"prj_feedback",title:"Feedback fixture session",tags:[],cost:0,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}},time:{created:1,updated:1},location:locationFor(name,sessionID)}
    data=session
   }else if(match&&tail==="schedule")data=[]
   else if(match&&tail==="task")data={items:[]}
   else if(match&&tail==="team"){reads.push({source:name,path:u.pathname,sessionID});return Response.json({_tag:"TeamNotFoundError",message:"No fixture team"},{status:404})}
   else if(match&&tail==="checkpoint")data=[]
   else if(match&&tail==="trigger/local")data={profile:"local",kind:"local",action:"list",status:200,ok:true,data:[]}
   else if(match&&tail==="wait")data=null
   else return fail("Unexpected feedback dependency GET "+u.pathname)
   reads.push({source:name,path:u.pathname,sessionID});return Response.json({data})
  }
  if(u.origin!==new URL(url).origin||u.pathname!=="/api/feedback"||request.method!=="POST")return fail("Unexpected feedback request "+request.method+" "+u.origin+u.pathname)
  const body=await request.json() as Call["body"],call:Call={id:calls.length+1,source:name,body,location:{directory:u.searchParams.get("location[directory]"),workspace:u.searchParams.get("location[workspace]")},settled:false};calls.push(call)
  const response=(outcome:Outcome)=>{
   call.settled=true;call.outcome=outcome
   if(outcome==="error"){call.responseStatus=400;return Response.json({_tag:"InvalidRequestError",message:"Fixture feedback public rejection",field:"INTERNAL_FEEDBACK_FIELD",kind:"INTERNAL_FEEDBACK_KIND"},{status:400})}
   const expected=locationFor(name,body.sessionID!)
   if(call.location.directory!==expected.directory||call.location.workspace!==expected.workspaceID){call.responseStatus=400;return Response.json({_tag:"InvalidRequestError",message:"Feedback session must exist in the selected workspace."},{status:400})}
   call.responseStatus=200
   const data:Awaited<ReturnType<OperationsApi["feedback"]["submit"]>>={schemaVersion:1,storedLocally:true,feedback:{id:"fdb_fixture_"+call.id,...body,time:{created:Date.now()}}}
   saved.unshift(data.feedback)
   return Response.json({data})
  }
  if(held)return new Promise<Response>(resolve=>pending.push({call,release:outcome=>resolve(response(outcome))}))
  const outcome=nextError?"error":"success";nextError=false;return response(outcome)
 }) as typeof globalThis.fetch
 const api=createOperationsApiForServer({server:{url},fetch:fetcher})
 const sdk={server,url,scope:ServerScope.fromServerKey(ServerConnection.key(server)),operationsApi:api} as ServerSDK
 return {name,url,server,sdk,api,hold:(value:boolean)=>{held=value},failNext:()=>{nextError=true}}
}
sources.set("a",makeSource("a","http://feedback-a.invalid"))
const current=()=>sources.get(state.source)??fail("Unknown feedback source")
export const mockServer={get current(){return current().server}}
export const mockGlobal={ensureServerCtx(connection:ServerConnection.Any){if(connection!==current().server)return fail("Stale feedback SDK");return {sdk:current().sdk}}}
export function forbidNative(action:string):never{nativeAttempts.push(action);throw new Error(action)}
export const fixture={state,api:()=>current().api,location:()=>locationFor(state.source,state.sessionID),snapshot:()=>structuredClone({state:{...state},calls,reads,expectedLocation:locationFor(state.source,state.sessionID),pending:pending.map(x=>x.call),violations,nativeAttempts}),
 hold(){current().hold(true)},failNext(){current().failNext()},
 release(outcome:Outcome="success",source=state.source){const i=pending.findIndex(x=>x.call.source===source);if(i<0)return fail("No pending feedback");pending.splice(i,1)[0]!.release(outcome)},
 clearHold(){current().hold(false)},
 switchSession(){setState("sessionID","ses_feedback_b")},switchSource(sameURL=false){const name="source-"+sources.size;const url=sameURL?current().url:"http://feedback-b.invalid";sources.set(name,makeSource(name,url));setState("source",name)},
 unmount(){setState("mounted",false)},disabled(value:boolean){setState("disabled",value)},
}
declare global{interface Window{__feedbackAcceptance:typeof fixture}}
window.__feedbackAcceptance=fixture

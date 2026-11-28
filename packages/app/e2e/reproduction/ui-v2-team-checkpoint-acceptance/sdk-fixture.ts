import { createStore } from "solid-js/store"
import { ServerConnection } from "../../../src/context/server"
import type { ServerSDK } from "../../../src/context/server-sdk"
import type { useSync } from "../../../src/context/sync"
import { createOperationsApiForServer, type OperationsApi } from "../../../src/utils/server"
import { ServerScope } from "../../../src/utils/server-scope"

type SessionDTO = Awaited<ReturnType<OperationsApi["sessions"]["get"]>>
type Mutable<T> = T extends readonly (infer Value)[] ? Mutable<Value>[] : T extends object ? { -readonly [Key in keyof T]: Mutable<T[Key]> } : T
type TeamDTO = Mutable<Awaited<ReturnType<OperationsApi["teams"]["get"]>>>
type MemberDTO = TeamDTO["members"][number]
type MessageDTO = Awaited<ReturnType<OperationsApi["teams"]["messageSend"]>>
type ShutdownDTO = Mutable<Awaited<ReturnType<OperationsApi["teams"]["shutdownRequest"]>>>
type CheckpointDTO = Awaited<ReturnType<OperationsApi["sessions"]["checkpointList"]>>[number]
type Call = { id:number; source:string; sessionID:string; method:string; path:string; body:any; action:string; settled:boolean; status?:number }
type MemorySession = { team?:TeamDTO; messages:MessageDTO[]; shutdowns:ShutdownDTO[]; checkpoints:CheckpointDTO[]; visible:number[]; active:boolean }
const [state,setState]=createStore({source:"a",sessionID:"ses_team_checkpoint_a",tab:"session-team",sourceSession:true,mounted:true})
const calls:Call[]=[],violations:string[]=[],nativeAttempts:string[]=[],syncCalls:any[]=[]
const pending:{call:Call; release:(fail?:boolean)=>void}[]=[]
const sources=new Map<string,ReturnType<typeof makeSource>>()
const now=1793145600000
const copy=<T,>(value:T):T=>structuredClone(value)
const json=(data:unknown)=>Response.json({data})
const rejected=(message:string,status=409,tag="ConflictError",extra:Record<string,unknown>={})=>
  Response.json({_tag:tag,message,...extra},{status})
function unexpected(message:string):never { violations.push(message);throw new Error(message) }
const roles=[{name:"build",mode:"primary",hidden:false},{name:"reviewer",mode:"subagent",hidden:false},{name:"tester",mode:"subagent",hidden:false},{name:"hidden-reviewer",mode:"subagent",hidden:true}]
function makeSource(name:string,url:string) {
  const server:ServerConnection.Http={type:"http",http:{url}}
  const sessions=new Map<string,MemorySession>(),hold=new Set<string>(),faults=new Map<string,number>()
  let failSync=false
  const ensure=(sessionID:string)=>{
    let session=sessions.get(sessionID)
    if(!session){session={messages:[],shutdowns:[],active:false,visible:[1,2,3,4,5],checkpoints:[{id:"chk_"+sessionID,sessionID,label:"Before change",sequence:2,messageID:"msg_"+sessionID+"_2",time:{created:now}}]};sessions.set(sessionID,session)}
    return session
  }
  const sessionDTO=(sessionID:string):SessionDTO=>({
    id:sessionID,projectID:"prj_team_checkpoint",agent:"build",title:name+" "+sessionID,tags:[],cost:0,
    tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}},
    time:{created:now,updated:now},
    location:{directory:"C:/MemoryTeamCheckpoint/"+name+"/"+sessionID,workspaceID:"wrk_"+name+"_"+sessionID},
  })
  const touch=(session:MemorySession)=>{
    const team=session.team!
    team.memberCount=team.members.filter(member=>member.name!=="lead").length
    team.messageCount=session.messages.length
    team.pendingShutdowns=session.shutdowns.filter(item=>item.status==="pending").length
  }
  const append=(session:MemorySession,sender:string,recipient:string,message:string,kind:MessageDTO["kind"]="info",extra:any={})=>{
    const team=session.team!
    const recipients=recipient==="*" ? team.members.filter(member=>member.name!==sender&&member.status!=="stopped").map(member=>member.name) : [recipient]
    const item:MessageDTO={id:"tmsg_"+name+"_"+calls.length+"_"+team.nextSequence,teamID:team.id,sequence:team.nextSequence++,sender,recipient,recipients,kind,summary:message.split(/\r?\n/,1)[0]!.slice(0,160),message,time:{created:now},...extra}
    session.messages.push(item);team.revision++;touch(session);return copy(item)
  }
  const fetcher=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const request=new Request(input,init),u=new URL(request.url),method=request.method
    if(u.origin!==new URL(url).origin)return unexpected("Wrong memory origin "+u.origin)
    const match=/^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(u.pathname),sessionID=match?decodeURIComponent(match[1]!):"",tail=match?.[2]??""
    const body=method==="GET"?undefined:await request.text().then(text=>text?JSON.parse(text):undefined)
    const session=ensure(sessionID)
    let action="",produce:()=>Response
    if(u.pathname==="/api/session/active"&&method==="GET"){action="activity";produce=()=>json(Object.fromEntries([...sessions].filter(([,s])=>s.active).map(([id])=>[id,{type:"running"}])))}
    else if(u.pathname==="/api/trigger/profile"&&method==="GET"){action="profiles";produce=()=>json({items:[{name:"local",kind:"local",baseUrl:"",timeout:30,headerNames:[]}],count:1})}
    else if(match&&!tail&&method==="GET"){action="identity";produce=()=>json(sessionDTO(sessionID))}
    else if(tail==="schedule"&&method==="GET"){action="schedules";produce=()=>json([])}
    else if(tail==="task"&&method==="GET"){action="tasks";produce=()=>json({items:[],total:0})}
    else if(tail==="checkpoint"&&method==="GET"){action="checkpoint:list";produce=()=>json(copy(session.checkpoints))}
    else if(tail==="trigger/local"&&method==="GET"){action="triggers";produce=()=>json({profile:"local",kind:"local",action:"list",status:200,ok:true,data:[]})}
    else if(tail==="wait"&&method==="GET"){action="wait";produce=()=>json(null)}
    else if(tail==="team"&&method==="GET"){action="team:get";produce=()=>session.team?json(copy(session.team)):rejected("The session does not own a durable team.",404,"TeamNotFoundError",{sessionID})}
    else if(tail==="team"&&method==="POST"){
      action="team:create";produce=()=>{
        if(session.team)return rejected("This session already owns a durable team.")
        if(!body?.name?.trim()||body.name!==body.name.trim())return rejected("Team name must be trimmed",400,"InvalidRequestError")
        session.team={id:"team_"+name+"_"+sessionID,sessionID,name:body.name,description:body.description??"",revision:1,nextSequence:1,members:[{name:"lead",agentID:"build",status:"active",revision:1,time:{joined:now,updated:now}}],memberCount:0,messageCount:0,pendingShutdowns:0,time:{created:now,updated:now}}
        return json(copy(session.team))
      }
    }else if(tail==="team/member"&&method==="POST"){
      action="team:add";produce=()=>{
        const team=session.team
        if(!team)return rejected("No team",404,"TeamNotFoundError",{sessionID})
        if(!/^(?!lead$)[A-Za-z][A-Za-z0-9_-]{0,31}$/i.test(body.memberName))return rejected("Invalid collaborator name",400,"InvalidRequestError")
        if(!roles.some(role=>role.name===body.agentID&&role.mode==="subagent"))return rejected("Agent is not configured as a subagent",400,"InvalidRequestError",{field:"agentID"})
        if(team.memberCount>=8||team.members.some(member=>member.name.toLowerCase()===body.memberName.toLowerCase()||member.agentID===body.agentID))return rejected("Member or agent role already assigned")
        const member:MemberDTO={name:body.memberName,agentID:body.agentID,status:"active",revision:1,time:{joined:now,updated:now}}
        team.members.push(member);team.revision++;touch(session);return json(copy(member))
      }
    }else if(/^team\/member\/[^/]+\/shutdown$/.test(tail)&&method==="POST"){
      action="team:shutdown";produce=()=>{
        const member=session.team?.members.find(m=>m.name.toLowerCase()===decodeURIComponent(tail.split("/")[2]!).toLowerCase())
        if(!member)return rejected("Member missing",404,"TeamMemberNotFoundError",{sessionID,member:tail.split("/")[2]})
        if(member.name==="lead"||member.status!=="active")return rejected("Member cannot enter shutdown")
        member.status="shutdown_requested";member.revision++
        const shutdown:ShutdownDTO={id:"tsh_"+name+"_"+calls.length,teamID:session.team!.id,member:member.name,status:"pending",reason:body?.reason??"",responseReason:"",revision:1,time:{requested:now}}
        session.shutdowns.push(shutdown);append(session,"lead",member.name,shutdown.reason||"Shutdown requested.","shutdown_request",{shutdownID:shutdown.id});return json(copy(shutdown))
      }
    }else if(/^team\/member\/[^/]+$/.test(tail)&&method==="DELETE"){
      action="team:remove";produce=()=>{
        const team=session.team,member=team?.members.find(m=>m.name.toLowerCase()===decodeURIComponent(tail.split("/")[2]!).toLowerCase())
        if(!team||!member)return rejected("Member missing",404,"TeamMemberNotFoundError",{sessionID,member:tail.split("/")[2]})
        if(member.name==="lead"||member.status!=="stopped")return rejected("Receive shutdown approval before removing a member")
        team.members=team.members.filter(m=>m!==member);team.revision++;touch(session);return json(copy(member))
      }
    }else if(tail==="team/message"&&method==="GET"){
      action="team:inbox";produce=()=>{
        if(!session.team)return rejected("No team",404,"TeamNotFoundError",{sessionID})
        const after=Number(u.searchParams.get("afterSequence")??0),limit=Number(u.searchParams.get("limit")??50)
        const messages=session.messages.filter(m=>m.sequence>after&&(m.recipient.toLowerCase()==="lead"||(m.recipient==="*"&&m.recipients.some(name=>name.toLowerCase()==="lead")))).slice(0,limit)
        return json({teamID:session.team.id,member:"lead",messages:copy(messages),count:messages.length,lastSequence:messages.at(-1)?.sequence??after})
      }
    }else if(tail==="team/message"&&method==="POST"){
      action="team:send";produce=()=>{
        const team=session.team
        if(!team)return rejected("No team",404,"TeamNotFoundError",{sessionID})
        const target=team.members.find(m=>m.name.toLowerCase()===String(body.recipient).toLowerCase())
        if(!body.message?.trim()||body.message!==body.message.trim())return rejected("Message must be trimmed and nonempty",400,"InvalidRequestError")
        if(body.recipient!=="*"&&(!target||target.name==="lead"||target.status==="stopped"))return rejected("Invalid recipient",400,"InvalidRequestError",{field:"recipient"})
        return json(append(session,"lead",body.recipient,body.message))
      }
    }else if(tail==="team"&&method==="DELETE"){
      action="team:delete";produce=()=>{
        if(!session.team)return rejected("No team",404,"TeamNotFoundError",{sessionID})
        if(session.team.members.some(m=>m.name!=="lead"&&m.status!=="stopped"))return rejected("Active members remain")
        session.team=undefined;session.messages=[];session.shutdowns=[];return new Response(null,{status:204})
      }
    }else if(tail==="checkpoint"&&method==="POST"){
      action="checkpoint:create";produce=()=>{
        if(session.active)return rejected("Session is active and cannot create checkpoint")
        if(!body.label?.trim()||body.label!==body.label.trim())return rejected("Invalid checkpoint label",400,"InvalidRequestError")
        const sequence=session.visible.at(-1)??0
        const checkpoint:CheckpointDTO={id:"chk_created_"+calls.length,sessionID,label:body.label,sequence,...(sequence?{messageID:"msg_"+sessionID+"_"+sequence}:{}),time:{created:now+calls.length}}
        session.checkpoints.unshift(checkpoint);return json(copy(checkpoint))
      }
    }else if((tail==="rewind/preview"||tail==="rewind/apply")&&method==="POST"){
      action=tail==="rewind/preview"?"rewind:preview":"rewind:apply";produce=()=>{
        const checkpoint=session.checkpoints.find(c=>c.id===body.checkpointID)
        if(!checkpoint)return rejected("Checkpoint not found in the source session",404,"CheckpointNotFoundError",{sessionID,checkpointID:body.checkpointID})
        const actual=session.visible.at(-1)??0,later=session.visible.filter(sequence=>sequence>checkpoint.sequence)
        if(tail==="rewind/preview")return json({checkpoint:copy(checkpoint),affectedMessages:later.length,expectedLastSequence:actual,workspaceEffectsUnchanged:true})
        if(session.active)return rejected("Session is active and cannot rewind")
        if(body.expectedLastSequence!==actual)return rejected("Rewind preview is stale; conversation sequence changed",409,"ConflictError",{resource:body.checkpointID})
        session.visible=session.visible.filter(sequence=>sequence<=checkpoint.sequence)
        return json({checkpoint:copy(checkpoint),rewoundMessages:later.length,lastSequence:checkpoint.sequence,workspaceEffectsUnchanged:true})
      }
    }else return unexpected("Unexpected API "+method+" "+u.pathname)
    const call:Call={id:calls.length+1,source:name,sessionID,action,method,path:u.pathname,body,settled:false};calls.push(call)
    const respond=(fail=false)=>{
      call.settled=true
      const status=fail?409:faults.get(action)
      faults.delete(action)
      const response=status?rejected("Fixture public operation failure",status,method==="GET"?"InvalidRequestError":"ConflictError"):produce()
      call.status=response.status;return response
    }
    if(hold.has(action))return new Promise<Response>(resolve=>pending.push({call,release:(fail=false)=>resolve(respond(fail))}))
    return respond()
  }) as typeof globalThis.fetch
  const api=createOperationsApiForServer({server:server.http,fetch:fetcher})
  const sdk=new Proxy({server,url,scope:ServerScope.fromServerKey(ServerConnection.key(server)),operationsApi:api},{
    get(target,key,receiver){if(typeof key==="symbol"||key==="then"||key==="toJSON")return Reflect.get(target,key,receiver);if(!(key in target))unexpected("Unexpected SDK field "+String(key));return Reflect.get(target,key,receiver)},
  }) as unknown as ServerSDK
  const syncFor=(sessionID:string)=>{
    const captured=()=>({
      data:{agent:roles},
      session:{sync:async(id:string,options?:{force?:boolean})=>{
        const record:any={source:name,sessionID:id,force:options?.force,settled:false};syncCalls.push(record)
        if(id!==sessionID||options?.force!==true)return unexpected("Invalid source session force refresh")
        const result=await api.sessions.get({sessionID:id})
        if(failSync){failSync=false;record.settled=true;record.error="Injected read recovery failure";throw new Error(record.error)}
        record.settled=true;record.location=result.location;return result
      }},
    })
    return captured as unknown as ReturnType<typeof useSync>
  }
  return {name,server,sdk,api,sessions,ensure,hold,faults,syncFor,failSyncOnce:()=>{failSync=true},append}
}
sources.set("a",makeSource("a","http://team-checkpoint-a.invalid"))
const current=()=>sources.get(state.source)??unexpected("No current source")
export const mockServer={get current(){return current().server}}
export const mockGlobal={ensureServerCtx(connection:ServerConnection.Any){if(connection!==current().server)return unexpected("Stale provider connection");return {sdk:current().sdk}}}
export function forbidNative(name:string):never{nativeAttempts.push(name);throw new Error("Unexpected native "+name)}
export const fixture={
  state,
  sourceSync:()=>state.sourceSession?current().syncFor(state.sessionID):undefined,
  snapshot:()=>copy({state:{...state},calls,violations,nativeAttempts,syncCalls,pending:pending.map(item=>item.call),session:current().ensure(state.sessionID)}),
  hold(action:string){current().hold.add(action)},clearHold(action:string){current().hold.delete(action)},
  failNext(action:string,status=400){current().faults.set(action,status)},
  release(action:string,source=state.source,fail=false){const index=pending.findIndex(item=>item.call.action===action&&item.call.source===source);if(index<0)return unexpected("No held "+action);pending.splice(index,1)[0]!.release(fail)},
  tab(value:string){setState("tab",value)},
  sourceSession(value:boolean){setState("sourceSession",value)},
  active(value:boolean){current().ensure(state.sessionID).active=value},
  failSyncOnce(){current().failSyncOnce()},
  advanceConversation(){const s=current().ensure(state.sessionID);s.visible.push((s.visible.at(-1)??0)+1)},
  switchSession(){setState("sessionID","ses_team_checkpoint_b")},
  switchSource(sameURL=false){const name="source-"+sources.size,url=sameURL?current().server.http.url:"http://team-checkpoint-b.invalid";sources.set(name,makeSource(name,url));setState("source",name)},
  respondShutdown(memberName:string,actor:string,approve=true){
    const source=current(),session=source.ensure(state.sessionID),member=session.team?.members.find(m=>m.name===memberName)
    const shutdown=session.shutdowns.find(s=>s.member===memberName&&s.status==="pending")
    if(!member||!shutdown||actor!==member.name)return unexpected("Invalid shutdown responder")
    shutdown.status=approve?"approved":"rejected";shutdown.revision++;shutdown.time.responded=now
    member.status=approve?"stopped":"active";member.revision++
    source.append(session,member.name,"lead",approve?"Shutdown approved.":"Shutdown rejected.","shutdown_response",{shutdownID:shutdown.id,approve})
  },
  incoming(sender:string,recipient:string,message:string){
    const source=current(),session=source.ensure(state.sessionID)
    if(!session.team?.members.some(member=>member.name===sender&&member.status!=="stopped"))return unexpected("Invalid incoming member")
    source.append(session,sender,recipient,message)
  },
}
declare global{interface Window{__teamCheckpoint:typeof fixture}}
window.__teamCheckpoint=fixture

import { dirname,resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { mkdirSync,writeFileSync } from "node:fs"
import { createAppPlugin } from "../../../vite.js"
const root=dirname(fileURLToPath(import.meta.url))
const boundary=resolve(root,"boundary-fixture.ts").replaceAll("\\","/")
const normalize=value=>value?.replaceAll("\\","/").split("?")[0]
const snapshots=[]
export default {
 root,configFile:false,publicDir:false,cacheDir:resolve(root,"results/vite-cache"),
 build:{outDir:resolve(root,"results/production"),emptyOutDir:false,target:"esnext",minify:false,sourcemap:true},
 plugins:[{name:"team-checkpoint-connections",enforce:"pre",
 resolveId(id,importer){if(normalize(importer)?.endsWith("/src/context/server-sdk.tsx")&&(id==="./global"||id==="./server"))return {id:boundary,moduleSideEffects:true}},
 transform(code,id){const name=normalize(id);if(!name?.endsWith("/src/components/session/session-operations-dialog.tsx")&&!name?.endsWith("/src/context/server-sdk.tsx")&&!name?.endsWith("/src/utils/server.ts")&&!name?.endsWith("/src/components/settings-v2/management-async.ts"))return;const directory=resolve(root,"results/source");mkdirSync(directory,{recursive:true});const file=name.split("/").at(-1)+".txt";writeFileSync(resolve(directory,file),code);snapshots.push({source:name,file,sha256:createHash("sha256").update(code).digest("hex")})},
 closeBundle(){const directory=resolve(root,"results/source");mkdirSync(directory,{recursive:true});writeFileSync(resolve(directory,"manifest.json"),JSON.stringify({builtAt:new Date().toISOString(),snapshots},null,2))}
 },...createAppPlugin({solidHot:false})],
}

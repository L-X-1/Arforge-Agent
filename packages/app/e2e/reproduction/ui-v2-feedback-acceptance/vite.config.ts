import { defineConfig } from "vite"
import { createAppPlugin } from "../../../vite.js"
import { fileURLToPath } from "node:url"
export default defineConfig({root:import.meta.dirname,build:{outDir:"results/production",emptyOutDir:false},plugins:[{name:"feedback-connection-only",enforce:"pre",resolveId(id,importer){
 if(!importer?.replaceAll("\\","/").split("?")[0]?.endsWith("/src/context/server-sdk.tsx"))return
 if(id==="./global"||id==="./server")return fileURLToPath(new URL("./boundary-fixture.ts",import.meta.url))
}},...createAppPlugin({solidHot:false})]})

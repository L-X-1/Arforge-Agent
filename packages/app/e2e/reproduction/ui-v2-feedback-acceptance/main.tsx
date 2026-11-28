import "../../../src/index.css"
import { DialogProvider } from "@arforge-ai/ui/context/dialog"
import { Show } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider } from "../../../src/context/language"
import { PlatformProvider } from "../../../src/context/platform"
import { SessionFeedbackControl } from "../../../src/components/session/session-feedback-control"
import { ServerSDKProvider } from "../../../src/context/server-sdk"
import { SessionSettingsPanels } from "../../../src/components/session/session-operations-dialog"
import { TabsV2 } from "@arforge-ai/ui/v2/tabs-v2"
import { fixture, forbidNative } from "./sdk-fixture"
const parentMode = new URL(location.href).searchParams.has("parent")
render(() => <PlatformProvider value={{ platform:"web", openLink:()=>forbidNative("openLink"),
 restart:async()=>forbidNative("restart"), back:()=>forbidNative("back"),
 forward:()=>forbidNative("forward"), notify:async()=>forbidNative("notify"),
}}><LanguageProvider locale="en"><DialogProvider><main class="p-6 max-w-5xl mx-auto">
 <p>Production feedback controls and request adapter; isolated memory transport enforces session location.</p>
 <Show when={fixture.state.mounted}>
  <Show when={parentMode} fallback={<Show when={fixture.api()} keyed>{(_api)=><Show when={fixture.state.sessionID} keyed>{(sessionID)=><SessionFeedbackControl api={fixture.api} sessionID={sessionID} location={fixture.location()} disabled={fixture.state.disabled}/>}</Show>}</Show>}>
   <ServerSDKProvider><TabsV2 value="session-feedback"><TabsV2.List><TabsV2.Trigger value="session-feedback">Feedback</TabsV2.Trigger></TabsV2.List>
    <SessionSettingsPanels sessionID={fixture.state.sessionID} value="session-feedback"/>
   </TabsV2></ServerSDKProvider>
  </Show>
 </Show>
</main></DialogProvider></LanguageProvider></PlatformProvider>,document.getElementById("root")!)

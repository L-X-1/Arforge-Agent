import "../../../src/index.css"
import { render } from "solid-js/web"
import { Show } from "solid-js"
import { TabsV2 } from "@arforge-ai/ui/v2/tabs-v2"
import { PlatformProvider } from "../../../src/context/platform"
import { LanguageProvider } from "../../../src/context/language"
import { ServerSDKProvider } from "../../../src/context/server-sdk"
import { SessionSettingsPanels } from "../../../src/components/session/session-operations-dialog"
import { fixture, forbidNative } from "./sdk-fixture"

window.open=()=>forbidNative("window.open")
render(()=><PlatformProvider value={{platform:"web",openLink:()=>forbidNative("openLink"),restart:async()=>forbidNative("restart"),back:()=>forbidNative("back"),forward:()=>forbidNative("forward"),notify:async()=>forbidNative("notify")}}>
  <LanguageProvider locale="en"><Show when={fixture.state.mounted}><ServerSDKProvider>
    <main class="p-6 max-w-5xl mx-auto">
      <p>Isolated production Team and Checkpoint acceptance.</p>
      <TabsV2 value={fixture.state.tab} onChange={value=>fixture.tab(value)}>
        <TabsV2.List>
          <TabsV2.Trigger value="session-team">Team</TabsV2.Trigger>
          <TabsV2.Trigger value="session-checkpoint">Checkpoints</TabsV2.Trigger>
        </TabsV2.List>
        <SessionSettingsPanels sessionID={fixture.state.sessionID} value={fixture.state.tab} sync={fixture.sourceSync()} />
      </TabsV2>
    </main>
  </ServerSDKProvider></Show></LanguageProvider>
</PlatformProvider>,document.getElementById("root")!)

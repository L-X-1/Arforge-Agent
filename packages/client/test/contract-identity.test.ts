import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AgentV2 } from "@arforge-ai/core/agent"
import { Location as CoreLocation } from "@arforge-ai/core/location"
import { ModelV2 } from "@arforge-ai/core/model"
import { SessionV2 } from "@arforge-ai/core/session"
import { SessionInput as CoreSessionInput } from "@arforge-ai/core/session/input"
import { SessionMessage as CoreSessionMessage } from "@arforge-ai/core/session/message"
import { Prompt as CorePrompt } from "@arforge-ai/core/session/prompt"
import { Agent } from "@arforge-ai/schema/agent"
import { Location } from "@arforge-ai/schema/location"
import { Model } from "@arforge-ai/schema/model"
import { Project } from "@arforge-ai/schema/project"
import { Provider } from "@arforge-ai/schema/provider"
import { Prompt } from "@arforge-ai/schema/prompt"
import { Session } from "@arforge-ai/schema/session"
import { SessionInput } from "@arforge-ai/schema/session-input"
import { SessionMessage } from "@arforge-ai/schema/session-message"
import { Workspace } from "@arforge-ai/schema/workspace"
import { Api } from "@arforge-ai/server/api"
import { compile, emitPromise } from "@arforge-ai/httpapi-codegen"
import { ClientApi, endpointNames, groupNames, omitEndpoints } from "../src/contract"
import { operationIndex } from "../src/generated/operation-index"

test("Core and Server reuse the authoritative Schema and Protocol values", () => {
  expect(AgentV2.ID).toBe(Agent.ID)
  expect(CoreLocation.Ref).toBe(Location.Ref)
  expect(ModelV2.Ref).toBe(Model.Ref)
  expect(SessionV2.Info).toBe(Session.Info)
  expect(CoreSessionInput.Admitted).toBe(SessionInput.Admitted)
  expect(CoreSessionMessage.Message).toBe(SessionMessage.Message)
  expect(CorePrompt).toBe(Prompt)
  expect(Api.groups["server.session"].identifier).toBe("server.session")
  expect(Object.keys(ClientApi.groups)).toEqual(Object.keys(Api.groups))
  expect(Session.ID.create()).toStartWith("ses_")
  expect(Project.ID.global).toBe("global")
  expect(Provider.ID.anthropic).toBe("anthropic")
  expect(Workspace.ID.create()).toStartWith("wrk_")
})

test("client and Server contracts generate identically", () => {
  const server = compile(Api, { groupNames, endpointNames, omitEndpoints })
  const client = compile(ClientApi, { groupNames, endpointNames, omitEndpoints })

  expect(emitPromise(client)).toEqual(emitPromise(server))
  const expected = Object.fromEntries(server.groups.flatMap(({ endpoints }) => endpoints.map(({ endpoint, operation }) => [
    `${operation.group}.${operation.name}`,
    { method: endpoint.method, path: endpoint.path.replace(/:([a-zA-Z0-9_]+)/g, "{$1}") },
  ])))
  expect(operationIndex).toEqual(expected)
  // Full API compilation is a parity check, not a five-second latency benchmark.
}, 15_000)

test("shared DTO schemas construct and decode plain objects", () => {
  const made = Prompt.make({ text: "hello" })
  const decoded = Schema.decodeUnknownSync(Prompt)({ text: "hello" })
  const content = Schema.decodeUnknownSync(SessionMessage.AssistantText)({ type: "text", id: "part_1", text: "hi" })

  expect(Object.getPrototypeOf(made)).toBe(Object.prototype)
  expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype)
  expect(Object.getPrototypeOf(content)).toBe(Object.prototype)
  expect(Prompt.ast.annotations?.identifier).toBe("Prompt")
  expect(SessionMessage.AssistantText.ast.annotations?.identifier).toBe("Session.Message.Assistant.Text")
  expect(CoreSessionMessage.AssistantText).toBe(SessionMessage.AssistantText)
})

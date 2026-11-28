import {
  Client as ModernClient,
  StreamableHTTPClientTransport,
  UnauthorizedError as ModernUnauthorizedError,
  type RequestOptions,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/client"
import type { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js"
import { SKILLS_GET_METHOD, SKILLS_LIST_METHOD } from "@modelcontextprotocol/client/ext/skills"
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import {
  CallToolResultSchema,
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
  LoggingMessageNotificationSchema,
  ReadResourceResultSchema,
  type LoggingMessageNotification,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { attachSkills } from "./skill-inspection"
import { canonicalHash } from "@arforge-ai/core/util/canonical-hash"
import {
  assertModernTaskAcknowledgement,
  hasModernTaskCapability,
  parseModernTaskInput,
  parseModernTaskSnapshot,
  requireModernTaskID,
  taskCancelMethod,
  taskGetMethod,
  taskRequestMeta,
  taskUpdateMethod,
  taskWireResult,
  type ModernTaskCreationReceipt,
  type ModernTaskInputResponses,
  type ModernTaskSnapshot,
} from "./modern-task-wire"

export const modernProtocolVersion = "2026-07-28" as const

const maxProtocolResponseBytes = 10 * 1024 * 1024
const maxSdkListPages = 32
type ListParams = { cursor?: string }
type ModernTool = NonNullable<NonNullable<Parameters<ModernClient["callTool"]>[1]>["toolDefinition"]>

/** SDK requests have a single RPC body. OAuth token exchange uses a separate form body. */
function rpcMethod(init: RequestInit | undefined): string | undefined {
  if (init?.method !== "POST" || typeof init.body !== "string") return
  try {
    const data: unknown = JSON.parse(init.body)
    if (data && typeof data === "object" && "method" in data && typeof data.method === "string") return data.method
  } catch {
    return
  }
}

function limitResponse(response: Response, maximumBytes: number) {
  if (!response.body) return response
  let received = 0
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > maximumBytes) throw new Error("MCP response exceeded the transport limit")
        controller.enqueue(chunk)
      },
    }),
  )
  const result = new Response(bounded, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  })
  Object.defineProperties(result, {
    url: { value: response.url },
    redirected: { value: response.redirected },
  })
  return result
}

/** Do not replay a side effect in response to a redirect or an OAuth challenge. */
function guardedFetch(base: FetchLike): FetchLike {
  return async (url, init) => {
    const method = rpcMethod(init)
    const taskMutation = method === taskUpdateMethod || method === taskCancelMethod
    const sideEffect = method === "tools/call" || taskMutation
    const response = await base(url, sideEffect ? { ...init, redirect: "manual" } : init)
    if (
      sideEffect &&
      (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400))
    ) {
      void response.body?.cancel().catch(() => {})
      throw new Error(
        `MCP ${taskMutation ? "task mutation" : "tool request"} received an authorization or redirect response. The invocation stopped.`,
      )
    }
    if (method === undefined) return response
    const maximumBytes =
      method === "tools/list" || method === SKILLS_LIST_METHOD
        ? maxProtocolResponseBytes / maxSdkListPages
        : method === SKILLS_GET_METHOD
          ? 512 * 1024
          : taskMutation
            ? 64 * 1024
            : maxProtocolResponseBytes
    return limitResponse(response, maximumBytes)
  }
}

export const modernUnauthorized = (error: unknown) => error instanceof ModernUnauthorizedError

export class ModernHttpTransport extends StreamableHTTPClientTransport {
  constructor(
    url: URL,
    options: {
      fetch?: FetchLike
      authProvider?: StreamableHTTPClientTransportOptions["authProvider"]
      headers?: HeadersInit
    },
  ) {
    const headers = new Headers(options.headers)
    // The SDK derives MCP protocol headers from the negotiated connection and reviewed call.
    for (const key of [...headers.keys()]) if (key.startsWith("mcp-")) headers.delete(key)
    super(url, {
      authProvider: options.authProvider,
      fetch: guardedFetch(options.fetch ?? fetch),
      requestInit: { headers },
      redirectPolicy: "same-origin",
      onInsufficientScope: "throw",
    })
  }
}

/** Retain the v1-facing projections while keeping protocol, transport and call review bound to v2. */
export class ModernMcpClient {
  private readonly client: ModernClient
  private readonly reviewedTools = new WeakMap<Tool, ModernTool>()
  private toolsChanged: () => void = () => {}
  readonly skills

  constructor(
    readonly transport: ModernHttpTransport,
    identity: { name: string; version: string },
  ) {
    this.client = new ModernClient(identity, {
      versionNegotiation: { mode: { pin: modernProtocolVersion } },
      listMaxPages: maxSdkListPages,
      inputRequired: { autoFulfill: false },
      listChanged: { tools: { autoRefresh: false, onChanged: () => this.toolsChanged() } },
    })
    this.skills = attachSkills(this.client)
  }

  async connect(options: RequestOptions) {
    await this.client.connect(this.transport, options)
    if (this.client.getNegotiatedProtocolVersion() !== modernProtocolVersion)
      throw new Error("The MCP server could not establish the requested 2026-07-28 protocol")
  }

  close() {
    return this.client.close()
  }

  set onclose(callback: (() => void) | undefined) {
    this.client.onclose = callback
  }

  onLog(handler: (notification: LoggingMessageNotification) => void | Promise<void>) {
    this.client.setNotificationHandler("notifications/message", (notification) => {
      const parsed = LoggingMessageNotificationSchema.safeParse(notification)
      if (parsed.success) return handler(parsed.data)
    })
  }

  onToolsChanged(handler: () => Promise<void>) {
    this.toolsChanged = () => {
      void handler().catch(() => {})
    }
  }

  getServerCapabilities() {
    return this.client.getServerCapabilities()
  }

  get supportsTasks() {
    return (
      typeof this.client.validateAuditedModernToolResult === "function" &&
      this.client.getNegotiatedProtocolVersion() === modernProtocolVersion &&
      hasModernTaskCapability(this.client.getServerCapabilities())
    )
  }

  getInstructions() {
    return this.client.getInstructions()
  }

  ping(options?: RequestOptions) {
    return this.client.ping(options)
  }

  async listTools(params?: ListParams, options?: RequestOptions) {
    // The SDK validates header annotations. The outer catalog owns the deadline
    // and the transport caps each SDK page so the aggregate has the same byte budget.
    const page = await this.client.listTools(params, { ...options, cacheMode: "bypass" })
    const projected = ListToolsResultSchema.parse(page)
    for (const [index, tool] of projected.tools.entries()) {
      this.reviewedTools.set(tool, page.tools[index])
    }
    return projected
  }

  async listPrompts(params?: ListParams, options?: RequestOptions) {
    return ListPromptsResultSchema.parse(await this.client.request({ method: "prompts/list", params }, options))
  }

  async listResources(params?: ListParams, options?: RequestOptions) {
    return ListResourcesResultSchema.parse(await this.client.request({ method: "resources/list", params }, options))
  }

  async listResourceTemplates(params?: ListParams, options?: RequestOptions) {
    return ListResourceTemplatesResultSchema.parse(
      await this.client.request({ method: "resources/templates/list", params }, options),
    )
  }

  async getPrompt(params: Parameters<LegacyClient["getPrompt"]>[0], options?: RequestOptions) {
    return GetPromptResultSchema.parse(await this.client.request({ method: "prompts/get", params }, options))
  }

  async readResource(params: Parameters<LegacyClient["readResource"]>[0], options?: RequestOptions) {
    return ReadResourceResultSchema.parse(await this.client.request({ method: "resources/read", params }, options))
  }

  async callAuditedTool(tool: Tool, args: Record<string, unknown>, options: RequestOptions) {
    const toolDefinition = this.reviewedTools.get(tool)
    if (!toolDefinition || toolDefinition.name !== tool.name)
      throw new Error("The reviewed MCP tool definition is unavailable")
    const result = await this.client.callTool({ name: tool.name, arguments: args }, { ...options, toolDefinition })
    return CallToolResultSchema.parse(result)
  }

  /** The caller owns authorization and the active tool/generation fence. */
  async callAuditedToolWithTask(
    tool: Tool,
    args: Record<string, unknown>,
    options: RequestOptions,
  ): Promise<ReturnType<typeof CallToolResultSchema.parse> | ModernTaskCreationReceipt> {
    this.requireTasks()
    const toolDefinition = this.reviewedTools.get(tool)
    if (!toolDefinition || toolDefinition.name !== tool.name)
      throw new Error("The reviewed MCP tool definition is unavailable")
    const result = await this.client.callTool(
      { name: tool.name, arguments: args },
      { ...options, toolDefinition, arforgeAcceptAuditedModernTask: true, allowInputRequired: false },
    )
    return result.resultType === "task" ? result : CallToolResultSchema.parse(result)
  }

  async getTask(taskID: string, options: RequestOptions): Promise<ModernTaskSnapshot> {
    this.requireTasks(taskID)
    return parseModernTaskSnapshot(
      await this.client.request(
        { method: taskGetMethod, params: { taskId: taskID, _meta: taskRequestMeta } },
        taskWireResult,
        options,
      ),
      taskID,
    )
  }

  async submitTaskInput(
    taskID: string,
    inputResponses: ModernTaskInputResponses,
    options: RequestOptions,
  ): Promise<void> {
    this.requireTasks(taskID)
    const params = { taskId: taskID, inputResponses: parseModernTaskInput(inputResponses), _meta: taskRequestMeta }
    assertModernTaskAcknowledgement(
      await this.client.request({ method: taskUpdateMethod, params }, taskWireResult, options),
    )
  }

  async cancelTask(taskID: string, options: RequestOptions): Promise<void> {
    this.requireTasks(taskID)
    assertModernTaskAcknowledgement(
      await this.client.request(
        { method: taskCancelMethod, params: { taskId: taskID, _meta: taskRequestMeta } },
        taskWireResult,
        options,
      ),
    )
  }

  async validateTaskToolResult(tool: Tool, raw: unknown) {
    this.requireTasks()
    const toolDefinition = this.reviewedTools.get(tool)
    if (!toolDefinition || toolDefinition.name !== tool.name)
      throw new Error("The reviewed MCP tool definition is unavailable")
    return CallToolResultSchema.parse(await this.client.validateAuditedModernToolResult(toolDefinition, raw))
  }

  private requireTasks(taskID?: string) {
    if (!this.supportsTasks) throw new Error("MCP Tasks is unavailable on this connection")
    if (taskID !== undefined) requireModernTaskID(taskID)
  }

  toolDefinitionDigest(tool: Tool) {
    const original = this.reviewedTools.get(tool)
    return original?.name === tool.name ? canonicalHash(original) : undefined
  }
}

export type McpClient = LegacyClient | ModernMcpClient

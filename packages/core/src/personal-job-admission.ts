import type { PersonalJob } from "@arforge-ai/schema/personal-job"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { canonicalJson } from "./util/canonical-json"

/** Durable user-visible reason shared by recovery and the task card. */
export const personalJobRecoveryPending =
  "上次请求的结果或用量尚待核对，任务已停止自动重试。请先核对服务商的运行记录，再决定是否重新创建任务。"
export const personalJobOccurrencePrefix = "msg_personal_job_"

type AdmissionInput = {
  sessionID: string
  idempotencyKey: string
  title: string
  prompt: string
  schedule: {
    kind: PersonalJob.Schedule["kind"]
    label: string
    cron?: string | null
    nextRunAt: number
    timezone: string
    scheduledPromptID?: string | null
  }
  credentialIDs?: readonly string[] | null
  budget: PersonalJob.BudgetLimits
  approvalPolicy: PersonalJob.ApprovalPolicy
  quietHours?: PersonalJob.QuietHours | null
  notificationPolicy?: PersonalJob.NotificationPolicy | null
  retainUntil?: number | null
}

function hash(value: unknown) {
  const json = canonicalJson(value)
  return json === undefined ? undefined : bytesToHex(sha256(utf8ToBytes(json)))
}

/** Preserve the version 1 identity and digest used by all previously stored jobs. */
export function personalJobAdmission(input: AdmissionInput) {
  const identity = hash({ version: 1, sessionID: input.sessionID, idempotencyKey: input.idempotencyKey })
  const digest = hash({
    version: 1,
    sessionID: input.sessionID,
    idempotencyKey: input.idempotencyKey,
    title: input.title,
    prompt: input.prompt,
    schedule: {
      kind: input.schedule.kind,
      label: input.schedule.label,
      cron: input.schedule.cron ?? null,
      nextRunAt: input.schedule.nextRunAt,
      timezone: input.schedule.timezone,
      scheduledPromptID: input.schedule.scheduledPromptID ?? null,
    },
    credentialIDs: [...(input.credentialIDs ?? [])],
    budget: input.budget,
    approvalPolicy: input.approvalPolicy,
    quietHours: input.quietHours ?? null,
    notificationPolicy: input.notificationPolicy ?? {
      mode: "in_app",
      events: ["approval_required", "completed", "failed", "cancelled"],
    },
    retainUntil: input.retainUntil ?? null,
  })
  if (!identity || !digest) return undefined
  return { id: `pjob_${identity.slice(0, 32)}`, digest }
}

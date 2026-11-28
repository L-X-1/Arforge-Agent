import type { OperationsApi } from "@/utils/server"

type QueueReceiptTarget = Omit<Parameters<OperationsApi["sessions"]["promptQueueRemoveReceipt"]>[0], "expectedEditRevision"> & {
  expectedEditRevision?: string
}

export async function readQueuedActionReceipt(
  api: OperationsApi["sessions"],
  target: QueueReceiptTarget,
  action: "guide" | "delete",
) {
  const { expectedEditRevision } = target
  if (expectedEditRevision === undefined) return false
  const exact = { ...target, expectedEditRevision }
  return (action === "guide" ? api.promptQueueSteerReceipt(exact) : api.promptQueueRemoveReceipt(exact)).catch(() => false)
}

export type QueuedEditReceiptTarget = Parameters<OperationsApi["sessions"]["promptQueueUpdateReceipt"]>[0]

export function readQueuedEditReceipt(api: OperationsApi["sessions"], target: QueuedEditReceiptTarget) {
  return api.promptQueueUpdateReceipt(target).catch(() => undefined)
}

export function queuedRemovalText(locale: string) {
  if (locale === "zh") return { confirmed: "已移除排队消息。", pending: "暂时无法确认移除结果。", retry: "核对移除结果" }
  if (locale === "zht") return { confirmed: "已移除排隊訊息。", pending: "暫時無法確認移除結果。", retry: "核對移除結果" }
  return { confirmed: "Queued prompt removed.", pending: "The removal result could not be confirmed.", retry: "Check removal result" }
}

export function queuedEditReceiptText(locale: string) {
  if (locale === "zh") return {
    saved: "已保存，排队顺序保持不变。",
    confirmed: "已核对到本次保存，排队顺序保持不变。",
    pending: "暂时无法确认是否保存成功。草稿已保留，请核对保存结果。",
    retry: "核对保存结果",
    draft: "消息草稿",
    review: "尚未核对到本次保存。请查看队列中的内容，再决定是否保存。",
    unavailable: "这条消息已离开队列。仍可复制草稿。",
    unavailableInComposer: "原消息已离开队列。草稿仍在输入区，再次提交会创建新消息。",
  }
  if (locale === "zht") return {
    saved: "已儲存，排隊順序保持不變。",
    confirmed: "已核對到本次儲存，排隊順序保持不變。",
    pending: "暫時無法確認是否儲存成功。草稿已保留，請核對儲存結果。",
    retry: "核對儲存結果",
    draft: "訊息草稿",
    review: "尚未核對到本次儲存。請查看佇列中的內容，再決定是否儲存。",
    unavailable: "這則訊息已離開佇列。仍可複製草稿。",
    unavailableInComposer: "原訊息已離開佇列。草稿仍在輸入區，再次送出會建立新訊息。",
  }
  return {
    saved: "Saved. The message kept its place in the queue.",
    confirmed: "Save confirmed. The edit kept the message in its original position.",
    pending: "The save result is unclear. Your draft is still here. Check the save result.",
    retry: "Check save result",
    draft: "Message draft",
    review: "This save could not be confirmed. Review the message in the queue before saving again.",
    unavailable: "The message has left the queue. You can still copy the draft.",
    unavailableInComposer: "The original message left the queue. Your draft is still here. Submitting it will create a new message.",
  }
}

export function queuedEditReview(locale: string, savedText: string) {
  if (locale === "zh") return `排队消息已变更。请核对已保存的内容，再确认保存。\n${savedText}`
  if (locale === "zht") return `排隊訊息已變更。請核對已儲存的內容，再確認儲存。\n${savedText}`
  return `The queued message changed. Review the saved content before saving again.\n${savedText}`
}

export function queuedActionReview(locale: string) {
  if (locale === "zh") return "排队消息已变更。请核对最新排队消息，再决定是否继续。"
  if (locale === "zht") return "排隊訊息已變更。請核對最新排隊訊息，再決定是否繼續。"
  return "The queued message changed. Review the latest queued message before trying again."
}

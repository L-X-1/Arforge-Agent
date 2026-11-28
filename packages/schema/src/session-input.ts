export * as SessionInput from "./session-input"

import { Schema } from "effect"
import { Prompt } from "./prompt"
import { DateTimeUtcFromMillis, NonNegativeInt, optional, statics } from "./schema"
import { SessionDelivery } from "./session-delivery"
import { SessionID } from "./session-id"
import { SessionMessage } from "./session-message"
import { ascending } from "./identifier"

export const Delivery = SessionDelivery.Delivery
export type Delivery = SessionDelivery.Delivery

export interface Admitted extends Schema.Schema.Type<typeof Admitted> {}
export const Admitted = Schema.Struct({
  admittedSeq: NonNegativeInt,
  id: SessionMessage.ID,
  sessionID: SessionID,
  prompt: Prompt,
  delivery: Delivery,
  timeCreated: DateTimeUtcFromMillis,
  promotedSeq: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "SessionInput.Admitted" })

export const EditRevision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const EditRequestID = Schema.String.check(Schema.isPattern(/^qed_[A-Za-z0-9]{26}$/)).pipe(
  statics(() => ({ create: () => "qed_" + ascending() })),
)
export const Queued = Schema.Struct({
  ...Admitted.fields,
  editRevision: EditRevision.pipe(optional),
}).annotate({ identifier: "SessionInput.Queued" })

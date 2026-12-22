import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const Session = z.object({ sessionID: z.string().startsWith("ses") })
export const History = z.array(z.object({ question: z.string(), text: z.string(), time: z.number() }))

export const Btw = Rpc.define({
  id: "oc-btw",
  events: {},
  methods: {
    history: { input: Session, output: History },
    clear: { input: Session, output: z.boolean() },
    include: {
      input: Session.extend({ question: z.string().trim().min(1), text: z.string().trim().min(1) }),
      output: z.boolean(),
    },
    ask: {
      input: Session.extend({ question: z.string().trim().min(1) }),
      output: z.object({ text: z.string(), saved: z.boolean().optional() }),
      errors: { failed: z.undefined() },
    },
  },
})

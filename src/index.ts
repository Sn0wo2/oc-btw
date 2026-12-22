import { createHash } from "node:crypto"

import { Plugin } from "@opencode/plugin"
import { Model } from "@opencode/schema/model"
import { z } from "zod"

import { Btw, History } from "./rpc.ts"

const spaces = /\s+/g
const btwPrefix = /^\/btw(?:\s+|$)/
const pagePattern = /[\s\S]{1,360}/gu

export default Plugin.define({
  id: Btw.id,
  async setup(ctx) {
    const options = z
      .object({
        history: z.int().min(0).max(500).default(0),
        prompt: z
          .string()
          .trim()
          .min(1)
          .default(
            "Answer this side question directly and concisely in Markdown using the conversation so far. Do not call tools or take actions.",
          ),
        model: z.string().trim().transform(Model.Ref.parse).optional(),
        variant: z.string().trim().min(1).optional(),
      })
      .parse(ctx.options)
    const placeholder = `\${question}`
    const experimental = options.model
      ? { model: { ...options.model, variant: options.model.variant ?? options.variant } }
      : { variant: options.variant }
    let writes = Promise.resolve()
    function update(sessionID: string, entry?: z.infer<typeof History>[number]) {
      const next = writes.then(async () => {
        const key = `history/${sessionID}`
        if (!entry) return ctx.storage.remove(key)
        await ctx.session.get({ sessionID })
        const items = History.parse((await ctx.storage.get(key)) ?? [])
        await ctx.storage.set(key, [entry, ...items.slice(0, options.history - 1)])
      })
      writes = next.catch(() => {})
      return next
    }
    const rpc = await ctx.rpc.register(Btw, {
      async history({ sessionID }) {
        await ctx.session.get({ sessionID })
        await writes
        return History.parse((await ctx.storage.get(`history/${sessionID}`)) ?? [])
      },
      async clear({ sessionID }) {
        await ctx.session.get({ sessionID })
        await update(sessionID)
        return true
      },
      async include({ sessionID, question, text }) {
        const id = createHash("sha256")
          .update(JSON.stringify([sessionID, question, text]))
          .digest("hex")
        await ctx.session.synthetic({
          sessionID,
          id: `msg_btw_${id}`,
          resume: false,
          description: `/btw · ${question.replace(spaces, " ").slice(0, 80)}`,
          text: `Reference from a side question (not a new request):\n\n${question}\n\n${text}`,
          metadata: { source: Btw.id },
        })
        return true
      },
      async ask({ sessionID, question }, call) {
        const prompt = options.prompt.includes(placeholder)
          ? options.prompt.replaceAll(placeholder, () => question)
          : `${options.prompt}\n\n${question}`
        try {
          const request = { sessionID, prompt, ...(options.model || options.variant ? { experimental } : {}) }
          const result = await ctx.session.generate(request, { signal: call.signal })
          const text = result.text.trim()
          if (!text) throw new Error("The model returned no text.")
          if (!options.history) return { text }
          const saved = await update(sessionID, { question, text, time: Date.now() }).then(
            () => true,
            () => false,
          )
          return { text, saved }
        } catch (error) {
          // oxlint-disable-next-line typescript/only-throw-error
          throw call.error(
            "failed",
            typeof error === "object" && error && "message" in error && typeof error.message === "string"
              ? error.message
              : "Side question generation failed.",
          )
        }
      },
    })
    const btw = ctx.rpc(Btw)
    const controller = new AbortController()
    const pending = new Map<string, { sessionID: string; run: (choice: string) => Promise<void> }>()
    const forms = ctx.session.form
    async function select(
      sessionID: string,
      title: string,
      options: { value: string; label: string; description?: string }[],
      run: (choice: string) => Promise<void>,
      fieldTitle = "Select",
    ) {
      if (controller.signal.aborted) return
      const id = `frm_${crypto.randomUUID()}`
      pending.set(id, { sessionID, run })
      try {
        await forms.create({
          sessionID,
          id,
          title,
          fields: [{ type: "string", key: "choice", title: fieldTitle, required: true, options }],
        })
        if (controller.signal.aborted) await forms.cancel({ sessionID, formID: id }).catch(() => {})
      } catch (error) {
        pending.delete(id)
        throw error
      }
    }
    function answer(sessionID: string, question: string, text: string, saved?: boolean) {
      const plain = globalThis.Bun?.markdown?.render
        ? globalThis.Bun.markdown
            .render(text, {
              heading: (value) => `${value}\n\n`,
              paragraph: (value) => `${value}\n\n`,
              code: (value) => `${value.trimEnd()}\n\n`,
              list: (value, meta) => (meta.depth ? `\n${value}` : `${value}\n`),
              listItem: (value, item) =>
                `${"  ".repeat(item.depth)}${item.ordered ? `${(item.start ?? 1) + item.index}.` : "•"} ${value.trimEnd()}\n`,
              link: (value, { href }) => (value === href ? value : `${value} (${href})`),
              th: (value) => `${value}  `,
              td: (value) => `${value}  `,
              tr: (value) => `${value.trimEnd()}\n`,
              table: (value) => `${value}\n`,
            })
            .trim()
        : text
      const pages = (plain || text).match(pagePattern) ?? [text]
      const show = async (index: number): Promise<void> => {
        const title = pages[index]
        if (!title) return
        const actions = [
          { value: "close", label: "Close" },
          { value: "include", label: "Add full answer to context" },
        ]
        if (index + 1 < pages.length) actions.unshift({ value: "next", label: "Next page" })
        if (index > 0) actions.push({ value: "back", label: "Previous page" })
        await select(
          sessionID,
          `/btw${pages.length > 1 ? ` ${index + 1}/${pages.length}` : ""}${saved === false ? " · not saved" : ""} · ${question.replace(spaces, " ").slice(0, 60)}`,
          actions,
          async (choice) => {
            if (choice === "include") await btw.include({ sessionID, question, text })
            if (choice === "next") await show(index + 1)
            if (choice === "back") await show(index - 1)
          },
          title,
        )
      }
      return show(0)
    }
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["form.replied", "form.cancelled", "session.deleted"],
        signal: controller.signal,
      })) {
        if (event.type === "session.deleted") {
          for (const [id, item] of pending) if (item.sessionID === event.data.sessionID) pending.delete(id)
          await update(event.data.sessionID).catch((error) => console.error("oc-btw: history cleanup failed", error))
          continue
        }
        const item = pending.get(event.data.id)
        if (!item || item.sessionID !== event.data.sessionID) continue
        pending.delete(event.data.id)
        if (event.type !== "form.replied") continue
        const { choice } = event.data.answer
        if (typeof choice === "string")
          void item
            .run(choice)
            .catch(async (error) => {
              await forms.create({
                sessionID: item.sessionID,
                title: "Command failed",
                fields: [
                  {
                    type: "string",
                    key: "close",
                    title: error instanceof Error ? error.message : "Request failed",
                    options: [{ value: "close", label: "Close" }],
                  },
                ],
              })
            })
            .catch(console.error)
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.error(error)
    })
    const registration = await ctx.command.transform((editor) => {
      editor.add({
        name: "btw",
        description: "Ask a side question · history · clear",
        async execute({ sessionID, prompt }) {
          const question = prompt.text.trim().replace(btwPrefix, "").trim()
          if (!question || question === "help")
            return select(
              sessionID,
              "/btw",
              [{ value: "close", label: "Close" }],
              async () => {},
              "Usage:\n/btw <question>\n/btw history\n/btw clear",
            )
          if (question === "clear")
            return select(
              sessionID,
              "Clear /btw history?",
              [
                { value: "cancel", label: "Cancel" },
                { value: "clear", label: "Delete all side questions in this session" },
              ],
              async (choice) => {
                if (choice === "clear") await btw.clear({ sessionID })
              },
            )
          if (question === "history") {
            const items = await btw.history({ sessionID })
            if (!items.length) return answer(sessionID, "History", "No saved side questions")
            return select(
              sessionID,
              "/btw history",
              items.map((item, i) => {
                return {
                  value: String(i),
                  label: item.question.replace(spaces, " ").slice(0, 120),
                  description: new Date(item.time).toLocaleString(),
                }
              }),
              async (choice) => {
                const item = items[Number(choice)]
                if (item) await answer(sessionID, item.question, item.text)
              },
            )
          }
          const result = await btw.ask({ sessionID, question }, { signal: controller.signal })
          await answer(sessionID, question, result.text, result.saved)
        },
      })
    })
    await ctx.command.reload()
    return async () => {
      controller.abort()
      await registration.dispose()
      await rpc.dispose()
      await writes
    }
  },
})

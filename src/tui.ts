import { execFile } from "node:child_process"

import { Plugin } from "@opencode/plugin/tui"
import { generateSyntax } from "@opencode/theme/tui"
import {
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  type ScrollBoxRenderable,
  TextAttributes,
} from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { jsx, jsxs } from "@opentui/solid/jsx-runtime"
import { createSignal, onCleanup } from "solid-js"

import { Btw } from "./rpc.ts"

const whitespace = /\s+/g

export default Plugin.define({
  id: Btw.id,
  setup(ctx) {
    const rpc = ctx.client.rpc(Btw)
    const controller = new AbortController()
    const [pending, setPending] = createSignal(0)
    const { dialog, toast } = ctx.ui
    const clipboard = createClipboard({
      host: createHostClipboard(),
      terminal: createRendererClipboardAdapter(ctx.renderer),
    })
    function Answer(question: string, text: string, history: () => void, include: () => Promise<void>) {
      const theme = ctx.theme.surface("dialog")
      const overlay = ctx.theme
      const background = overlay.background.raised.high
      const syntaxStyle = generateSyntax(overlay, ctx.renderer.nativeScene)
      onCleanup(() => syntaxStyle.destroy())
      const dimensions = useTerminalDimensions()
      const maxHeight = () => Math.max(3, Math.min(Math.floor(dimensions().height * 0.6), dimensions().height - 7))
      const [status, setStatus] = createSignal<"idle" | "adding" | "added">("idle")
      const add = async () => {
        if (status() !== "idle") return
        setStatus("adding")
        try {
          await include()
          setStatus("added")
        } catch {
          setStatus("idle")
          toast.show({ message: "Could not add answer to context", variant: "error" })
        }
      }
      const [copied, setCopied] = createSignal(false)
      let scroll: ScrollBoxRenderable | undefined
      const copy = async () => {
        const value = text.replaceAll("\0", "")
        try {
          const result = await clipboard.writeText(value, {
            destination: "all-available",
            selection: "clipboard",
          })
          if (result.host.status !== "written" && result.terminal.status !== "attempted") {
            if (result.host.status === "failed")
              throw result.host.error instanceof Error ? result.host.error : new Error(String(result.host.error))
            throw new Error(`Clipboard unavailable (${result.host.status}, ${result.terminal.status})`)
          }
        } catch (error) {
          if (process.platform !== "win32") return toast.show({ message: String(error), variant: "error" })
          try {
            await new Promise<void>((resolve, reject) => {
              const child = execFile("clip.exe", { timeout: 5000 }, (err) =>
                err
                  ? reject(err instanceof Error ? err : new Error(typeof err === "string" ? err : JSON.stringify(err)))
                  : resolve(),
              )
              child.stdin?.on("error", reject).end(Buffer.from(value, "utf16le"))
            })
          } catch (fallback) {
            return toast.show({ message: `Copy failed: ${String(error)} · ${String(fallback)}`, variant: "error" })
          }
        }
        setCopied(true)
      }
      useKeyboard((event) => {
        if (event.ctrl || event.meta || event.shift || event.defaultPrevented) return
        if (event.name === "c" || event.name === "a" || event.name === "h") {
          event.preventDefault()
          event.stopPropagation()
          if (event.name === "c") return void copy()
          if (event.name === "a") return void add()
          return history()
        }
        if (!scroll) return
        if (event.name === "up" || event.name === "k") return scroll.scrollBy(-1)
        if (event.name === "down" || event.name === "j") return scroll.scrollBy(1)
        if (event.name === "pageup") return scroll.scrollBy(-maxHeight())
        if (event.name === "pagedown") return scroll.scrollBy(maxHeight())
        if (event.name === "home") return scroll.scrollTo(0)
        if (event.name === "end") return scroll.scrollTo(scroll.scrollHeight)
      })
      return jsxs("box", {
        gap: 1,
        paddingBottom: 1,
        children: [
          jsxs("box", {
            flexDirection: "row",
            paddingX: 3,
            gap: 2,
            children: [
              jsx("text", { attributes: TextAttributes.BOLD, fg: theme.text.base, flexShrink: 0, children: "/btw" }),
              jsx("text", {
                fg: theme.text.muted,
                flexGrow: 1,
                truncate: true,
                wrapMode: "none",
                children: question.replace(whitespace, " "),
              }),
              jsx("text", { fg: theme.text.muted, flexShrink: 0, onMouseUp: () => dialog.clear(), children: "esc" }),
            ],
          }),
          jsx("scrollbox", {
            ref: (element: ScrollBoxRenderable) => {
              scroll = element
            },
            get maxHeight() {
              return maxHeight()
            },
            contentOptions: { minHeight: 0 },
            backgroundColor: background,
            scrollbarOptions: { visible: false },
            children: jsx("box", {
              paddingX: 3,
              paddingY: 1,
              children: jsx("markdown", {
                content: text,
                syntaxStyle,
                conceal: true,
                fg: overlay.markdown.text,
                bg: background,
                tableOptions: { style: "grid", cellPaddingX: 1, borderColor: overlay.border.base },
              }),
            }),
          }),
          jsxs("box", {
            flexDirection: "row",
            paddingX: 3,
            gap: 2,
            flexWrap: "wrap",
            children: [
              jsx("text", {
                get fg() {
                  return copied() ? theme.text.feedback.success.base : theme.text.base
                },
                onMouseUp: copy,
                get children() {
                  return copied() ? "✓ copied" : "copy  c"
                },
              }),
              jsx("text", {
                fg: theme.text.base,
                onMouseUp: add,
                get children() {
                  return status() === "idle" ? "add to context  a" : status() === "added" ? "✓ added" : "adding…"
                },
              }),
              jsx("text", { fg: theme.text.base, onMouseUp: history, children: "history  h" }),
              jsx("text", { fg: theme.text.muted, children: "scroll  j/k ↑/↓" }),
            ],
          }),
        ],
      })
    }

    ctx.ui.slot({
      append: "prompt.footer.status",
      render: () =>
        jsx("text", {
          get children() {
            return pending() ? `/btw … ${pending()}` : ""
          },
        }),
    })
    ctx.keymap.layer(() => {
      return {
        mode: "global",
        commands: [
          {
            id: "session.aside",
            title: "Ask a side question",
            description: "/btw <question> · /btw history · /btw clear",
            group: "Session",
            palette: true,
            slash: { name: "btw", arguments: true },
            async run(input) {
              const route = ctx.ui.router.current()
              if (route.type !== "session") return toast.show({ message: "Open a session first", variant: "warning" })
              const session = { sessionID: route.sessionID }
              const request = { location: ctx.location ?? ctx.data.location.default(), signal: controller.signal }
              const argument = input?.trim()
              const fail = (error: unknown) => {
                if (!request.signal.aborted)
                  toast.show({
                    message:
                      typeof error === "object" && error && "message" in error && typeof error.message === "string"
                        ? error.message
                        : "Unable to complete /btw request.",
                    variant: "error",
                    sessionID: route.sessionID,
                  })
              }
              const active = () => {
                const current = ctx.ui.router.current()
                return current.type === "session" && current.sessionID === session.sessionID
              }
              const show = async (question: string, text: string) => {
                if (!active())
                  return toast.show({ sessionID: session.sessionID, message: "Side answer ready", variant: "info" })
                await new Promise<void>((resolve) => {
                  dialog.show(
                    () =>
                      Answer(
                        question,
                        text,
                        () => void browse().catch(fail),
                        async () => {
                          await rpc.include({ ...session, question, text }, request)
                        },
                      ),
                    resolve,
                  )
                  dialog.set({ size: "large", centered: true })
                })
              }
              async function clear() {
                const confirmed = await dialog.confirm({
                  title: "Clear /btw history?",
                  message: "Delete all saved side questions and answers for this session?",
                  label: { confirm: "Clear", cancel: "Cancel" },
                })
                if (!confirmed || request.signal.aborted) return false
                await rpc.clear(session, request)
                if (!request.signal.aborted) toast.show({ message: "Side questions cleared", variant: "success" })
                return true
              }
              async function browse() {
                const items = await rpc.history(session, request)
                if (request.signal.aborted) return
                if (!items.length) return toast.show({ message: "No saved side questions", variant: "info" })
                const date = new Intl.DateTimeFormat(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })
                const options = items.map((item, value) => {
                  return { title: item.question.replace(whitespace, " "), value, footer: date.format(item.time) }
                })
                const content = items.map((item) => `${item.question} ${item.text}`.toLowerCase())
                while (!request.signal.aborted && active()) {
                  let clearing = false
                  const selected = await dialog.select({
                    title: `/btw history · ${items.length}`,
                    placeholder: "Search questions and answers",
                    options,
                    search(query, rows) {
                      const terms = query.toLowerCase().trim().split(whitespace)
                      return rows.filter((row) => terms.every((term) => content[row.value]?.includes(term)))
                    },
                    actions: [
                      {
                        bind: "ctrl+d",
                        title: "Clear all",
                        selection: "none",
                        onTrigger() {
                          clearing = true
                          dialog.clear()
                        },
                      },
                    ],
                  })
                  if (request.signal.aborted) return
                  if (clearing) {
                    if (await clear()) return
                    continue
                  }
                  const item = selected === undefined ? undefined : items[selected]
                  if (item) await show(item.question, item.text)
                  return
                }
              }
              try {
                if (argument === "history") return await browse()
                if (argument === "clear") {
                  await clear()
                  return
                }
                const question =
                  argument || (await dialog.prompt({ title: "/btw", placeholder: "Ask anything" }))?.trim()
                if (!question || request.signal.aborted) return
                setPending((n) => n + 1)
                const { text, saved } = await rpc
                  .ask({ ...session, question }, request)
                  .finally(() => setPending((n) => n - 1))
                if (request.signal.aborted) return
                if (saved === false) toast.show({ message: "Could not save this side question", variant: "warning" })
                await show(question, text)
              } catch (error) {
                fail(error)
              }
            },
          },
        ],
      }
    })
    return async () => {
      controller.abort()
      await clipboard.dispose()
    }
  },
})

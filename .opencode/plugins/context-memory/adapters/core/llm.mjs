// Headless-CLI LLM transport for the adapters.
//
// Outside OpenCode there is no ctx.experimental.generate.text. distill.ts and
// graph/extract.ts only ever call `ctx.experimental.generate.text({ model, prompt })`,
// so we synthesize a ctx-shaped object backed by the agent's own CLI:
//
//   claude-code -> claude -p        (prompt on stdin, answer on stdout)
//   codex       -> codex exec -
//   hermes      -> hermes chat -q
//
// Override everything with CONTEXT_MEMORY_LLM_CMD (prompt still on stdin) and
// CONTEXT_MEMORY_LLM_TIMEOUT_MS (default 120000).

import { spawn } from "node:child_process"
import { llmCmd, llmTimeoutMs } from "./paths.mjs"

export function runHeadless(prompt, agent = "claude-code") {
  const cmd = llmCmd(agent)
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd, { shell: true, stdio: ["pipe", "pipe", "pipe"] })
    } catch (err) {
      reject(err)
      return
    }
    let out = ""
    let errOut = ""
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`headless LLM timed out after ${llmTimeoutMs()}ms (${cmd})`))
    }, llmTimeoutMs())
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (errOut += d))
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error(`headless LLM exited ${code} (${cmd}): ${errOut.slice(0, 400)}`))
    })
    child.stdin.write(prompt)
    child.stdin.end()
  })
}

// ctx-shaped object consumed by distillDigest() and extractNodes().
// `model` is accepted and ignored — the headless CLI picks its own model.
export function makeGenerateCtx(agent = "claude-code") {
  return {
    experimental: {
      generate: {
        text: ({ prompt }) => runHeadless(prompt, agent),
      },
    },
  }
}
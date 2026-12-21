import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

export async function runPromptHookContract(cliEntry, env, cwd) {
  let mode = "ok";
  let posts = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posts.push({ path: req.url, payload: JSON.parse(Buffer.concat(chunks)) });
      if (mode === "stalled") return;
      if (mode === "headers-only") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write("{");
        return;
      }
      if (mode === "redirect" && req.url === "/memwarden/observe") {
        res.writeHead(307, { location: "/replayed" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    } catch {
      res.destroy();
    }
  });
  const baseUrl = await listen(server);
  const refused = createServer();
  const refusedUrl = await listen(refused);
  await new Promise((resolve, reject) => refused.close((err) => err ? reject(err) : resolve()));

  const prompt = JSON.stringify({ session_id: "stdio-only", cwd, prompt: "keep this exact" });
  async function run(label, { body = prompt, open = false, host = "cursor", url = baseUrl } = {}) {
    const started = performance.now();
    const child = spawn(process.execPath, [cliEntry, "hook", "prompt", "--host", host], {
      cwd,
      env: { ...env, MEMWARDEN_URL: url, MEMWARDEN_HOOK_TIMEOUT_MS: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 3000);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") err += String(error);
    });
    child.stdout.setEncoding("utf8").on("data", (s) => { out += s; });
    child.stderr.setEncoding("utf8").on("data", (s) => { err += s; });
    try {
      if (open) child.stdin.write(body);
      else child.stdin.end(body);
      const [code] = await once(child, "close");
      return { label, out, err, code, timedOut, ms: Math.round(performance.now() - started) };
    } finally {
      clearTimeout(timer);
      child.stdin.destroy();
    }
  }

  const observations = [];
  async function check(label, options, expectedPosts) {
    posts = [];
    const result = await run(label, options);
    observations.push({ ...result, postCount: posts.length });
    assert.equal(result.timedOut, false, label);
    assert.equal(result.err, "", label);
    assert.equal(result.code, 0, label);
    assert.equal(result.out, options?.host === "claude-code" ? "" : '{"continue":true}', label);
    assert.equal(posts.length, expectedPosts, label);
  }

  try {
    await check("healthy Cursor", {}, 1);
    assert.equal(posts[0].payload.data.prompt, "keep this exact");
    assert.equal(posts[0].payload.agent, "cursor");
    assert.equal(posts[0].path, "/memwarden/observe");
    await check("healthy Claude Code", { host: "claude-code" }, 1);
    await check("held stdin", { open: true }, 0);
    await check("oversized stdin", {
      body: JSON.stringify({ session_id: "stdio-only", cwd, prompt: "x".repeat(2 * 1024 * 1024) }),
    }, 0);
    await check("large valid prompt", {
      body: JSON.stringify({ session_id: "stdio-only", cwd, prompt: "é".repeat(20_000) }),
    }, 1);
    assert.equal(posts[0].payload.data.prompt, "é".repeat(4000));
    await check("refused", { url: refusedUrl }, 0);
    mode = "stalled";
    await check("stalled response", {}, 1);
    mode = "headers-only";
    await check("held response body", {}, 1);
    mode = "redirect";
    await check("redirect not replayed", {}, 1);
    return observations;
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}

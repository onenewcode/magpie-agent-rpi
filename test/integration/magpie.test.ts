import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

const root = process.env.MAGPIE_TEST_ROOT;
const repo = process.env.MAGPIE_TEST_REPO;
assert.ok(root && repo, "run npm run test:integration to isolate these tests");
const mountedHome = await stat(homedir());
const isolatedHome = await stat(join(root, "home"));
assert.ok(
  mountedHome.dev === isolatedHome.dev && mountedHome.ino === isolatedHome.ino,
  "refusing to change agent files outside the mounted test home; use npm run test:integration",
);
const magpie = join(root, "magpie");
const agentDir = join(homedir(), ".rpi/agent");
const modelPath = join(agentDir, "models.json");
const settingsPath = join(agentDir, "settings.json");
const firstID = "review/vendor/model-a";
const secondID = "review/vendor/model-b";

type Document = Record<string, any>;

async function readJson(path: string): Promise<Document> {
  return JSON.parse(await readFile(path, "utf8")) as Document;
}

async function saveJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value));
}

async function portOf(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve(); });
    server.closeAllConnections();
  });
}

async function unusedPort(): Promise<number> {
  const reservation = createServer();
  const port = await portOf(reservation);
  await closeServer(reservation);
  return port;
}

async function run(binary: string, args: string[], gatewayPort: number): Promise<string> {
  const child = spawn(binary, args, {
    cwd: join(root!, "work"),
    env: { ...process.env, MAGPIE_ADDR: `127.0.0.1:${gatewayPort}` },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const [code, signal] = await once(child, "close");
  assert.equal(code, 0, `${binary} ${args.join(" ")} failed (code: ${code}, signal: ${signal})\n${stdout}\n${stderr}`);
  return stdout;
}

async function fixture(t: TestContext, models?: unknown, settings?: unknown) {
  await rm(join(root!, "data"), { recursive: true, force: true });
  await rm(agentDir, { recursive: true, force: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(root!, ".portable"), "");
  if (models !== undefined) await saveJson(modelPath, models);
  if (settings !== undefined) await saveJson(settingsPath, settings);

  const requests: { path: string; model: string; authorization: string | undefined }[] = [];
  const vendor = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ object: "list", data: ["vendor/model-a", "vendor/model-b", "vendor/model-c"].map((id) => ({ id, object: "model" })) }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as { model: string };
    requests.push({ path: request.url, model: input.model, authorization: request.headers.authorization });
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const chunk = { id: "review-completion", object: "chat.completion.chunk", created: 1, model: input.model };
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "RPI_MAGPIE_OK" }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const vendorPort = await portOf(vendor);
  t.after(() => closeServer(vendor));
  const gatewayPort = await unusedPort();
  const cli = (...args: string[]) => run(magpie, args, gatewayPort);
  await cli("plugin", "add", repo!);
  await cli("provider", "add", "Review", "id=review", `url=http://127.0.0.1:${vendorPort}/v1`, "key=review-test-key", "models=vendor/model-a,vendor/model-b");
  return { cli, gatewayPort, requests };
}

test("Magpie installs the package and writes both files with complete model IDs", async (t) => {
  const { cli, gatewayPort } = await fixture(t);
  assert.match(await cli("models", "rpi"), /review\/vendor\/model-a/);
  await cli("rpi", firstID);
  const config = await readJson(modelPath);
  assert.equal(config.providers.magpie.baseUrl, `http://127.0.0.1:${gatewayPort}/v1`);
  assert.equal(config.providers.magpie.api, "openai-completions");
  assert.equal(typeof config.providers.magpie.apiKey, "string");
  assert.deepEqual(config.providers.magpie.models.map((model: Document) => model.id), [firstID, secondID]);
  assert.deepEqual(await readJson(settingsPath), { defaultProvider: "magpie", defaultModel: firstID });
  await cli("rpi", "default");
  assert.deepEqual(await readJson(modelPath), {});
  assert.deepEqual(await readJson(settingsPath), {});
});

test("existing providers, provider extras, settings types, and managed values restore", async (t) => {
  const models = { providers: {
    custom: { api: "openai-completions", models: [{ id: "own/model" }] },
    magpie: { name: "Original", api: "openai-responses", baseUrl: "http://original.invalid", apiKey: "original-key", models: [{ id: "old" }], headers: { "X-Extra": "keep" }, authHeader: false },
  } };
  const settings = { defaultProvider: "custom", defaultModel: "own/model", theme: "dark", defaultThinkingLevel: "high", custom: [false, null, 42] };
  const { cli } = await fixture(t, models, settings);
  await cli("rpi", firstID);
  const connected = await readJson(modelPath);
  assert.deepEqual(connected.providers.custom, models.providers.custom);
  assert.deepEqual(connected.providers.magpie.headers, models.providers.magpie.headers);
  assert.equal(connected.providers.magpie.authHeader, false);
  await cli("rpi", "default");
  assert.deepEqual(await readJson(modelPath), models);
  assert.deepEqual(await readJson(settingsPath), settings);
  await cli("rpi", secondID);
  await cli("rpi", "default");
  assert.deepEqual(await readJson(modelPath), models);
  assert.deepEqual(await readJson(settingsPath), settings);
});

test("catalog changes sync while a later Magpie model choice survives", async (t) => {
  const { cli } = await fixture(t);
  await cli("rpi", firstID);
  await saveJson(settingsPath, { defaultProvider: "magpie", defaultModel: secondID, theme: "dark" });
  await cli("provider", "models", "review", "vendor/model-b", "vendor/model-c");
  const config = await readJson(modelPath);
  assert.deepEqual(config.providers.magpie.models.map((model: Document) => model.id), [secondID, "review/vendor/model-c"]);
  assert.deepEqual(await readJson(settingsPath), { defaultProvider: "magpie", defaultModel: secondID, theme: "dark" });
});

test("gateway address changes sync alongside a provider catalog update", async (t) => {
  const { cli } = await fixture(t);
  await cli("rpi", firstID);
  const newPort = await unusedPort();
  await run(magpie, ["provider", "models", "review", "vendor/model-a", "vendor/model-b", "vendor/model-c"], newPort);
  assert.equal((await readJson(modelPath)).providers.magpie.baseUrl, `http://127.0.0.1:${newPort}/v1`);
  assert.deepEqual(await readJson(settingsPath), { defaultProvider: "magpie", defaultModel: firstID });
});

test("sync and disconnect preserve a later selection of the user's own provider", async (t) => {
  const { cli } = await fixture(t);
  await cli("rpi", firstID);
  const own = { defaultProvider: "own", defaultModel: "own/model", theme: "dark" };
  await saveJson(settingsPath, own);
  await cli("provider", "models", "review", "vendor/model-b");
  assert.deepEqual(await readJson(settingsPath), own);
  await cli("rpi", "default");
  assert.deepEqual(await readJson(settingsPath), own);
  assert.deepEqual(await readJson(modelPath), {});
});

test("Magpie effort overrides become explicit supported and unsupported levels", async (t) => {
  const { cli } = await fixture(t);
  // Magpie v0.1.5188's CLI accepts levels through max. Unsupported ultra
  // metadata is exercised directly in the module tests.
  await cli("model", "efforts", firstID, "none,high,max");
  await cli("rpi", firstID);
  const model = (await readJson(modelPath)).providers.magpie.models.find((entry: Document) => entry.id === firstID);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" });
  await cli("model", "efforts", firstID, "high,xhigh");
  const updated = (await readJson(modelPath)).providers.magpie.models.find((entry: Document) => entry.id === firstID);
  assert.deepEqual(updated.thinkingLevelMap, {
    off: null, minimal: null, low: null, medium: null, high: "high", xhigh: "xhigh", max: null,
  });
});

for (const action of ["off", "rm"]) {
  test(`plugin ${action} restores startup and removes the managed provider`, async (t) => {
    const settings = { defaultProvider: "own", defaultModel: "original", theme: "dark" };
    const { cli } = await fixture(t, {}, settings);
    await cli("rpi", firstID);
    await cli("plugin", action, repo!);
    assert.deepEqual(await readJson(modelPath), {});
    assert.deepEqual(await readJson(settingsPath), settings);
  });
}

test("a startup write failure rolls back the config files and can reconnect", async (t) => {
  const models = { providers: { own: { api: "openai-completions", models: [{ id: "original" }] } } };
  const { cli } = await fixture(t, models);
  const startupDir = await mkdtemp(join(root!, "startup-failure-"));
  await saveJson(join(startupDir, "settings.json"), {});
  await symlink(join(startupDir, "settings.json"), settingsPath);
  await chmod(startupDir, 0o555);
  t.after(() => chmod(startupDir, 0o755));
  await assert.rejects(cli("rpi", firstID), /settings\.json|permission denied/);
  assert.deepEqual(await readJson(modelPath), models);
  assert.deepEqual(await readJson(settingsPath), {});
  await chmod(startupDir, 0o755);
  await cli("rpi", firstID);
  await cli("rpi", "default");
  assert.deepEqual(await readJson(modelPath), models);
  assert.deepEqual(await readJson(settingsPath), {});
});

test("rpi reads the catalog and default selection and streams through Magpie", {
  skip: !process.env.MAGPIE_TEST_RPI && "set RPI_BINARY to also verify the request chain",
}, async (t) => {
  const { cli, gatewayPort, requests } = await fixture(t);
  await cli("rpi", firstID);
  const server = spawn(magpie, ["serve"], {
    env: { ...process.env, MAGPIE_ADDR: `127.0.0.1:${gatewayPort}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const stopped = once(server, "close");
  t.after(async () => {
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 2_000);
    try {
      server.kill("SIGTERM");
      await stopped;
    } finally {
      clearTimeout(forceKill);
    }
  });
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`, { signal: AbortSignal.timeout(500) });
      await response.arrayBuffer();
      if (response.ok) { ready = true; break; }
    } catch { /* The server has not bound its port yet. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, `Magpie did not start: ${errors}`);
  const rpi = process.env.MAGPIE_TEST_RPI!;
  assert.match(await run(rpi, ["--list-models"], gatewayPort), /review\/vendor\/model-a/);
  const auth = JSON.parse(await run(rpi, ["auth", "check", "--provider", "magpie", "--json"], gatewayPort)) as Document;
  assert.equal(auth.ready, true);
  const common = ["--mini", "--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-tools", "--no-context-files", "--timeout", "10", "--stream-idle-timeout", "5"];
  const explicitOutput = await run(rpi, [...common, "--provider", "magpie", "--model", firstID, "-p", "Reply RPI_MAGPIE_OK"], gatewayPort);
  const defaultOutput = await run(rpi, [...common, "-p", "Reply RPI_MAGPIE_OK"], gatewayPort);
  assert.match(explicitOutput, /RPI_MAGPIE_OK/);
  assert.match(defaultOutput, /RPI_MAGPIE_OK/);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/v1/chat/completions");
    assert.equal(request.model, "vendor/model-a");
    assert.equal(request.authorization, "Bearer review-test-key");
  }
  await saveJson(join(root!, "request-evidence.json"), {
    backend: "local mock; no real supplier request",
    configuredSelection: { provider: "magpie", model: firstID },
    authReady: auth.ready,
    explicitOutput,
    defaultOutput,
    upstreamRequests: requests.map(({ path, model, authorization }) => ({
      path,
      model,
      credentialMatched: authorization === "Bearer review-test-key",
    })),
  });
  t.diagnostic(`Verified two rpi replies containing RPI_MAGPIE_OK; evidence: ${join(root!, "request-evidence.json")}`);
});

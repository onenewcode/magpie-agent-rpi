import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, constants, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "linux", "integration tests require Linux and bubblewrap (bwrap)");
assert.ok(process.env.MAGPIE_BINARY, "set MAGPIE_BINARY to the Magpie executable to test");
const binary = await realpath(process.env.MAGPIE_BINARY);
await access(binary, constants.X_OK);
const rpi = process.env.RPI_BINARY ? await realpath(process.env.RPI_BINARY) : undefined;
if (rpi) await access(rpi, constants.X_OK);

const root = await mkdtemp(join(tmpdir(), "magpie-agent-rpi-integration-"));
await mkdir(join(root, "home"));
await mkdir(join(root, "work"));
const repo = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const testFile = fileURLToPath(new URL("../test/integration/magpie.test.ts", import.meta.url));

// Mount a fresh directory at the existing home path. HOME and CODEX_HOME
// retain their values; the real home, repository, and other files are read
// only or hidden. A new network namespace permits only the local fixture.
const args = [
  "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent",
  "--new-session", "--ro-bind", "/", "/", "--bind", root, root,
  "--bind", join(root, "home"), homedir(),
  "--ro-bind", repo, repo,
  "--ro-bind", binary, join(root, "magpie"),
  "--ro-bind", process.execPath, join(root, "node"),
  "--proc", "/proc", "--dev", "/dev", "--chdir", join(root, "work"),
];
if (rpi) args.push("--ro-bind", rpi, join(root, "rpi"));
args.push(join(root, "node"), "--test", "--test-concurrency=1", testFile);

console.log(`Isolated integration artifacts: ${root}`);
const child = spawn("bwrap", args, {
  stdio: "inherit",
  env: {
    ...process.env,
    MAGPIE_NO_ACCOUNTS: "1",
    MAGPIE_TEST_ROOT: root,
    MAGPIE_TEST_REPO: repo,
    MAGPIE_TEST_RPI: rpi ? join(root, "rpi") : "",
    XDG_CONFIG_HOME: join(homedir(), ".config"),
    XDG_CACHE_HOME: join(homedir(), ".cache"),
    XDG_DATA_HOME: join(homedir(), ".local/share"),
    XDG_STATE_HOME: join(homedir(), ".local/state"),
    RPI_CODING_AGENT_DIR: join(homedir(), ".rpi/agent"),
    RPI_OFFLINE: "1",
  },
});
child.on("error", (error) => {
  console.error(`Cannot start isolated integration tests: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code) => { process.exitCode = code ?? 1; });

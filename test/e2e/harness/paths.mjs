/** Absolute paths of the four repos, resolved from this harness directory. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(HERE, "..", "..", "..", "..");
export const REPOS = {
  core: path.join(ROOT, "ait-core"),
  agent: path.join(ROOT, "ait-agent"),
  pi: path.join(ROOT, "ait-pi"),
  web: path.join(ROOT, "ait-web"),
};

export const AGENT_BIN = path.join(REPOS.agent, "bin", "ait-agent.mjs");
export const PI_AGENT_BIN = path.join(REPOS.pi, "bin", "ait-pi.mjs");
export const VIEWER_BIN = path.join(REPOS.web, "bin", "viewer.mjs");
export const CORE_BIN = path.join(REPOS.core, "dist", "src", "bin.js");
export const CORE_DIST = path.join(REPOS.core, "dist", "src", "index.js");
export const WEB_DIST_INDEX = path.join(REPOS.web, "web", "dist", "index.html");
export const PI_ADAPTER_MODULE = path.join(REPOS.pi, "src", "adapters", "pi.mjs");
export const FAKE_ADAPTER_MODULE = path.join(REPOS.agent, "src", "adapters", "fake.mjs");
export const SCRIPTED_ADAPTER_MODULE = path.join(HERE, "..", "fixtures", "scripted-adapter.mjs");
export const MOCK_PI_SDK = path.join(HERE, "..", "fixtures", "mock-pi-sdk.mjs");

/** macOS /var → /private/var: core rejects symlinked corpus paths. */
export function realTmpDir() {
  return fs.realpathSync(os.tmpdir());
}

import { spawnSync } from "node:child_process";
import fs from "node:fs";

const PLUGIN_ID = "openclaw-supabase-memory";
const PLUGIN_DIR = "/app/plugins/openclaw-supabase-memory";
const CONFIG_PATH = "/data/.openclaw/openclaw.json";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with ${result.status}`);
  }
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function writeConfig(config) {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
}

function ensureConfig() {
  const config = readConfig();
  if (!config) {
    return false;
  }

  config.plugins ??= {};
  config.plugins.entries ??= {};
  config.plugins.entries[PLUGIN_ID] ??= {};
  config.plugins.entries[PLUGIN_ID] = {
    ...config.plugins.entries[PLUGIN_ID],
    enabled: true,
    hooks: {
      ...(config.plugins.entries[PLUGIN_ID].hooks ?? {}),
      allowConversationAccess: true,
      timeoutMs: 30000,
      timeouts: {
        ...(config.plugins.entries[PLUGIN_ID].hooks?.timeouts ?? {}),
        before_prompt_build: 15000,
        agent_end: 30000,
      },
    },
    config: {
      agentId: "main",
      autoRecall: true,
      autoRecordSources: true,
      recallLimit: 6,
      ...(config.plugins.entries[PLUGIN_ID].config ?? {}),
    },
  };

  config.tools ??= {};
  const allow = Array.isArray(config.tools.allow) ? config.tools.allow : [];
  if (!allow.includes(PLUGIN_ID)) {
    config.tools.allow = [...allow, PLUGIN_ID];
  }

  writeConfig(config);
  return true;
}

if (process.env.SUPABASE_MEMORY_PLUGIN === "false") {
  process.exit(0);
}

if (!fs.existsSync(PLUGIN_DIR)) {
  console.warn(`[${PLUGIN_ID}] plugin directory missing; skipping install`);
  process.exit(0);
}

try {
  run("openclaw", ["plugins", "install", "--link", PLUGIN_DIR, "--force"]);
  if (ensureConfig()) {
    console.log(`[${PLUGIN_ID}] installed and enabled`);
  } else {
    console.log(`[${PLUGIN_ID}] installed; config not created yet`);
  }
} catch (err) {
  console.warn(`[${PLUGIN_ID}] install skipped: ${String(err)}`);
}

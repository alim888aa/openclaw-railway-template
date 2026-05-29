import fs from "node:fs";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const PLUGIN_ID = "openclaw-supabase-memory";
const DEFAULT_AGENT_ID = "main";
const DEFAULT_EMBEDDING_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const DEFAULT_EMBEDDING_MODEL = "openai/text-embedding-3-small";

const MemoryKind = [
  "relationship_event",
  "continuity_fact",
  "preference",
  "emotional_pattern",
  "project_context",
  "decision",
  "risk",
  "note",
];

const jsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: MemoryKind },
    subject: { type: "string" },
    body: { type: "string" },
    importance: { type: "number" },
    confidence: { type: "number" },
    occurredAt: { type: "string" },
  },
  required: ["kind", "subject", "body"],
};

function getEnv(name) {
  const value = process.env[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getPluginConfig(event) {
  const value = event?.context?.pluginConfig;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function resolveAgentId(config) {
  return typeof config.agentId === "string" && config.agentId.trim()
    ? config.agentId.trim()
    : DEFAULT_AGENT_ID;
}

function resolveSupabaseUrl() {
  return getEnv("SUPABASE_URL") ?? getEnv("OPENCLAW_SUPABASE_URL");
}

function resolveSupabaseServiceKey() {
  return getEnv("SUPABASE_SERVICE_ROLE_KEY") ?? getEnv("OPENCLAW_SUPABASE_SERVICE_ROLE_KEY");
}

function readVercelKeyFromOpenClawConfig() {
  const stateDir = getEnv("OPENCLAW_STATE_DIR") ?? "/data/.openclaw";
  const configPath = path.join(stateDir, "openclaw.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const configured = parsed?.models?.providers?.["vercel-kimi"]?.apiKey;
    return typeof configured === "string" && configured.trim() ? configured.trim() : undefined;
  } catch {
    return undefined;
  }
}

function resolveEmbeddingConfig() {
  return {
    baseUrl:
      getEnv("SUPABASE_MEMORY_EMBEDDING_BASE_URL") ??
      getEnv("OPENCLAW_MEMORY_EMBEDDING_BASE_URL") ??
      DEFAULT_EMBEDDING_BASE_URL,
    apiKey:
      getEnv("SUPABASE_MEMORY_EMBEDDING_API_KEY") ??
      getEnv("OPENCLAW_MEMORY_EMBEDDING_API_KEY") ??
      getEnv("VERCEL_AI_GATEWAY_API_KEY") ??
      getEnv("AI_GATEWAY_API_KEY") ??
      readVercelKeyFromOpenClawConfig(),
    model:
      getEnv("SUPABASE_MEMORY_EMBEDDING_MODEL") ??
      getEnv("OPENCLAW_MEMORY_EMBEDDING_MODEL") ??
      DEFAULT_EMBEDDING_MODEL,
  };
}

function isConfigured() {
  return Boolean(resolveSupabaseUrl() && resolveSupabaseServiceKey());
}

function supabaseHeaders() {
  const key = resolveSupabaseServiceKey();
  if (!key) {
    throw new Error("missing SUPABASE_SERVICE_ROLE_KEY");
  }
  return {
    apikey: key,
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
    prefer: "return=representation",
  };
}

async function supabaseRequest(pathname, options = {}) {
  const baseUrl = resolveSupabaseUrl();
  if (!baseUrl) {
    throw new Error("missing SUPABASE_URL");
  }
  const url = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const res = await fetch(url, {
    ...options,
    headers: {
      ...supabaseHeaders(),
      ...(options.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Supabase ${res.status}: ${body.slice(0, 500)}`);
  }
  if (res.status === 204) {
    return null;
  }
  return await res.json();
}

async function insertRows(table, rows) {
  return await supabaseRequest(`/rest/v1/${table}`, {
    method: "POST",
    body: JSON.stringify(rows),
  });
}

async function embed(text) {
  const embedding = resolveEmbeddingConfig();
  if (!embedding.apiKey) {
    throw new Error("missing embedding API key");
  }
  const base = embedding.baseUrl.endsWith("/") ? embedding.baseUrl.slice(0, -1) : embedding.baseUrl;
  const res = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${embedding.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: embedding.model,
      input: text,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`embedding ${res.status}: ${body.slice(0, 500)}`);
  }
  const json = await res.json();
  const vector = json?.data?.[0]?.embedding;
  if (!Array.isArray(vector)) {
    throw new Error("embedding response did not include data[0].embedding");
  }
  return vector;
}

function asTextBlock(value) {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((block) =>
      block && typeof block === "object" && block.type === "text" && typeof block.text === "string"
        ? block.text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

function extractMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }
  return messages
    .map((message) => {
      if (!message || typeof message !== "object") {
        return null;
      }
      const role = typeof message.role === "string" ? message.role : "unknown";
      const text = asTextBlock(message.content).trim();
      return text ? { role, text } : null;
    })
    .filter(Boolean);
}

function latestUserText(messages, fallback) {
  const normalized = extractMessages(messages);
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    if (normalized[index].role === "user") {
      return normalized[index].text;
    }
  }
  return typeof fallback === "string" ? fallback : "";
}

function truncate(text, max = 1800) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

async function recordSource({ agentId, sessionKey, runId, messages }) {
  const normalized = extractMessages(messages);
  if (normalized.length === 0) {
    return;
  }
  const excerpt = normalized
    .slice(-6)
    .map((message) => `${message.role}: ${message.text}`)
    .join("\n\n");
  await insertRows("memory_sources", [
    {
      agent_id: agentId,
      source_kind: "session",
      source_uri: runId ? `openclaw:run:${runId}` : "openclaw:run",
      session_key: sessionKey ?? null,
      excerpt: truncate(excerpt, 5000),
      occurred_at: new Date().toISOString(),
    },
  ]);
}

async function saveMemory({ agentId, sessionKey, values }) {
  const sourceRows = await insertRows("memory_sources", [
    {
      agent_id: agentId,
      source_kind: "manual",
      session_key: sessionKey ?? null,
      excerpt: truncate(values.body, 2000),
      occurred_at: values.occurredAt || new Date().toISOString(),
    },
  ]);
  const sourceId = sourceRows?.[0]?.id ?? null;
  const memoryRows = await insertRows("memories", [
    {
      agent_id: agentId,
      kind: values.kind,
      subject: values.subject,
      body: values.body,
      importance: Math.max(1, Math.min(5, Number(values.importance ?? 3))),
      confidence: Math.max(0, Math.min(1, Number(values.confidence ?? 0.7))),
      source_id: sourceId,
      occurred_at: values.occurredAt || null,
      last_seen_at: new Date().toISOString(),
    },
  ]);
  const memory = memoryRows?.[0];
  let embeddingStored = false;
  let embeddingError;
  if (memory?.id) {
    try {
      const vector = await embed(`${values.kind}\n${values.subject}\n${values.body}`);
      await insertRows("memory_embeddings", [{ memory_id: memory.id, embedding: vector }]);
      embeddingStored = true;
    } catch (err) {
      embeddingError = String(err);
    }
  }
  return { memory, embeddingStored, embeddingError };
}

async function searchMemories({ agentId, query, kind, limit }) {
  const vector = await embed(query);
  return await supabaseRequest("/rest/v1/rpc/match_memories", {
    method: "POST",
    body: JSON.stringify({
      query_embedding: vector,
      match_agent_id: agentId,
      match_count: Math.max(1, Math.min(20, Number(limit ?? 8))),
      match_kind: kind || null,
    }),
  });
}

async function listActiveProjects(agentId) {
  const projectsUrl =
    `/rest/v1/projects?agent_id=eq.${encodeURIComponent(agentId)}` +
    "&status=in.(active,paused,unknown)&select=id,slug,name,status,summary,last_touched_at" +
    "&order=last_touched_at.desc.nullslast&limit=8";
  const projects = await supabaseRequest(projectsUrl, { method: "GET" });
  if (!Array.isArray(projects) || projects.length === 0) {
    return [];
  }
  const ids = projects.map((project) => project.id).filter(Boolean);
  const tasks =
    ids.length === 0
      ? []
      : await supabaseRequest(
          `/rest/v1/tasks?project_id=in.(${ids.join(",")})&status=in.(open,next,blocked)&select=project_id,title,status,priority,due_at&order=priority.asc&limit=20`,
          { method: "GET" },
        );
  return projects.map((project) => ({
    ...project,
    tasks: Array.isArray(tasks) ? tasks.filter((task) => task.project_id === project.id) : [],
  }));
}

function formatContext(memories, projects) {
  const lines = [];
  if (Array.isArray(memories) && memories.length > 0) {
    lines.push("Supabase continuity memory:");
    for (const memory of memories.slice(0, 6)) {
      lines.push(
        `- [${memory.kind}] ${memory.subject}: ${truncate(memory.body, 260)} (${Number(
          memory.similarity ?? 0,
        ).toFixed(2)})`,
      );
    }
  }
  if (Array.isArray(projects) && projects.length > 0) {
    lines.push("", "Active project/task memory:");
    for (const project of projects) {
      lines.push(`- ${project.name} (${project.status}): ${truncate(project.summary ?? "", 220)}`);
      for (const task of project.tasks.slice(0, 3)) {
        lines.push(`  - ${task.status}: ${task.title}`);
      }
    }
  }
  return lines.join("\n").trim();
}

function jsonResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "OpenClaw Supabase Memory",
  description: "Supabase-backed relationship, project, task, and semantic memory.",
  register(api) {
    api.registerTool({
      name: "kimi_memory_save",
      description:
        "Save durable relationship, continuity, preference, decision, emotional pattern, risk, note, or project context memory to Supabase.",
      parameters: jsonSchema,
      async execute(_toolCallId, params, ctx) {
        const config = {};
        const agentId = resolveAgentId(config);
        const memory = await saveMemory({ agentId, sessionKey: ctx?.sessionKey, values: params });
        return jsonResult({ ok: true, memory });
      },
    });

    api.registerTool({
      name: "kimi_memory_search",
      description: "Search Supabase semantic memory for relationship continuity, project context, preferences, or prior decisions.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string" },
          kind: { type: "string", enum: MemoryKind },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      async execute(_toolCallId, params) {
        const results = await searchMemories({
          agentId: DEFAULT_AGENT_ID,
          query: params.query,
          kind: params.kind,
          limit: params.limit,
        });
        return jsonResult({ results });
      },
    });

    api.registerTool({
      name: "kimi_project_upsert",
      description: "Create or update a Supabase project memory row.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          slug: { type: "string" },
          name: { type: "string" },
          status: { type: "string", enum: ["active", "paused", "done", "dropped", "unknown"] },
          summary: { type: "string" },
        },
        required: ["slug", "name"],
      },
      async execute(_toolCallId, params) {
        const row = {
          agent_id: DEFAULT_AGENT_ID,
          slug: params.slug,
          name: params.name,
          status: params.status ?? "active",
          summary: params.summary ?? null,
          last_touched_at: new Date().toISOString(),
        };
        const result = await supabaseRequest("/rest/v1/projects?on_conflict=agent_id,slug", {
          method: "POST",
          headers: { prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify([row]),
        });
        return jsonResult({ ok: true, project: result?.[0] ?? null });
      },
    });

    api.registerTool({
      name: "kimi_task_add",
      description: "Add a task to an existing Supabase project by project slug.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          projectSlug: { type: "string" },
          title: { type: "string" },
          status: { type: "string", enum: ["open", "next", "blocked", "done", "dropped"] },
          priority: { type: "number" },
          notes: { type: "string" },
          dueAt: { type: "string" },
        },
        required: ["projectSlug", "title"],
      },
      async execute(_toolCallId, params) {
        const projects = await supabaseRequest(
          `/rest/v1/projects?agent_id=eq.${DEFAULT_AGENT_ID}&slug=eq.${encodeURIComponent(params.projectSlug)}&select=id&limit=1`,
          { method: "GET" },
        );
        const projectId = projects?.[0]?.id;
        if (!projectId) {
          return jsonResult({ ok: false, error: `Project not found: ${params.projectSlug}` });
        }
        const result = await insertRows("tasks", [
          {
            project_id: projectId,
            title: params.title,
            status: params.status ?? "open",
            priority: Math.max(1, Math.min(5, Number(params.priority ?? 3))),
            notes: params.notes ?? null,
            due_at: params.dueAt ?? null,
          },
        ]);
        return jsonResult({ ok: true, task: result?.[0] ?? null });
      },
    });

    api.registerTool({
      name: "kimi_task_list",
      description: "List active Supabase projects and open/next/blocked tasks.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      async execute() {
        return jsonResult({ projects: await listActiveProjects(DEFAULT_AGENT_ID) });
      },
    });

    api.on(
      "before_prompt_build",
      async (event) => {
        if (!isConfigured()) {
          return undefined;
        }
        const config = getPluginConfig(event);
        if (config.autoRecall === false) {
          return undefined;
        }
        const agentId = resolveAgentId(config);
        const query = truncate(latestUserText(event.messages, event.prompt), 1200);
        if (query.length < 5) {
          return undefined;
        }
        try {
          const [memories, projects] = await Promise.all([
            searchMemories({ agentId, query, limit: config.recallLimit ?? 6 }).catch(() => []),
            listActiveProjects(agentId).catch(() => []),
          ]);
          const context = formatContext(memories, projects);
          return context ? { prependContext: context } : undefined;
        } catch (err) {
          api.logger.warn(`${PLUGIN_ID}: recall skipped: ${String(err)}`);
          return undefined;
        }
      },
      { timeoutMs: 15_000 },
    );

    api.on(
      "agent_end",
      async (event, ctx) => {
        if (!isConfigured()) {
          return;
        }
        const config = getPluginConfig(event);
        if (config.autoRecordSources === false || !event.success) {
          return;
        }
        try {
          await recordSource({
            agentId: resolveAgentId(config),
            sessionKey: ctx?.sessionKey,
            runId: event.runId ?? ctx?.runId,
            messages: event.messages,
          });
        } catch (err) {
          api.logger.warn(`${PLUGIN_ID}: source capture skipped: ${String(err)}`);
        }
      },
      { timeoutMs: 30_000 },
    );
  },
});

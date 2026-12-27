import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  TeamCheckpointSchema,
  TeamRequestSchema,
  TeamReviewReportSchema,
  defaultTeamSetup,
  teamText,
} from "./agent-team.js";
import {
  AgentSnapshotPayloadSchema,
  AgentTimelineItemPayloadSchema,
  MutableDaemonConfigPatchSchema,
  OmpProviderManagementSchema,
  OmpProviderAccountOrderUpdateRequestMessageSchema,
  ServerInfoStatusPayloadSchema,
  WSInboundMessageSchema,
  WSHelloMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const LegacySubAgentToolCallSchema = z.object({
  type: z.literal("tool_call"),
  callId: z.string(),
  name: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  error: z.unknown().nullable(),
  detail: z.object({
    type: z.literal("sub_agent"),
    subAgentType: z.string().optional(),
    description: z.string().optional(),
    log: z.string(),
    // Copied from v0.1.65-beta.3: actions was required even though the UI ignored it.
    actions: z.array(
      z.object({
        index: z.number().int().positive(),
        toolName: z.string(),
        summary: z.string().optional(),
      }),
    ),
  }),
});

const LegacyAgentCapabilityFlagsSchema = z.object({
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
});

const LegacyAgentSnapshotPayloadSchema = AgentSnapshotPayloadSchema.extend({
  capabilities: LegacyAgentCapabilityFlagsSchema,
});

describe("wire schema compatibility", () => {
  test("hello parses with and without the project update capability", () => {
    const legacy = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "legacy-client",
      clientType: "mobile",
      protocolVersion: 1,
    });
    const capable = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "capable-client",
      clientType: "mobile",
      protocolVersion: 1,
      capabilities: { project_updates: true },
    });

    expect([legacy, capable]).toEqual([
      {
        type: "hello",
        clientId: "legacy-client",
        clientType: "mobile",
        protocolVersion: 1,
      },
      {
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { project_updates: true },
      },
    ]);
  });

  test("Team presets round-trip opaque credentials and reject non-Codex pins", () => {
    const base = defaultTeamSetup();
    const model = "openai-codex/gpt-5.4";
    const worker = base.workers[0]!;
    const setup = {
      ...base,
      leadAccountId: "12",
      reviewerModelId: model,
      reviewerAccountId: "34",
      workers: [{ ...worker, modelId: model, accountId: "56" }],
    };
    const request = { op: "savePreset", name: "Pinned", expectedRevision: 0, setup };
    const inbound = {
      type: "session",
      message: { type: "agent.team.request", requestId: "setup-preset", input: request },
    };
    expect(WSInboundMessageSchema.parse(inbound)).toEqual(inbound);
    const outbound = {
      type: "session",
      message: {
        type: "agent.team.response",
        payload: {
          requestId: "setup-preset",
          error: null,
          result: {
            kind: "presets",
            revision: 1,
            presets: [{ id: worker.id, name: "Pinned", setup }],
          },
        },
      },
    };
    expect(validateWSOutboundMessage(outbound)).toEqual({ success: true, data: outbound });

    for (const invalidSetup of [
      { ...setup, leadAccountId: "oauth-refresh-token" },
      { ...setup, leadAccountId: "12\n" },
      { ...setup, reviewerModelId: null },
      {
        ...setup,
        workers: [{ ...worker, modelId: model, provider: "antigravity", accountId: "56" }],
      },
    ]) {
      expect(
        WSInboundMessageSchema.safeParse({
          ...inbound,
          message: { ...inbound.message, input: { ...request, setup: invalidSetup } },
        }).success,
      ).toBe(false);
    }
  });

  test("legacy Team setup without pins remains automatic on the wire", () => {
    const worker = defaultTeamSetup().workers[0]!;
    const setup = { workers: [worker] };
    const parsed = WSInboundMessageSchema.parse({
      type: "session",
      message: {
        type: "agent.team.request",
        requestId: "legacy-preset",
        input: { op: "savePreset", name: "Legacy", setup, expectedRevision: 0 },
      },
    });
    expect(parsed).toEqual({
      type: "session",
      message: {
        type: "agent.team.request",
        requestId: "legacy-preset",
        input: { op: "savePreset", name: "Legacy", setup: defaultTeamSetup(), expectedRevision: 0 },
      },
    });
  });

  test("Team messages, notes and review evidence use UTF-8 limits and retain trim semantics", () => {
    const leadId = "00000000-0000-4000-8000-000000000001";
    const send = { op: "sendMessage", leadId, to: "lead" };
    const note = { op: "setNote", leadId, key: "plan" };
    const text = "界".repeat(2730) + "ab";
    const value = ` ${"界".repeat(5460)}abc`;
    expect(TeamRequestSchema.parse({ ...send, text: ` ${text} ` })).toEqual({ ...send, text });
    expect(() => TeamRequestSchema.parse({ ...send, text: text + "x" })).toThrow(
      /message text.*8193 UTF-8 bytes.*8192 UTF-8 bytes.*Shorten.*put_report/,
    );
    expect(TeamRequestSchema.parse({ ...note, value })).toEqual({ ...note, value });
    expect(() => TeamRequestSchema.parse({ ...note, value: value + "x" })).toThrow(
      /note value.*16385 UTF-8 bytes.*16384 UTF-8 bytes/,
    );
    const report = { verdict: "pass", evidence: text + text };
    expect(TeamReviewReportSchema.parse(report)).toEqual(report);
    expect(() =>
      TeamReviewReportSchema.parse({ ...report, evidence: report.evidence + "x" }),
    ).toThrow(/review evidence.*16385 UTF-8 bytes.*16384 UTF-8 bytes/);
    expect(TeamRequestSchema.safeParse({ ...send, text: " " }).success).toBe(false);
    expect(TeamRequestSchema.safeParse({ ...note, value: "" }).success).toBe(false);
    expect(TeamReviewReportSchema.safeParse({ ...report, evidence: " " }).success).toBe(false);
  });

  test("Team text advertises byte limits without directing oversized reports back to reports", () => {
    const report = teamText("report", 4);
    expect(z.toJSONSchema(report).description).toContain("4 UTF-8 bytes");
    const parsed = report.safeParse("abcde");
    if (parsed.success) throw new Error("Expected an oversized report to fail");
    expect(parsed.error.issues[0]?.message).toMatch(
      /report.*5 UTF-8 bytes.*4 UTF-8 bytes.*Shorten it\.$/,
    );
  });

  test("Team checkpoints retain empty fields and bound each field in UTF-8 bytes", () => {
    const empty = { summary: "", nextSteps: "", blocker: null };
    expect(TeamCheckpointSchema.parse(empty)).toEqual(empty);
    const fields = { summary: 8192, nextSteps: 8192, blocker: 4096 };
    for (const [field, bytes] of Object.entries(fields)) {
      const value = "é".repeat(bytes / 2);
      const checkpoint = { ...empty, [field]: value };
      expect(TeamCheckpointSchema.parse(checkpoint)).toEqual(checkpoint);
      expect(TeamCheckpointSchema.safeParse({ ...empty, [field]: value + "x" }).success).toBe(
        false,
      );
    }
  });

  test("Team activity preserves optional page sizes and caps positive integers at 100", () => {
    const activity = { op: "activity", leadId: "00000000-0000-4000-8000-000000000001", cycle: 1 };
    expect(TeamRequestSchema.parse(activity)).toEqual(activity);
    for (const limit of [1, 20, 21, 100, 101, 1000]) {
      expect(TeamRequestSchema.parse({ ...activity, limit })).toEqual({
        ...activity,
        limit: Math.min(limit, 100),
      });
    }
    for (const limit of [0, -1, 1.5, "20"]) {
      expect(TeamRequestSchema.safeParse({ ...activity, limit }).success).toBe(false);
    }
  });

  test("production WebSocket validation keeps the Team account selection capability", () => {
    const message = {
      type: "session",
      message: {
        type: "status",
        payload: {
          status: "server_info",
          serverId: "capable-server",
          hostname: null,
          version: null,
          features: { ompTeamAccountSelection: true },
        },
      },
    };
    expect(validateWSOutboundMessage(message)).toEqual({ success: true, data: message });
  });

  test("server info preserves current features while stripping unknown legacy entries", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "legacy-server",
      features: {
        workspaceGithubClone: true,
        agentTurnIdentity: true,
        backgroundProcesses: true,
      },
    });

    expect(parsed).toEqual({
      status: "server_info",
      serverId: "legacy-server",
      hostname: null,
      version: null,
      features: { agentTurnIdentity: true, backgroundProcesses: true },
    });
  });

  test("assistant timeline message ids are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "old daemon shape",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "old daemon shape",
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "new daemon shape",
        messageId: "msg-1",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "new daemon shape",
      messageId: "msg-1",
    });
  });

  test("task progress fields are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [{ text: "Legacy task", completed: false }],
      }),
    ).toEqual({ type: "todo", items: [{ text: "Legacy task", completed: false }] });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [
          {
            id: "task-1",
            text: "Current task",
            activeForm: "Working on current task",
            status: "in_progress",
            completed: false,
          },
        ],
      }),
    ).toEqual({
      type: "todo",
      items: [
        {
          id: "task-1",
          text: "Current task",
          activeForm: "Working on current task",
          status: "in_progress",
          completed: false,
        },
      ],
    });
  });

  test("sub_agent tool-call payload still parses against the v0.1.65-beta.3 schema", () => {
    const parsed = LegacySubAgentToolCallSchema.parse({
      type: "tool_call",
      callId: "call-sub-agent-1",
      name: "Task",
      status: "completed",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        childSessionId: "child-session-1",
        log: "[Read] README.md",
        actions: [],
      },
    });

    expect(parsed.detail.actions).toEqual([]);
  });

  test("old clients parse agent snapshots with rewind capabilities", () => {
    const parsed = LegacyAgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities).toEqual({
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    });
  });

  test("new clients parse agent snapshots without rewind capabilities", () => {
    const parsed = AgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities.supportsRewindConversation).toBe(false);
    expect(parsed.capabilities.supportsRewindFiles).toBe(false);
    expect(parsed.capabilities.supportsRewindBoth).toBe(false);
  });
  test("OMP provider management accepts legacy and multi-account login providers", () => {
    const base = {
      configPath: "/tmp/models.yml",
      configYaml: "providers: {}\n",
      providerModels: [],
    };

    expect(
      OmpProviderManagementSchema.parse({
        ...base,
        loginProviders: [
          {
            id: "openai-codex",
            name: "OpenAI Codex",
            available: true,
            authenticated: true,
          },
        ],
      }).loginProviders[0]?.accounts,
    ).toBeUndefined();

    expect(
      OmpProviderManagementSchema.parse({
        ...base,
        loginProviders: [
          {
            id: "openai-codex",
            name: "OpenAI Codex",
            available: true,
            authenticated: true,
            accounts: [
              { credentialId: 4, identityKey: "email:alice@example.com|org:personal" },
              { credentialId: 9, identityKey: "email:bob@example.com|org:team" },
            ],
          },
        ],
      }).loginProviders[0]?.accounts,
    ).toEqual([
      { credentialId: 4, identityKey: "email:alice@example.com|org:personal" },
      { credentialId: 9, identityKey: "email:bob@example.com|org:team" },
    ]);
  });
  test("OMP provider management accepts optional per-account quota", () => {
    const parsed = OmpProviderManagementSchema.parse({
      configPath: "/tmp/models.yml",
      configYaml: "providers: {}\n",
      providerModels: [],
      loginProviders: [
        {
          id: "openai-codex",
          name: "OpenAI Codex",
          available: true,
          authenticated: true,
          accounts: [
            {
              credentialId: 4,
              quota: {
                status: "available",
                planLabel: "plus",
                fiveHourUsedPct: 100,
                fiveHourLimitReached: true,
                fiveHourResetsAt: "2026-08-29T05:00:00.000Z",
              },
            },
          ],
        },
      ],
    });

    expect(parsed.loginProviders[0]?.accounts?.[0]?.quota).toMatchObject({
      status: "available",
      fiveHourUsedPct: 100,
      fiveHourLimitReached: true,
    });
  });
  test("daemon config patch carries synchronized OMP account notes", () => {
    expect(
      MutableDaemonConfigPatchSchema.parse({
        ompProviderAccountNotes: { "4": "  personal subscription  " },
      }).ompProviderAccountNotes,
    ).toEqual({ "4": "personal subscription" });
  });

  test("OMP account ordering request preserves credential priority", () => {
    expect(
      OmpProviderAccountOrderUpdateRequestMessageSchema.parse({
        type: "omp.provider.management.accounts.reorder.request",
        providerId: "openai-codex",
        credentialIds: [9, 4],
        requestId: "reorder-1",
      }).credentialIds,
    ).toEqual([9, 4]);
  });
});

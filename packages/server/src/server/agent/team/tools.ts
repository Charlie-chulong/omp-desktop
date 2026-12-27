import { z } from "zod";
import {
  TEAM_LIMITS,
  teamText,
  TeamAgentIdSchema,
  TeamCheckpointSchema,
  TeamReviewReportSchema,
} from "@omp-desktop/protocol/agent-team";
import type { PaseoToolCatalog, PaseoToolDefinition } from "../tools/types.js";
import type { TeamService } from "./service.js";
import { teamDispatchSchema, teamWorkerDispatchSchema } from "./scheduler.js";
import { MAX_REPORTS, REPORT_BYTES, type TeamWorker } from "./store.js";
import {
  TeamNotesSchema,
  TeamNotesToolParameters,
  TeamReadMailboxSchema,
  TeamSendMessageSchema,
  readTeamMailbox,
  readWriteTeamNotes,
  sendTeamMessage,
  teamCapacity,
} from "./communication.js";

export function createTeamToolCatalog(
  service: TeamService,
  leadId: string,
  agentId: string,
  worker?: TeamWorker,
): PaseoToolCatalog {
  const isLead = agentId === leadId;
  const canDelegate = isLead || (worker && !worker.parentWorkerId && worker.role !== "reviewer");
  const tools = new Map<string, PaseoToolDefinition>();
  const define = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    execute: (input: T, signal?: AbortSignal) => Promise<unknown>,
    inputJsonSchema?: PaseoToolDefinition["inputJsonSchema"],
  ): void => {
    tools.set(name, {
      name,
      description,
      inputSchema: schema,
      inputJsonSchema,
      async handler(input, context) {
        context.signal?.throwIfAborted();
        const data = await execute(schema.parse(input), context.signal);
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      },
    });
  };
  define(
    "team_list",
    "Call with {} to inspect Team status, the review gate, and the first page of Workers. Dispatchers also see profiles with optional speed defaults and modelRouting. Only effectiveSpeed confirms a Worker speed. Pass a real workerId from this Team cycle only to get that Worker's details.",
    z
      .object({
        workerId: TeamAgentIdSchema.nullish().describe(
          "A real Worker ID returned by team_list or team_dispatch for this cycle. Omit or pass null to list Workers.",
        ),
        after: z
          .int()
          .nonnegative()
          .nullish()
          .describe("Use the previous team_list nextCursor. Omit or pass null for the first page."),
      })
      .strict(),
    async ({ workerId, after }) => {
      const state = await service.store.read(leadId);
      const cycle = service.authorizeActor(state?.cycle ?? null, leadId, agentId);
      const worker =
        workerId == null ? undefined : cycle.workers.find((candidate) => candidate.id === workerId);
      if (workerId != null && !worker)
        throw new Error(
          "Worker does not belong to this Team cycle. Omit workerId to inspect Team status, profiles, and all Workers.",
        );
      const offset = after ?? 0;
      const rows = await service.project(state!);
      const visible = rows.cycle!.workers;
      return {
        leadId,
        cycle: cycle.number,
        capacity: teamCapacity(cycle),
        reviewGate: rows.cycle!.reviewGate,
        ...(canDelegate && {
          modelRouting: state!.setup.modelRouting,
          routingPolicy:
            state!.setup.modelRouting === "score"
              ? (state!.setup.routingPolicy ?? "balanced")
              : null,
          reviewerName: state!.setup.reviewerName ?? null,
          reviewerProvider: state!.setup.reviewerProvider ?? null,
          reviewerModelId: state!.setup.reviewerModelId ?? null,
          reviewerThinkingOptionId: state!.setup.reviewerThinkingOptionId ?? null,
          profiles: state!.setup.workers,
        }),
        workers: worker
          ? visible.filter((item) => item.id === worker.id)
          : visible.slice(offset, offset + 16),
        nextCursor: !worker && visible.length > offset + 16 ? offset + 16 : null,
      };
    },
  );
  define(
    "team_send_message",
    `Send up to ${TEAM_LIMITS.messageBytes} UTF-8 bytes (~${Math.floor(TEAM_LIMITS.messageBytes / 3)} common Chinese characters). Use a fresh key per message; reuse only for identical retries. Check team_list capacity (${TEAM_LIMITS.messages} messages per cycle). For long shared reports send a summary and team_notes report key. Only Workers sending directly to "lead" may set urgent:true to wake the idle Lead. Ordinary messages do not start or interrupt turns.`,
    TeamSendMessageSchema,
    (input, signal) => sendTeamMessage(service, leadId, agentId, input, signal),
  );
  define(
    "team_read_mailbox",
    `Read your mailbox. Default ${TEAM_LIMITS.pageSize}, capped at ${TEAM_LIMITS.maxPageSize} and a byte budget. Start with {}. While hasMore, pass nextCursor as after.`,
    TeamReadMailboxSchema,
    (input, signal) => readTeamMailbox(service, leadId, agentId, input, signal),
  );
  define(
    "team_notes",
    `Shared with the whole Team this cycle. list returns notes or keys for large collections; get/delete by key; set by key and value (${TEAM_LIMITS.noteBytes} UTF-8 bytes, ${TEAM_LIMITS.notes} keys). For long reports use put_report with a new key and value (${REPORT_BYTES} UTF-8 bytes, ${MAX_REPORTS} immutable reports), list_reports for keys, get_report by key. Omit unused fields or pass null.`,
    TeamNotesSchema,
    (input, signal) => readWriteTeamNotes(service, leadId, agentId, input, signal),
    TeamNotesToolParameters,
  );
  if (worker) {
    define(
      "team_checkpoint",
      "Persist your latest progress, next steps, and blocker (null when none) for team handoff and recovery.",
      TeamCheckpointSchema,
      (checkpoint, signal) => service.saveCheckpoint(leadId, agentId, checkpoint, signal),
    );
    if (worker.role === "reviewer") {
      define(
        "team_submit_review",
        "Submit one independent pass or block verdict with concrete evidence about this delivery revision.",
        TeamReviewReportSchema,
        (report, signal) => service.submitReview(leadId, agentId, report, signal),
      );
    }
  }
  if (canDelegate) {
    define(
      "team_dispatch",
      'Queue bounded assignments as objects, using previously returned Worker IDs for dependencies. Set files to checkout-relative write paths such as "src/index.ts", not absolute paths from native file tools; use files: [] for read-only work. Call team_list with {} for profiles and modelRouting. Use a real profileId from profiles, or omit it or pass null if there is only one profile. Use profileId "auto" with difficulty only if modelRouting is "score". ' +
        (isLead
          ? 'Each assignment may override speed (standard, fast, ultrafast); otherwise use its profile default or retain native behavior if unset. Acceleration may cost more. Only the Lead can assign independent review: set role to "reviewer", a distinct reviewFocus, and files: []. If a dedicated Reviewer is configured, omit profileId or pass null. For ordinary work, omit role and reviewFocus.'
          : "Direct Workers may delegate one layer within their own assignment's file scope and readOnly constraints. Omit role and reviewFocus; only the Lead can assign independent review."),
      isLead ? teamDispatchSchema : teamWorkerDispatchSchema,
      async ({ assignments }, signal) => ({
        assignments: await service.dispatch(leadId, assignments, agentId, signal),
      }),
    );
    define(
      "team_followup",
      "Send a new assignment to a settled Worker you assigned, retaining its model and transcript.",
      z
        .object({
          workerId: TeamAgentIdSchema,
          key: z.string().trim().min(1).max(80),
          assignment: teamText("assignment", TEAM_LIMITS.assignmentBytes),
        })
        .strict(),
      ({ workerId, key, assignment }, signal) =>
        service.followup(leadId, workerId, key, assignment, agentId, signal),
    );
    define(
      "team_cancel_worker",
      "Cancel a Worker and its delegated tasks without stopping the rest of the Team. Non-leaders may only cancel their own children.",
      z
        .object({
          workerId: TeamAgentIdSchema,
        })
        .strict(),
      async ({ workerId }, signal) => {
        await service.cancelWorker(leadId, workerId, agentId, signal);
        return { workerId, canceled: true };
      },
    );
  }
  if (isLead) {
    define(
      "team_wait_for_user",
      "Call with {} when all Workers have settled and you need the user's confirmation, decision, information, or an external action before continuing. State what is needed in your final reply; the next user message resumes this cycle. This is not completion and does not require independent reviews.",
      z.object({}).strict(),
      async (_input, signal) => {
        await service.waitForUser(leadId, signal);
        return { pending: true };
      },
    );
    define(
      "team_finish",
      "Finish the final Team delivery after verifying results and satisfying the review gate, if enabled. Completion is committed only when your current turn ends successfully. Use team_wait_for_user instead for an intermediate decision.",
      z
        .object({
          summary: teamText("summary", TEAM_LIMITS.summaryBytes),
        })
        .strict(),
      async ({ summary }) => {
        await service.finish(leadId, summary);
        return { pending: true };
      },
    );
  }
  return {
    tools,
    getTool: (name) => tools.get(name),
    async executeTool(name, input, context = {}) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown Team tool: ${name}`);
      return tool.handler(input, context);
    },
  };
}

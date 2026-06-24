/**
 * Write tools — anything that mutates state in vibe-marketing.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 * (Phase 2 · Chunk 3).
 *
 * Designed to match the actual vibe-marketing API exactly:
 *   - POST /api/drafts                        → create_draft (lands status='pending')
 *   - POST /api/drafts/[id]/approve           → approve_and_publish_now
 *                                                approve_and_schedule
 *   - POST /api/drafts/[id]/reject            → reject_draft
 *
 * There is NO separate /submit endpoint — POST /api/drafts already creates
 * the draft in status='pending', which IS the submitted state. Naming the
 * MCP tool `submit_for_review` would have been misleading; we just call it
 * `create_draft`.
 *
 * Scheduling: the API has two paths to schedule a draft.
 *   1. POST /api/drafts/[id]/schedule — sets scheduled_for WITHOUT approving.
 *      The cron will not publish it (only approved+scheduled drafts fire).
 *      That's effectively a no-op for users, so we DON'T expose it as a tool.
 *   2. POST /api/drafts/[id]/approve with {scheduleFor: "..."} — approves
 *      AND schedules. This IS what users mean by "schedule a post for X".
 *      That's what `approve_and_schedule` does.
 */

import { z } from 'zod';
import { apiFetch } from '../api.js';

// ---------------------------------------------------------------------------
// Shared input schemas
// ---------------------------------------------------------------------------

const PlatformSchema = z.enum([
  'instagram',
  'tiktok',
  'youtube',
  'linkedin',
  'bluesky',
  'threads',
]);

const ContentTypeSchema = z.enum(['reel', 'photo', 'carousel']);

const MediaItemSchema = z.object({
  url: z.string().url(),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// Tool definitions — the JSON Schema each tool advertises to Claude, plus a
// runtime parser (zod) that gives us safe typing on the handler side.
// ---------------------------------------------------------------------------

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema served to Claude in tools/list. */
  inputSchema: Record<string, unknown>;
  /** Runtime handler — caller passes raw arguments, we parse + execute. */
  handler: (rawArgs: unknown) => Promise<unknown>;
}

// ---- create_draft --------------------------------------------------------

const CreateDraftArgsSchema = z.object({
  contentType: ContentTypeSchema,
  caption: z.string(),
  mediaItems: z.array(MediaItemSchema).min(1, 'At least one media item is required'),
  platforms: z.array(PlatformSchema).min(1, 'At least one platform is required'),
});

const CREATE_DRAFT: ToolDef = {
  name: 'create_draft',
  description:
    "Create a new draft post in the user's Vibe Marketing workspace. The draft lands in 'pending' status awaiting owner approval — it does NOT publish automatically. Use this whenever the user wants to draft a social post. Required: contentType ('reel'|'photo'|'carousel'), caption (string), platforms (array of 'instagram'|'tiktok'|'youtube'|'linkedin'|'bluesky'|'threads'), and mediaItems (array of {url, mimeType, sizeBytes}). For now mediaItems must reference URLs that are already publicly accessible — uploading new files from a chat is not yet supported. After creation, the draft appears in the user's Review queue on vibemarketing.to and they (or you, via approve_and_publish_now / approve_and_schedule) can move it forward.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['contentType', 'caption', 'mediaItems', 'platforms'],
    properties: {
      contentType: {
        type: 'string',
        enum: ['reel', 'photo', 'carousel'],
        description:
          "'reel' = single video. 'photo' = single image. 'carousel' = multiple images shown as a swipeable set.",
      },
      caption: {
        type: 'string',
        description: 'The base caption text for the post.',
      },
      mediaItems: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['url', 'mimeType', 'sizeBytes'],
          properties: {
            url: { type: 'string', description: 'Public URL of the media (image or video).' },
            mimeType: { type: 'string', description: "e.g. 'image/jpeg', 'image/png', 'video/mp4'." },
            sizeBytes: { type: 'integer', minimum: 0 },
          },
        },
      },
      platforms: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'string',
          enum: ['instagram', 'tiktok', 'youtube', 'linkedin', 'bluesky', 'threads'],
        },
        description: 'Which platforms this draft should publish to.',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = CreateDraftArgsSchema.parse(rawArgs);
    return apiFetch('/api/drafts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
  },
};

// ---- approve_and_publish_now ---------------------------------------------

const ApproveAndPublishArgsSchema = z.object({
  draftId: z.string().min(1),
});

const APPROVE_AND_PUBLISH_NOW: ToolDef = {
  name: 'approve_and_publish_now',
  description:
    "Approve a pending draft AND publish it immediately to its target platforms. Owner-only — if the connected user is not the workspace owner this returns a 403. Use this when the user says 'publish this now', 'send it out', or 'go ahead and post'. The draft must currently be in 'pending' status. Returns the updated draft including the per-platform publish results. For scheduled publishing instead, use approve_and_schedule.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['draftId'],
    properties: {
      draftId: {
        type: 'string',
        description:
          'The id of the draft to approve and publish. Find it via list_drafts or get_draft.',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = ApproveAndPublishArgsSchema.parse(rawArgs);
    return apiFetch(`/api/drafts/${encodeURIComponent(args.draftId)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    });
  },
};

// ---- approve_and_schedule ------------------------------------------------

const ApproveAndScheduleArgsSchema = z.object({
  draftId: z.string().min(1),
  scheduledFor: z
    .string()
    .min(1)
    .describe('ISO 8601 datetime, e.g. "2026-07-15T09:00:00-04:00" or "2026-07-15T13:00:00Z".'),
});

const APPROVE_AND_SCHEDULE: ToolDef = {
  name: 'approve_and_schedule',
  description:
    "Approve a pending draft AND schedule it to publish at a future time. Owner-only. Use this when the user wants to queue a post — 'schedule for Friday 9am', 'post next Monday morning', etc. The cron checks scheduled drafts every minute and publishes them at the scheduled time (catching up if the server was down). The scheduledFor value must be an ISO 8601 datetime; use the user's stated timezone if they give one, otherwise the workspace timezone. The draft must currently be in 'pending' status. For immediate publishing, use approve_and_publish_now instead.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['draftId', 'scheduledFor'],
    properties: {
      draftId: {
        type: 'string',
        description: 'The id of the draft to approve and schedule.',
      },
      scheduledFor: {
        type: 'string',
        description:
          'ISO 8601 datetime when the post should publish. Examples: "2026-07-15T09:00:00-04:00" (with timezone offset), "2026-07-15T13:00:00Z" (UTC).',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = ApproveAndScheduleArgsSchema.parse(rawArgs);
    // Validate it parses as a real date so we fail fast with a clear message
    // instead of letting the server reject with a less specific error.
    if (Number.isNaN(new Date(args.scheduledFor).getTime())) {
      throw new Error(
        `scheduledFor must be an ISO 8601 datetime; got "${args.scheduledFor}".`,
      );
    }
    return apiFetch(`/api/drafts/${encodeURIComponent(args.draftId)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduleFor: args.scheduledFor }),
    });
  },
};

// ---- reject_draft --------------------------------------------------------

/**
 * Pre-canned rejection categories. MUST match the server's
 * `drafts_rejection_reason_check` CHECK constraint AND the RejectionReason
 * union in vibe-marketing/src/types/v2.ts (the values are locked there).
 * If you add a value here without changing the schema + types, the server
 * will 500 on insert.
 */
const REJECTION_REASONS = [
  'thumbnail_weak',
  'caption_rewrite',
  'wrong_platform',
  'off_brand',
  'duplicate',
] as const;

const RejectDraftArgsSchema = z.object({
  draftId: z.string().min(1),
  reason: z.enum(REJECTION_REASONS).nullable().optional(),
  comment: z.string().optional(),
});

const REJECT_DRAFT: ToolDef = {
  name: 'reject_draft',
  description:
    "Reject a pending draft so the submitter knows it won't publish. Owner-only. Use when the user says 'reject this', 'this one's no good', or describes a problem with a draft. Optional reason (one of: thumbnail_weak, caption_rewrite, wrong_platform, off_brand, duplicate) and optional free-text comment that explains the rejection — both surface in the employee's view of the draft. Leave reason null and explain via comment if none of the five categories fit. The draft must currently be in 'pending' status. Rejection is undoable via the existing undo journal in the web UI for ~10 seconds after the action.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['draftId'],
    properties: {
      draftId: { type: 'string', description: 'The id of the draft to reject.' },
      reason: {
        type: ['string', 'null'],
        enum: [...REJECTION_REASONS, null],
        description:
          'Optional rejection category. If none fit, set null and explain via comment.',
      },
      comment: {
        type: 'string',
        description: 'Optional free-text explanation. Shown to the submitter.',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = RejectDraftArgsSchema.parse(rawArgs);
    return apiFetch(`/api/drafts/${encodeURIComponent(args.draftId)}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: args.reason ?? null,
        comment: args.comment ?? null,
      }),
    });
  },
};

// ---------------------------------------------------------------------------
// Public list — what index.ts imports and registers.
// ---------------------------------------------------------------------------

export const WRITE_TOOLS: ToolDef[] = [
  CREATE_DRAFT,
  APPROVE_AND_PUBLISH_NOW,
  APPROVE_AND_SCHEDULE,
  REJECT_DRAFT,
];

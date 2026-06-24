/**
 * Read tools — anything that reads state from vibe-marketing.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 * (Phase 2 · Chunk 4).
 *
 * Matched to actual server contracts (read via the source, not invented):
 *   - GET /api/drafts                              → list_drafts
 *   - GET /api/drafts/[id]                          → get_draft
 *   - GET /api/drafts/[id]/audit                    → get_draft_audit
 *   - GET /api/calendar/day/[day]                   → get_calendar_day
 *   - GET /api/calendar/week/[weekStart]            → get_calendar_week
 *   - GET /api/notifications                        → list_notifications
 *
 * Enum/shape values verified against:
 *   - DraftStatus    (src/types/v2.ts:210-217) — 7 values inc. 'failed'
 *   - Platform       (src/types/shared.ts ~40) — 6 platforms
 *   - ContentType    (src/types/shared.ts ~94) — reel|photo|carousel
 *
 * Lesson from Chunk 3 (the `rejection_reason` bug): every enum here is
 * copy-pasted from the source of truth; we never invent values.
 */

import { z } from 'zod';
import { apiFetch } from '../api.js';
import type { ToolDef } from './write.js';

// ---------------------------------------------------------------------------
// Shared enums — copied verbatim from vibe-marketing/src/types/*
// ---------------------------------------------------------------------------

const PLATFORMS = [
  'instagram',
  'tiktok',
  'youtube',
  'linkedin',
  'bluesky',
  'threads',
] as const;

const CONTENT_TYPES = ['reel', 'photo', 'carousel'] as const;

// Includes 'failed' (added when the scheduler shipped) and 'deleted' (soft-delete).
const DRAFT_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'scheduled',
  'published',
  'failed',
  'deleted',
] as const;

const PlatformSchema = z.enum(PLATFORMS);
const ContentTypeSchema = z.enum(CONTENT_TYPES);
const DraftStatusSchema = z.enum(DRAFT_STATUSES);

// ---------------------------------------------------------------------------
// list_drafts — GET /api/drafts with optional filters
// ---------------------------------------------------------------------------

const ListDraftsArgsSchema = z.object({
  status: z.array(DraftStatusSchema).optional(),
  platform: z.array(PlatformSchema).optional(),
  contentType: z.array(ContentTypeSchema).optional(),
  search: z.string().optional(),
  ageDays: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(200).optional(),
  cursor: z.string().optional(),
});

const LIST_DRAFTS: ToolDef = {
  name: 'list_drafts',
  description:
    "List drafts in the user's workspace. Use this whenever the user asks 'what's in my drafts', 'show me pending posts', 'what's scheduled', etc. All filters are optional and AND together. Returns { drafts: Draft[], nextCursor, total } — `total` is the count BEFORE pagination, `drafts` is the current page (default 50, max 200). Pass `cursor` from a previous response to get the next page. Hidden by default: status='deleted' (pass status:['deleted'] explicitly to see soft-deleted rows). Employees see only their own drafts; owners and reviewers see all in the workspace.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      status: {
        type: 'array',
        items: { type: 'string', enum: [...DRAFT_STATUSES] },
        description:
          "Filter by status. Multiple values OR together. Common: ['pending'] for the review queue, ['scheduled'] for the publish queue, ['failed'] for posts the scheduler couldn't publish.",
      },
      platform: {
        type: 'array',
        items: { type: 'string', enum: [...PLATFORMS] },
        description: 'Filter by target platform (any of the listed platforms).',
      },
      contentType: {
        type: 'array',
        items: { type: 'string', enum: [...CONTENT_TYPES] },
        description: 'Filter by content type.',
      },
      search: {
        type: 'string',
        description: 'Case-insensitive substring match against the draft caption.',
      },
      ageDays: {
        type: 'integer',
        minimum: 1,
        description:
          'Only return drafts submitted in the last N days. Useful for "show me what I drafted this week" type queries.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        description: 'Page size, default 50, max 200.',
      },
      cursor: {
        type: 'string',
        description:
          'Opaque pagination cursor. Pass `nextCursor` from the previous response.',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = ListDraftsArgsSchema.parse(rawArgs ?? {});
    const url = new URLSearchParams();
    args.status?.forEach((s) => url.append('status', s));
    args.platform?.forEach((p) => url.append('platform', p));
    args.contentType?.forEach((c) => url.append('contentType', c));
    if (args.search) url.set('search', args.search);
    if (args.ageDays != null) url.set('ageDays', String(args.ageDays));
    if (args.limit != null) url.set('limit', String(args.limit));
    if (args.cursor) url.set('cursor', args.cursor);
    const qs = url.toString();
    return apiFetch(`/api/drafts${qs ? `?${qs}` : ''}`);
  },
};

// ---------------------------------------------------------------------------
// get_draft — GET /api/drafts/[id]
// ---------------------------------------------------------------------------

const GetDraftArgsSchema = z.object({
  draftId: z.string().min(1),
});

const GET_DRAFT: ToolDef = {
  name: 'get_draft',
  description:
    "Fetch a single draft by id. Returns the full Draft including mediaItems, platformOverrides, publish results (if published), and rejection info (if rejected). Use this when the user references a specific draft and you need its full state. Returns 404 if not in the user's workspace or soft-deleted (deleted drafts can be fetched if needed by inspecting the list with status:['deleted']).",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['draftId'],
    properties: {
      draftId: { type: 'string', description: 'The draft id (UUID).' },
    },
  },
  handler: async (rawArgs) => {
    const args = GetDraftArgsSchema.parse(rawArgs);
    return apiFetch(`/api/drafts/${encodeURIComponent(args.draftId)}`);
  },
};

// ---------------------------------------------------------------------------
// get_draft_audit — GET /api/drafts/[id]/audit
// ---------------------------------------------------------------------------

const GET_DRAFT_AUDIT: ToolDef = {
  name: 'get_draft_audit',
  description:
    "Fetch the audit trail for a single draft: who submitted it, when, who approved/rejected/scheduled/published it, with timestamps and actor names. Use this when the user asks 'what happened to this draft', 'who approved this', or wants to debug a publish that didn't fire. Returns an ordered list of audit events.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['draftId'],
    properties: {
      draftId: { type: 'string', description: 'The draft id (UUID).' },
    },
  },
  handler: async (rawArgs) => {
    const args = GetDraftArgsSchema.parse(rawArgs);
    return apiFetch(`/api/drafts/${encodeURIComponent(args.draftId)}/audit`);
  },
};

// ---------------------------------------------------------------------------
// get_calendar_day — GET /api/calendar/day/[day]
// ---------------------------------------------------------------------------

const GetCalendarDayArgsSchema = z.object({
  day: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}$/,
      'day must be YYYY-MM-DD (e.g. "2026-07-15")',
    ),
  status: z.array(DraftStatusSchema).optional(),
  platform: z.array(PlatformSchema).optional(),
});

const GET_CALENDAR_DAY: ToolDef = {
  name: 'get_calendar_day',
  description:
    "Fetch all drafts for a single calendar day (in the workspace's timezone). Use this when the user asks 'what's going out tomorrow', 'show me Friday's posts', or wants to inspect a specific date in the calendar. Returns the full Draft[] for that day, sorted by their effective time (scheduledFor if scheduled, publishedAt if published, submittedAt otherwise). Empty array if no drafts that day (never 404). Optional filters mirror list_drafts.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['day'],
    properties: {
      day: {
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        description: 'Calendar day in YYYY-MM-DD, e.g. "2026-07-15".',
      },
      status: {
        type: 'array',
        items: { type: 'string', enum: [...DRAFT_STATUSES] },
        description: 'Optional status filter, same semantics as list_drafts.',
      },
      platform: {
        type: 'array',
        items: { type: 'string', enum: [...PLATFORMS] },
        description: 'Optional platform filter, same semantics as list_drafts.',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = GetCalendarDayArgsSchema.parse(rawArgs);
    const qs = new URLSearchParams();
    args.status?.forEach((s) => qs.append('status', s));
    args.platform?.forEach((p) => qs.append('platform', p));
    const tail = qs.toString();
    return apiFetch(
      `/api/calendar/day/${encodeURIComponent(args.day)}${tail ? `?${tail}` : ''}`,
    );
  },
};

// ---------------------------------------------------------------------------
// get_calendar_week — GET /api/calendar/week/[weekStart]
// ---------------------------------------------------------------------------

const GetCalendarWeekArgsSchema = z.object({
  weekStart: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}$/,
      'weekStart must be YYYY-MM-DD and must be a Monday',
    ),
  status: z.array(DraftStatusSchema).optional(),
  platform: z.array(PlatformSchema).optional(),
});

const GET_CALENDAR_WEEK: ToolDef = {
  name: 'get_calendar_week',
  description:
    "Fetch the calendar aggregate for one week (Monday → Sunday). Returns `{ weekStart, days: DayAggregate[] }` where `days.length` is exactly 7. Each DayAggregate has per-day counts by status and a sample of drafts, NOT the full list — use get_calendar_day to drill into a specific day. The weekStart MUST be a Monday in YYYY-MM-DD format or the server returns 400. Use this for 'what's my week look like' type queries.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['weekStart'],
    properties: {
      weekStart: {
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        description:
          'Monday of the week, YYYY-MM-DD, e.g. "2026-07-13". Server rejects non-Mondays with 400.',
      },
      status: {
        type: 'array',
        items: { type: 'string', enum: [...DRAFT_STATUSES] },
      },
      platform: {
        type: 'array',
        items: { type: 'string', enum: [...PLATFORMS] },
      },
    },
  },
  handler: async (rawArgs) => {
    const args = GetCalendarWeekArgsSchema.parse(rawArgs);
    const qs = new URLSearchParams();
    args.status?.forEach((s) => qs.append('status', s));
    args.platform?.forEach((p) => qs.append('platform', p));
    const tail = qs.toString();
    return apiFetch(
      `/api/calendar/week/${encodeURIComponent(args.weekStart)}${tail ? `?${tail}` : ''}`,
    );
  },
};

// ---------------------------------------------------------------------------
// list_notifications — GET /api/notifications
// ---------------------------------------------------------------------------

const ListNotificationsArgsSchema = z.object({
  unsurfacedOnly: z.boolean().optional(),
});

const LIST_NOTIFICATIONS: ToolDef = {
  name: 'list_notifications',
  description:
    "List the current user's notifications (notifications are per-user, scoped to the user's workspace). Use this for 'do I have any notifications', 'what got rejected recently', 'show me the bell' type queries. Returns a Notification[] sorted by creation time (newest first), capped at 200 rows. Pass unsurfacedOnly:true to return only ones the user hasn't seen yet (the equivalent of the unread bell badge).",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      unsurfacedOnly: {
        type: 'boolean',
        description:
          'If true, only return notifications the user has not yet seen in the UI. Default false (returns all).',
      },
    },
  },
  handler: async (rawArgs) => {
    const args = ListNotificationsArgsSchema.parse(rawArgs ?? {});
    const qs = args.unsurfacedOnly ? '?unsurfacedOnly=true' : '';
    return apiFetch(`/api/notifications${qs}`);
  },
};

// ---------------------------------------------------------------------------
// Public list
// ---------------------------------------------------------------------------

export const READ_TOOLS: ToolDef[] = [
  LIST_DRAFTS,
  GET_DRAFT,
  GET_DRAFT_AUDIT,
  GET_CALENDAR_DAY,
  GET_CALENDAR_WEEK,
  LIST_NOTIFICATIONS,
];

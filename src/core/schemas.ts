import { z } from "zod";
import {
  DEFAULT_PRIORITY,
  DEFAULT_SCENE,
  EXPORT_FORMATS,
  MEMORY_TYPES,
  TOKEN_PERMISSIONS,
  WILDCARD_SCENE,
} from "./types.js";

// Reject ASCII control characters (including CR, LF, TAB, NUL) in labels and scenes.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

function nfcTextSchema(maxLength: number) {
  return z
    .string()
    .transform((value) => value.normalize("NFC").trim())
    .pipe(z.string().min(1).max(maxLength));
}

export const memoryTypeSchema = z.enum(MEMORY_TYPES);
export const tokenPermissionSchema = z.enum(TOKEN_PERMISSIONS);
export const exportFormatSchema = z.enum(EXPORT_FORMATS);

export const idSchema = z
  .string()
  .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
    message: "ID cannot contain control characters",
  })
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(128));

export const contentSchema = nfcTextSchema(10_000);
export const prioritySchema = z.number().int().min(1).max(100);

export const labelSchema = z
  .string()
  .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
    message: "Label cannot contain control characters",
  })
  .transform((value) => value.normalize("NFC").trim())
  .pipe(z.string().min(1).max(100));

/** Parses ISO-8601 timestamps with timezone and normalizes them to canonical UTC. */
export const isoDateTimeSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

// Disallow wildcard "*" as a concrete memory scene to avoid ambiguity with token scopes.
export const sceneSchema = labelSchema.refine(
  (value) => value !== WILDCARD_SCENE,
  { message: 'Scene name cannot be "*"' },
);

export const allowedSceneSchema = labelSchema;
export const allowedScenesSchema = z.array(allowedSceneSchema).min(1).max(100);

export const rememberInputSchema = z.strictObject({
  content: contentSchema.describe(
    "Memory content to store (1-10,000 characters, trimmed NFC; secrets are rejected).",
  ),
  type: memoryTypeSchema
    .default("fact")
    .describe(
      "Memory category: fact, decision, project, or persona (default: fact).",
    ),
  scene: sceneSchema
    .default(DEFAULT_SCENE)
    .describe(
      'Context scene name (1-100 characters, no control characters, cannot be "*"; default: General).',
    ),
  priority: prioritySchema
    .default(DEFAULT_PRIORITY)
    .describe("Importance priority integer from 1 to 100 (default: 85)."),
  device: labelSchema
    .optional()
    .describe(
      "Optional source device label (1-100 characters, no control characters).",
    ),
  client: labelSchema
    .optional()
    .describe(
      "Optional MCP client label (1-100 characters, no control characters).",
    ),
  supersedes: idSchema
    .optional()
    .describe(
      "Optional ID of an existing memory in an allowed scene that this new memory replaces/supersedes.",
    ),
});

export const recallInputSchema = z.strictObject({
  query: nfcTextSchema(500).describe(
    "Search query in Vietnamese, English, or mixed text (1-500 characters).",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(5)
    .describe("Maximum number of results to return (integer 1-50, default: 5)."),
  scene: sceneSchema
    .optional()
    .describe(
      'Optional strict scene filter (1-100 characters, no control characters, cannot be "*").',
    ),
  current_scene: sceneSchema
    .optional()
    .describe(
      'Optional active scene to boost in ranking without excluding other allowed scenes (1-100 characters, no control characters, cannot be "*").',
    ),
  type: memoryTypeSchema
    .optional()
    .describe(
      "Optional memory category filter: fact, decision, project, or persona.",
    ),
  device: labelSchema
    .optional()
    .describe(
      "Optional device label filter (1-100 characters, no control characters).",
    ),
  include_superseded: z
    .boolean()
    .default(false)
    .describe("Include memories marked as superseded (default: false)."),
});

export const listMemoriesInputSchema = z.strictObject({
  scene: sceneSchema
    .optional()
    .describe(
      'Optional scene filter (1-100 characters, no control characters, cannot be "*").',
    ),
  type: memoryTypeSchema
    .optional()
    .describe(
      "Optional memory category filter: fact, decision, project, or persona.",
    ),
  device: labelSchema
    .optional()
    .describe(
      "Optional device label filter (1-100 characters, no control characters).",
    ),
  include_superseded: z
    .boolean()
    .default(false)
    .describe("Include memories marked as superseded (default: false)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Page size (integer 1-100, default: 20)."),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Number of records to skip for pagination (integer >= 0, default: 0)."),
});

export const updateMemoryInputSchema = z
  .strictObject({
    id: idSchema.describe(
      "ID of the memory to update (1-128 characters, no control characters).",
    ),
    content: contentSchema
      .optional()
      .describe(
        "Replacement memory content (1-10,000 characters, trimmed NFC; secrets are rejected).",
      ),
    type: memoryTypeSchema
      .optional()
      .describe(
        "Replacement memory category: fact, decision, project, or persona.",
      ),
    scene: sceneSchema
      .optional()
      .describe(
        'Target scene name to move the memory into (1-100 characters, no control characters, cannot be "*").',
      ),
    priority: prioritySchema
      .optional()
      .describe("Replacement priority integer from 1 to 100."),
    superseded_by: idSchema
      .nullable()
      .optional()
      .describe(
        "Mark this memory as superseded by another memory ID in an allowed scene, or pass null to clear the superseded mark.",
      ),
  })
  .refine(
    (data) =>
      data.content !== undefined ||
      data.type !== undefined ||
      data.scene !== undefined ||
      data.priority !== undefined ||
      data.superseded_by !== undefined,
    { message: "At least one field to update must be provided" },
  )
  .refine(
    (data) => data.superseded_by == null || data.superseded_by !== data.id,
    {
      message: "A memory cannot supersede itself",
      path: ["superseded_by"],
    },
  );

export const forgetMemoryInputSchema = z
  .strictObject({
    id: idSchema
      .optional()
      .describe(
        "Exact memory ID to delete (1-128 characters, no control characters). Provide either id or keyword, not both.",
      ),
    keyword: nfcTextSchema(200)
      .optional()
      .describe(
        "Case-insensitive accented keyword to preview matching memories without deleting (1-200 characters). Provide either id or keyword, not both.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .describe(
        "Maximum preview matches to return when searching by keyword (integer 1-50, default: 20).",
      ),
  })
  .refine(
    (data) => (data.id !== undefined) !== (data.keyword !== undefined),
    {
      message:
        "Provide exactly one of id (to delete) or keyword (to preview matches)",
    },
  );

export const getPersonaInputSchema = z.strictObject({
  scene: sceneSchema
    .optional()
    .describe(
      'Optional scene filter (1-100 characters, no control characters, cannot be "*"). Omit to return deduplicated persona entries across all allowed scenes.',
    ),
  include_superseded: z
    .boolean()
    .default(false)
    .describe("Include persona entries marked as superseded (default: false)."),
});

export const memoryStatusInputSchema = z.strictObject({});

// Export returns content in the response and never accepts a server filesystem path.
export const exportMemoryInputSchema = z.strictObject({
  format: exportFormatSchema
    .default("json")
    .describe("Export format returned inline in the response: json or markdown (default: json)."),
  scene: sceneSchema
    .optional()
    .describe(
      'Optional scene filter (1-100 characters, no control characters, cannot be "*").',
    ),
});

// Preserve optional id & superseded_by links on import while staying backward-compatible with legacy exports.
export const importMemoryItemSchema = z.object({
  id: idSchema
    .optional()
    .describe("Optional source memory ID used to remap superseded_by links during import."),
  content: contentSchema.describe(
    "Memory content to import (1-10,000 characters, trimmed NFC; secrets are blocked).",
  ),
  type: memoryTypeSchema
    .default("fact")
    .describe("Memory category: fact, decision, project, or persona (default: fact)."),
  scene: sceneSchema
    .default(DEFAULT_SCENE)
    .describe(
      'Context scene name (1-100 characters, no control characters, cannot be "*"; default: General).',
    ),
  priority: prioritySchema
    .default(DEFAULT_PRIORITY)
    .describe("Importance priority integer from 1 to 100 (default: 85)."),
  device: labelSchema
    .nullable()
    .optional()
    .describe(
      "Optional source device label (1-100 characters, no control characters, or null).",
    ),
  client: labelSchema
    .nullable()
    .optional()
    .describe(
      "Optional MCP client label (1-100 characters, no control characters, or null).",
    ),
  superseded_by: idSchema
    .nullable()
    .optional()
    .describe(
      "Optional ID of the replacement memory that superseded this item (or null).",
    ),
  created_at: isoDateTimeSchema
    .optional()
    .describe("Optional ISO-8601 timestamp with timezone offset."),
  updated_at: isoDateTimeSchema
    .optional()
    .describe("Optional ISO-8601 timestamp with timezone offset."),
});

// Import accepts OwnBrain JSON payloads only (including direct export_memory output)
// and never accepts a server filesystem path.
export const importMemoryInputSchema = z.strictObject({
  version: z
    .literal(1)
    .optional()
    .describe("Optional OwnBrain export format version (must be 1)."),
  exported_at: isoDateTimeSchema
    .optional()
    .describe("Optional ISO-8601 timestamp with timezone offset from an OwnBrain export."),
  memories: z
    .array(importMemoryItemSchema)
    .min(1)
    .max(20_000)
    .describe(
      "Array of OwnBrain memory objects to import (1-20,000 items; each content 1-10,000 characters, scene/device/client 1-100 characters).",
    ),
});

export const clearMemoryInputSchema = z.strictObject({
  confirm: z
    .literal(true)
    .describe(
      "Explicit confirmation flag; must be true to delete memories (device tokens are preserved).",
    ),
  scene: sceneSchema
    .optional()
    .describe(
      'Optional scene name (1-100 characters, case-insensitive, cannot be "*") to clear only that scene instead of all memories.',
    ),
});

export const createTokenInputSchema = z
  .strictObject({
    name: labelSchema,
    allowed_scenes: allowedScenesSchema,
    permissions: tokenPermissionSchema,
    expires_at: isoDateTimeSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.permissions === "admin") {
      if (
        data.allowed_scenes.length !== 1 ||
        data.allowed_scenes[0] !== WILDCARD_SCENE
      ) {
        ctx.addIssue({
          code: "custom",
          message: 'Admin tokens must have allowed_scenes set to ["*"]',
          path: ["allowed_scenes"],
        });
      }
      return;
    }

    if (!data.expires_at) {
      ctx.addIssue({
        code: "custom",
        message: "Non-admin tokens must specify expires_at",
        path: ["expires_at"],
      });
    }
  });

export type RememberInput = z.infer<typeof rememberInputSchema>;
export type RecallInput = z.infer<typeof recallInputSchema>;
export type ListMemoriesInput = z.infer<typeof listMemoriesInputSchema>;
export type UpdateMemoryInput = z.infer<typeof updateMemoryInputSchema>;
export type ForgetMemoryInput = z.infer<typeof forgetMemoryInputSchema>;
export type GetPersonaInput = z.infer<typeof getPersonaInputSchema>;
export type MemoryStatusInput = z.infer<typeof memoryStatusInputSchema>;
export type ExportMemoryInput = z.infer<typeof exportMemoryInputSchema>;
export type ImportMemoryItem = z.infer<typeof importMemoryItemSchema>;
export type ImportMemoryInput = z.infer<typeof importMemoryInputSchema>;
export type ClearMemoryInput = z.infer<typeof clearMemoryInputSchema>;
export type CreateTokenInput = z.infer<typeof createTokenInputSchema>;

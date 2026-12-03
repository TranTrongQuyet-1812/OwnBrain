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
  content: contentSchema,
  type: memoryTypeSchema.default("fact"),
  scene: sceneSchema.default(DEFAULT_SCENE),
  priority: prioritySchema.default(DEFAULT_PRIORITY),
  device: labelSchema.optional(),
  client: labelSchema.optional(),
});

export const recallInputSchema = z.strictObject({
  query: nfcTextSchema(500),
  limit: z.number().int().min(1).max(50).default(5),
  scene: sceneSchema.optional(),
  current_scene: sceneSchema.optional(),
  type: memoryTypeSchema.optional(),
  device: labelSchema.optional(),
});

export const listMemoriesInputSchema = z.strictObject({
  scene: sceneSchema.optional(),
  type: memoryTypeSchema.optional(),
  device: labelSchema.optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
});

export const updateMemoryInputSchema = z
  .strictObject({
    id: idSchema,
    content: contentSchema.optional(),
    type: memoryTypeSchema.optional(),
    scene: sceneSchema.optional(),
    priority: prioritySchema.optional(),
  })
  .refine(
    (data) =>
      data.content !== undefined ||
      data.type !== undefined ||
      data.scene !== undefined ||
      data.priority !== undefined,
    { message: "At least one field to update must be provided" },
  );

export const forgetMemoryInputSchema = z
  .strictObject({
    id: idSchema.optional(),
    keyword: nfcTextSchema(200).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .refine(
    (data) => (data.id !== undefined) !== (data.keyword !== undefined),
    {
      message:
        "Provide exactly one of id (to delete) or keyword (to preview matches)",
    },
  );

export const getPersonaInputSchema = z.strictObject({
  scene: sceneSchema.optional(),
});

export const memoryStatusInputSchema = z.strictObject({});

// Export returns content in the response and never accepts a server filesystem path.
export const exportMemoryInputSchema = z.strictObject({
  format: exportFormatSchema.default("json"),
  scene: sceneSchema.optional(),
});

// Strip derived export metadata (such as id or content_hash) so exported JSON can be re-imported directly.
export const importMemoryItemSchema = z.object({
  content: contentSchema,
  type: memoryTypeSchema.default("fact"),
  scene: sceneSchema.default(DEFAULT_SCENE),
  priority: prioritySchema.default(DEFAULT_PRIORITY),
  device: labelSchema.nullable().optional(),
  client: labelSchema.nullable().optional(),
  created_at: isoDateTimeSchema.optional(),
  updated_at: isoDateTimeSchema.optional(),
});

// Import accepts OwnBrain JSON payloads only (including direct export_memory output)
// and never accepts a server filesystem path.
export const importMemoryInputSchema = z.strictObject({
  version: z.literal(1).optional(),
  exported_at: isoDateTimeSchema.optional(),
  memories: z.array(importMemoryItemSchema).min(1).max(5_000),
});

export const clearMemoryInputSchema = z.strictObject({
  confirm: z.literal(true),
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

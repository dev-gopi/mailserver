import { z } from "zod";

export const loginSchema = z.object({
  username: z.string().min(1, "Username is required").max(64),
  password: z.string().min(1, "Password is required").max(256),
  captchaId: z.string().min(1, "CAPTCHA verification is required"),
  captchaAnswer: z.string().min(1, "Please enter the CAPTCHA text").max(16)
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(14, "Administrator password must be at least 14 characters").max(128)
});

export const profileAvatarSchema = z.object({
  // The UI downscales images before upload. Keeping the stored data URI bounded
  // prevents a profile preference from becoming a database or request-size sink.
  avatarData: z.string()
    .max(24 * 1024, "Profile photo must be 24 KB or smaller")
    .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/, "Profile photo must be a PNG, JPEG, or WebP image"),
});

export const companyUpdateSchema = z.object({
  name: z.string().min(2, "Company name must be at least 2 characters").max(120),
  legalName: z.string().max(180).optional().nullable(),
  supportEmail: z.string().email("Invalid email format").optional().nullable(),
  address: z.string().max(1000).optional().nullable(),
  timezone: z.string().min(1, "Timezone is required").max(80).refine((value) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, "Invalid IANA timezone")
});

export const domainCreateSchema = z.object({
  name: z.string()
    .min(3, "Domain name too short")
    .max(253, "Domain name too long")
    .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i, "Invalid domain name format (e.g. example.com)")
});

export const domainPatchSchema = z.object({
  active: z.boolean({ message: "active boolean is required" })
});

export const mailboxCreateSchema = z.object({
  address: z.string().email("Invalid mailbox email address"),
  displayName: z.string().max(120, "Display name cannot exceed 120 characters").optional().nullable(),
  password: z.string().min(12, "Password must be at least 12 characters"),
  quotaBytes: z.number().int().positive("Quota must be a positive integer in bytes").optional().nullable()
});

export const mailboxPatchSchema = z.object({
  active: z.boolean().optional(),
  password: z.string().min(12, "Password must be at least 12 characters").optional(),
  displayName: z.string().max(120).optional().nullable(),
  quotaBytes: z.number().int().positive().optional().nullable()
});

export const mailboxTestAuthSchema = z.object({
  password: z.string().min(1, "Password is required").max(256)
});

export const mailboxChangePasswordSchema = z.object({
  email: z.string().trim().email("A valid email address is required").max(254),
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(12, "New password must be at least 12 characters").max(128)
});

export const mailboxIdParamSchema = z.object({
  id: z.coerce.number().int().positive("Invalid mailbox ID")
});

const autoReplyFields = {
  enabled: z.boolean(),
  subject: z.string().trim().min(1, "Subject is required").max(200, "Subject cannot exceed 200 characters"),
  body: z.string().trim().max(10000, "Message body cannot exceed 10,000 characters"),
  startAt: z.string().datetime({ offset: true }).optional().nullable(),
  endAt: z.string().datetime({ offset: true }).optional().nullable(),
  replyIntervalDays: z.coerce.number().int().min(1, "Reply interval must be at least 1 day").max(365, "Reply interval cannot exceed 365 days").optional().default(1)
};

function validateAutoReplyConstraints(
  data: { enabled: boolean; body: string; startAt?: string | null; endAt?: string | null },
  ctx: z.RefinementCtx
) {
  if (data.enabled && !data.body.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["body"],
      message: "Auto-reply message is required when auto-reply is enabled"
    });
  }
  if (data.startAt && data.endAt && new Date(data.endAt) <= new Date(data.startAt)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endAt"],
      message: "End date must be after start date"
    });
  }
}

export const autoReplyUpdateSchema = z.object(autoReplyFields).superRefine(validateAutoReplyConstraints);

export const mailboxSelfAutoReplyLookupSchema = z.object({
  email: z.string().trim().email("A valid email address is required").max(254),
  password: z.string().min(1, "Password is required").max(256)
});

export const mailboxSelfAutoReplyUpdateSchema = z.object({
  email: z.string().trim().email("A valid email address is required").max(254),
  password: z.string().min(1, "Password is required").max(256),
  ...autoReplyFields
}).superRefine(validateAutoReplyConstraints);

const safeHttpUrlSchema = z
  .string()
  .trim()
  .url("Invalid URL")
  .max(500)
  .refine((value) => /^https?:\/\//i.test(value), "URL must use http:// or https://");

export const mailboxPasswordNotifyBodySchema = z.object({
  customMessage: z.string().trim().max(2000).optional(),
  changePasswordUrl: safeHttpUrlSchema.optional()
}).optional().default({});

export const mailboxPasswordBulkNotifySchema = z.object({
  mailboxIds: z.array(z.coerce.number().int().positive()).min(1, "Select at least one mailbox").max(200, "Bulk notifications are limited to 200 mailboxes at a time").optional(),
  customMessage: z.string().trim().max(2000).optional(),
  changePasswordUrl: safeHttpUrlSchema.optional()
}).optional().default({});

export const aliasCreateSchema = z.object({
  source: z.string().email("Invalid source email address"),
  destination: z.string().email("Invalid destination email address")
});

export const aliasPatchSchema = z.object({
  active: z.boolean({ message: "active boolean is required" })
});

export const groupIdParamSchema = z.object({
  id: z.coerce.number().int().positive("Invalid group ID")
});

export const groupCreateSchema = z.object({
  address: z.string().trim().email("Invalid group email address").max(254),
  name: z.string().trim().max(120, "Group name cannot exceed 120 characters").optional().nullable(),
  description: z.string().trim().max(500, "Description cannot exceed 500 characters").optional().nullable(),
  members: z.array(z.string().trim().email("Invalid member email address").max(254)).max(500, "A group can have at most 500 members").optional().default([])
});

export const groupUpdateSchema = z.object({
  name: z.string().trim().max(120, "Group name cannot exceed 120 characters").optional().nullable(),
  description: z.string().trim().max(500, "Description cannot exceed 500 characters").optional().nullable(),
  active: z.boolean().optional(),
  members: z.array(z.string().trim().email("Invalid member email address").max(254)).max(500, "A group can have at most 500 members").optional()
}).refine(
  (value) => value.name !== undefined || value.description !== undefined || value.active !== undefined || value.members !== undefined,
  "At least one group attribute must be provided"
);

export const listPaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional()
});

export const testSmtpSchema = z.object({
  recipient: z.string().email("Valid recipient email is required"),
  sender: z.string().email("Valid sender email is required").optional(),
  subject: z.string().min(1, "Subject is required").max(200).refine((value) => !/[\r\n]/.test(value), "Subject cannot contain line breaks"),
  body: z.string().min(1, "Body is required").max(10000)
});

export const testSpamSchema = z.object({
  content: z.string().min(1, "Email message content is required").max(256 * 1024, "Message is too large for an interactive scan")
});

export const deliverabilityQuerySchema = z.object({
  domain: z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*\.)[a-z]{2,}$/i, "Invalid domain").optional()
});

export const clientConfigQuerySchema = z.object({
  email: z.string().email("Invalid email address").optional(),
  domain: z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i, "Invalid domain").optional(),
  format: z.enum(["json", "xml"]).optional()
});

export const mfaVerifySchema = z.object({
  mfaToken: z.string().min(1, "MFA session token is required"),
  code: z.string().regex(/^\d{6}$/, "TOTP code must be 6 digits").optional(),
  recoveryCode: z.string().min(4, "Recovery code is too short").max(32).optional()
}).refine((data) => Boolean(data.code || data.recoveryCode), {
  message: "Either verification code or recovery code must be provided"
});

export const resetPasswordSchema = z.object({
  username: z.string().min(1, "Username is required"),
  recoveryCode: z.string().min(4, "Recovery code is required"),
  newPassword: z.string().min(14, "Administrator password must be at least 14 characters").max(128)
});

export const totpEnableSchema = z.object({
  secret: z.string().min(16, "Invalid TOTP secret key"),
  code: z.string().regex(/^\d{6}$/, "Verification code must be 6 digits"),
  recoveryCodes: z.array(z.string()).min(1, "Recovery codes required")
});

export const passwordConfirmSchema = z.object({
  password: z.string().min(1, "Current password is required")
});

export const passkeyRegisterSchema = z.object({
  challengeId: z.string().min(1, "Challenge ID is required"),
  credential: z.object({
    id: z.string().min(1, "Credential ID is required"),
    rawId: z.string().min(1, "Credential raw ID is required"),
    type: z.literal("public-key"),
    response: z.record(z.string(), z.any())
  }),
  name: z.string().max(80).optional()
});

export const passkeyLoginVerifySchema = z.object({
  challengeId: z.string().min(1, "Challenge ID is required"),
  credential: z.object({
    id: z.string().min(1, "Credential ID is required"),
    rawId: z.string().min(1, "Credential raw ID is required"),
    type: z.literal("public-key"),
    response: z.record(z.string(), z.any())
  })
});

export const backupSettingsSchema = z.object({
  auto_backup_enabled: z.boolean().optional(),
  interval_seconds: z.number().int().min(1800, "Interval must be at least 30 minutes").max(2592000).optional(),
  retention_days: z.number().int().min(1, "Retention must be at least 1 day").max(365).optional(),
  include_database: z.boolean().optional(),
  include_maildata: z.boolean().optional(),
  compression_level: z.enum(["gzip", "tar"]).optional(),
  storage_path: z.string().max(255).optional()
});

export const sessionIdParamSchema = z.object({ id: z.string().uuid("Session ID must be a UUID") });

export const administratorCreateSchema = z.object({
  username: z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9._-]+$/, "Username may contain letters, numbers, dots, underscores and hyphens"),
  password: z.string().min(14, "Administrator password must be at least 14 characters").max(128),
  role: z.enum(["owner", "admin", "viewer"])
});

export const administratorUpdateSchema = z.object({
  role: z.enum(["owner", "admin", "viewer"]).optional(),
  active: z.boolean().optional()
}).refine((value) => value.role !== undefined || value.active !== undefined, "At least one administrator attribute must be provided");

export const administratorIdParamSchema = z.object({ id: z.coerce.number().int().positive() });

export const quarantineQueueIdSchema = z.string().min(5).max(64).regex(/^[A-Za-z0-9]+$/, "Invalid Postfix queue ID");

export const quarantineQueueIdParamSchema = z.object({
  queueId: quarantineQueueIdSchema
});

export const quarantineListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});

export const quarantineNotifyBodySchema = z.object({
  customMessage: z.string().trim().max(2000).optional()
}).optional().default({});

export const quarantineBulkSchema = z.object({
  queueIds: z.array(quarantineQueueIdSchema).min(1, "Select at least one quarantined message").max(100, "Bulk actions are limited to 100 messages at a time")
});

export const quarantineBulkNotifySchema = quarantineBulkSchema.extend({
  customMessage: z.string().trim().max(2000).optional()
});


export const globalSecurityPolicySchema = z.object({
  spamTagScore: z.number().min(2).max(20),
  spamRejectScore: z.number().min(5).max(50),
  greylistScore: z.number().min(1).max(10)
}).refine((value) => value.spamRejectScore > value.spamTagScore, {
  message: "Spam reject threshold must be greater than the spam tag threshold"
});

export const scopedSecurityPolicySchema = z.object({
  spamTagScore: z.number().min(2).max(20).nullable(),
  spamRejectScore: z.number().min(5).max(50).nullable(),
  greylistScore: z.number().min(1).max(10).nullable()
}).refine((value) => value.spamTagScore === null || value.spamRejectScore === null || value.spamRejectScore > value.spamTagScore, {
  message: "Spam reject threshold must be greater than the spam tag threshold when both are overridden"
});

export const securityPolicyListEntrySchema = z.object({
  listType: z.enum(["allow_sender", "block_sender", "allow_domain", "block_domain", "block_extension"]),
  value: z.string().trim().min(1).max(254),
  note: z.string().trim().max(240).optional().nullable()
});

export const securityPolicyListEntryIdParamSchema = z.object({
  id: z.coerce.number().int().positive()
});

// Bounded event explorer and administrator notification controls.
const eventCategorySchema = z.enum([
  "authentication", "mailboxes", "domains", "security", "backup", "system", "administration", "mail", "audit"
]);
const eventSeveritySchema = z.enum(["info", "notice", "warning", "critical"]);
const eventDateSchema = z.string().max(40).refine((value) => Number.isFinite(Date.parse(value)), "Invalid date/time filter");

export const eventListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  afterId: z.string().regex(/^\d{1,18}$/, "Invalid event cursor").optional(),
  category: eventCategorySchema.optional(),
  severity: eventSeveritySchema.optional(),
  source: z.string().trim().min(1).max(80).optional(),
  action: z.string().trim().min(1).max(100).optional(),
  from: eventDateSchema.optional(),
  to: eventDateSchema.optional(),
  q: z.string().trim().max(120).optional(),
  includeArchived: z.enum(["true", "false"]).default("false").transform((value) => value === "true")
}).refine((value) => !value.from || !value.to || Date.parse(value.from) <= Date.parse(value.to), {
  message: "The from date must be earlier than or equal to the to date"
});

export const eventExportQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  category: eventCategorySchema.optional(),
  severity: eventSeveritySchema.optional(),
  source: z.string().trim().min(1).max(80).optional(),
  action: z.string().trim().min(1).max(100).optional(),
  from: eventDateSchema.optional(),
  to: eventDateSchema.optional(),
  q: z.string().trim().max(120).optional(),
  includeArchived: z.enum(["true", "false"]).default("false").transform((value) => value === "true")
}).refine((value) => !value.from || !value.to || Date.parse(value.from) <= Date.parse(value.to), {
  message: "The from date must be earlier than or equal to the to date"
});

export const eventNotificationQuerySchema = z.object({
  unreadOnly: z.union([z.boolean(), z.enum(["true", "false"]).transform((value) => value === "true")]).default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});

export const eventAlertRuleCreateSchema = z.object({
  name: z.string().trim().min(3).max(80),
  category: eventCategorySchema.nullable().optional(),
  minSeverity: eventSeveritySchema,
  actionPrefix: z.string().trim().min(2).max(100).regex(/^[a-z][a-z0-9._-]*$/i).nullable().optional(),
  enabled: z.boolean().default(true)
});

export const eventAlertRuleUpdateSchema = z.object({
  name: z.string().trim().min(3).max(80).optional(),
  category: eventCategorySchema.nullable().optional(),
  minSeverity: eventSeveritySchema.optional(),
  actionPrefix: z.string().trim().min(2).max(100).regex(/^[a-z][a-z0-9._-]*$/i).nullable().optional(),
  enabled: z.boolean().optional()
}).refine((value) => Object.values(value).some((item) => item !== undefined), "At least one alert-rule field is required");

export const eventAlertRuleIdParamSchema = z.object({ id: z.string().regex(/^\d{1,18}$/) });
export const eventNotificationIdParamSchema = z.object({ id: z.string().regex(/^\d{1,18}$/) });

export const eventRetentionSettingsSchema = z.object({
  retentionDays: z.number().int().min(7).max(3650),
  archiveRetentionDays: z.number().int().min(30).max(3650),
  archiveBeforeDelete: z.boolean()
}).refine((value) => value.archiveRetentionDays >= value.retentionDays, {
  message: "Archive retention must be greater than or equal to active event retention"
});

export const eventOutboxIdParamSchema = z.object({ id: z.string().regex(/^\d{1,18}$/) });

export const mailAnalyticsQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });

const isValidIpv4 = (ip: string) => {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
};

export const mailDnsSettingsUpdateSchema = z.object({
  mailDomain: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i, "Invalid mail domain format").optional(),
  mailHostname: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i, "Invalid mail hostname format").optional(),
  mailPublicIp: z.string().trim().refine(isValidIpv4, "Invalid IPv4 address format").nullable().optional(),
  mxPriority: z.number().int().min(0).max(65535).optional(),
  spfRecord: z.string().trim().min(3).max(255).refine((val) => val.toLowerCase().startsWith("v=spf1"), "SPF record must start with v=spf1").optional(),
  dmarcPolicy: z.enum(["none", "quarantine", "reject"]).optional(),
  rblProviders: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    host: z.string().trim().min(1).max(255)
  })).optional()
}).refine((data) => Object.values(data).some((val) => val !== undefined), {
  message: "At least one DNS setting field is required"
});


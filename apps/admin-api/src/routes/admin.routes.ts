import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAdmin, requirePasswordChanged, requireRoles, requireCsrf } from "../middleware/auth";
import { validate } from "../validation/validate";
import {
  companyUpdateSchema,
  domainCreateSchema,
  domainPatchSchema,
  mailboxCreateSchema,
  mailboxPatchSchema,
  mailboxTestAuthSchema,
  mailboxIdParamSchema,
  mailboxPasswordNotifyBodySchema,
  mailboxPasswordBulkNotifySchema,
  autoReplyUpdateSchema,
  aliasCreateSchema,
  aliasPatchSchema,
  groupIdParamSchema,
  groupCreateSchema,
  groupUpdateSchema,
  listPaginationQuerySchema,
  testSmtpSchema,
  testSpamSchema,
  clientConfigQuerySchema,
  deliverabilityQuerySchema,
  backupSettingsSchema,
  administratorCreateSchema,
  administratorUpdateSchema,
  administratorIdParamSchema,
  quarantineQueueIdParamSchema,
  quarantineListQuerySchema,
  quarantineNotifyBodySchema,
  quarantineBulkSchema,
  quarantineBulkNotifySchema,
  globalSecurityPolicySchema,
  scopedSecurityPolicySchema,
  securityPolicyListEntrySchema,
  securityPolicyListEntryIdParamSchema,
  eventListQuerySchema,
  eventExportQuerySchema,
  eventNotificationQuerySchema,
  eventAlertRuleCreateSchema,
  eventAlertRuleUpdateSchema,
  eventAlertRuleIdParamSchema,
  eventNotificationIdParamSchema,
  eventRetentionSettingsSchema,
  eventOutboxIdParamSchema,
  mailAnalyticsQuerySchema,
  mailDnsSettingsUpdateSchema
} from "../validation/schemas";
import { companyController } from "../controllers/company.controller";
import { domainController } from "../controllers/domain.controller";
import { mailboxController } from "../controllers/mailbox.controller";
import { aliasController } from "../controllers/alias.controller";
import { groupController } from "../controllers/group.controller";
import { auditController } from "../controllers/audit.controller";
import { systemController } from "../controllers/system.controller";
import { backupController } from "../controllers/backup.controller";
import { adminManagementController } from "../controllers/admin-management.controller";
import { securityPolicyController } from "../controllers/security-policy.controller";
import { eventController } from "../controllers/event.controller";
import { analyticsController } from "../controllers/analytics.controller";

export const adminRouter = Router();

// Scanning user-supplied RFC822 content is CPU-intensive. Keep the interactive
// diagnostic bounded independently of the broader authenticated API limit.
const scannerDiagnosticLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Scanner diagnostics are limited to 10 requests per minute" }
});

const securityPolicyMutationLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Security policy changes are limited to 30 operations per 15 minutes" }
});

const quarantinePreviewLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Quarantine previews are limited to 20 requests per minute" }
});

const quarantineRescanLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 4,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Quarantine rescans are limited to 4 requests per 15 minutes" }
});

const quarantineNotifyLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Quarantine notification emails are limited to 30 requests per 15 minutes" }
});

const mailboxNotifyLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Password reminder notification emails are limited to 30 requests per 15 minutes" }
});

// All routes behind authentication + forced password-change gate
adminRouter.use(requireAdmin);
adminRouter.use(requireCsrf);
adminRouter.use(requirePasswordChanged);

// ── Administrator lifecycle (owner-only) ──────────────────────────────────────
adminRouter.get("/admins", requireRoles("owner"), adminManagementController.list);
adminRouter.post("/admins", requireRoles("owner"), validate({ body: administratorCreateSchema }), adminManagementController.create);
adminRouter.patch("/admins/:id", requireRoles("owner"), validate({ params: administratorIdParamSchema, body: administratorUpdateSchema }), adminManagementController.update);
adminRouter.delete("/admins/:id", requireRoles("owner"), validate({ params: administratorIdParamSchema }), (req, _res, next) => { req.body = { active: false }; next(); }, adminManagementController.update);

// ── Dashboard ──────────────────────────────────────────────────────────────────
adminRouter.get("/analytics/mail", requireRoles("admin"), validate({ query: mailAnalyticsQuerySchema }), analyticsController.mail);
adminRouter.get("/dashboard", systemController.getDashboard);

// ── Company Profile ────────────────────────────────────────────────────────────
adminRouter.get("/company", companyController.get);
adminRouter.put("/company", requireRoles("owner"), validate({ body: companyUpdateSchema }), companyController.update);

// ── Domains (admin view — all domains) ────────────────────────────────────────
adminRouter.get("/domains", validate({ query: listPaginationQuerySchema }), domainController.list);
// IMPORTANT: /domains/active must come BEFORE /domains/:id to avoid Express
// matching "active" as an id parameter.
adminRouter.get("/domains/active", domainController.listActive);
adminRouter.get("/domains/:id", domainController.get);
adminRouter.post("/domains", requireRoles("admin"), validate({ body: domainCreateSchema }), domainController.create);
adminRouter.post("/domains/:id/verify", requireRoles("admin"), domainController.verify);
adminRouter.patch("/domains/:id", requireRoles("admin"), validate({ body: domainPatchSchema }), domainController.updateActive);
adminRouter.delete("/domains/:id", requireRoles("owner"), domainController.delete);

// ── Mailboxes (virtual_users backed) ───────────────────────────────────────────
adminRouter.get("/mailboxes", validate({ query: listPaginationQuerySchema }), mailboxController.list);
adminRouter.get("/mailboxes/client-config", validate({ query: clientConfigQuerySchema }), mailboxController.getClientConfig);
adminRouter.get("/mailboxes/:id", mailboxController.get);
adminRouter.post("/mailboxes", requireRoles("admin"), validate({ body: mailboxCreateSchema }), mailboxController.create);
adminRouter.patch("/mailboxes/:id", requireRoles("admin"), validate({ body: mailboxPatchSchema }), mailboxController.update);
adminRouter.delete("/mailboxes/:id", requireRoles("owner"), mailboxController.delete);
adminRouter.post(
  "/mailboxes/notify-default-password",
  requireRoles("owner", "admin"),
  mailboxNotifyLimit,
  validate({ body: mailboxPasswordBulkNotifySchema }),
  mailboxController.notifyDefaultPasswordBulk
);
adminRouter.post(
  "/mailboxes/:id/notify-default-password",
  requireRoles("owner", "admin"),
  mailboxNotifyLimit,
  validate({ params: mailboxIdParamSchema, body: mailboxPasswordNotifyBodySchema }),
  mailboxController.notifyDefaultPassword
);
adminRouter.post(
  "/mailboxes/:id/test-auth",
  requireRoles("admin"),
  validate({ body: mailboxTestAuthSchema }),
  mailboxController.testAuth
);
adminRouter.get(
  "/mailboxes/:id/auto-reply",
  validate({ params: mailboxIdParamSchema }),
  mailboxController.getAutoReply
);
adminRouter.put(
  "/mailboxes/:id/auto-reply",
  requireRoles("admin"),
  validate({ params: mailboxIdParamSchema, body: autoReplyUpdateSchema }),
  mailboxController.updateAutoReply
);
adminRouter.delete(
  "/mailboxes/:id/auto-reply",
  requireRoles("admin"),
  validate({ params: mailboxIdParamSchema }),
  mailboxController.deleteAutoReply
);

// ── Aliases (virtual_aliases backed for routing display) ───────────────────────
adminRouter.get("/aliases", validate({ query: listPaginationQuerySchema }), aliasController.list);
adminRouter.get("/aliases/active", aliasController.listActive);
adminRouter.post("/aliases", requireRoles("admin"), validate({ body: aliasCreateSchema }), aliasController.create);
adminRouter.patch("/aliases/:id", requireRoles("admin"), validate({ body: aliasPatchSchema }), aliasController.updateActive);
adminRouter.delete("/aliases/:id", requireRoles("owner"), aliasController.delete);

// ── Distribution Groups (virtual_aliases backed fan-out delivery) ─────────────
adminRouter.get("/groups", validate({ query: listPaginationQuerySchema }), groupController.list);
adminRouter.get("/groups/:id", validate({ params: groupIdParamSchema }), groupController.get);
adminRouter.post("/groups", requireRoles("admin"), validate({ body: groupCreateSchema }), groupController.create);
adminRouter.patch("/groups/:id", requireRoles("admin"), validate({ params: groupIdParamSchema, body: groupUpdateSchema }), groupController.update);
adminRouter.delete("/groups/:id", requireRoles("owner"), validate({ params: groupIdParamSchema }), groupController.delete);

// ── Audit Log ──────────────────────────────────────────────────────────────────
adminRouter.get("/audit-log", requireRoles("admin"), auditController.list);
adminRouter.get("/audit-log/export", requireRoles("admin"), auditController.exportCsv);

// ── Events, notifications, alerts and retention ────────────────────────────────
adminRouter.get("/events", requireRoles("admin"), validate({ query: eventListQuerySchema }), eventController.list);
adminRouter.get("/events/metrics", requireRoles("admin"), eventController.metrics);
adminRouter.get("/events/outbox", requireRoles("admin"), eventController.outboxStatus);
adminRouter.post("/events/outbox/:id/retry", requireRoles("owner"), validate({ params: eventOutboxIdParamSchema }), eventController.retryOutbox);
adminRouter.get("/events/export", requireRoles("admin"), validate({ query: eventExportQuerySchema }), eventController.exportCsv);
adminRouter.get("/events/notifications", requireRoles("admin"), validate({ query: eventNotificationQuerySchema }), eventController.notifications);
adminRouter.patch("/events/notifications/:id/read", requireRoles("admin"), validate({ params: eventNotificationIdParamSchema }), eventController.markNotificationRead);
adminRouter.post("/events/notifications/:id/acknowledge", requireRoles("admin"), validate({ params: eventNotificationIdParamSchema }), eventController.acknowledgeNotification);
adminRouter.post("/events/notifications/read-all", requireRoles("admin"), eventController.markAllNotificationsRead);
adminRouter.get("/events/alert-rules", requireRoles("admin"), eventController.listAlertRules);
adminRouter.post("/events/alert-rules", requireRoles("owner"), validate({ body: eventAlertRuleCreateSchema }), eventController.createAlertRule);
adminRouter.patch("/events/alert-rules/:id", requireRoles("owner"), validate({ params: eventAlertRuleIdParamSchema, body: eventAlertRuleUpdateSchema }), eventController.updateAlertRule);
adminRouter.delete("/events/alert-rules/:id", requireRoles("owner"), validate({ params: eventAlertRuleIdParamSchema }), eventController.deleteAlertRule);
adminRouter.get("/events/retention", requireRoles("admin"), eventController.getRetention);
adminRouter.put("/events/retention", requireRoles("owner"), validate({ body: eventRetentionSettingsSchema }), eventController.updateRetention);
adminRouter.post("/events/retention/run", requireRoles("owner"), eventController.runRetention);

// ── System Services & Diagnostics ─────────────────────────────────────────────
adminRouter.get("/system/services", systemController.checkServices);
adminRouter.get("/system/services/restart-status", systemController.getServiceRestartStatus);
adminRouter.post("/system/services/:service/restart", requireRoles("owner"), systemController.restartService);
adminRouter.get("/system/queue", requireRoles("admin"), systemController.getMailQueue);
adminRouter.get("/system/certificate", systemController.getCertificateHealth);
adminRouter.post("/system/queue/flush", requireRoles("admin"), systemController.flushMailQueue);
adminRouter.post("/system/test-smtp", requireRoles("admin"), validate({ body: testSmtpSchema }), systemController.testSmtp);
adminRouter.post("/system/test-spam", requireRoles("owner", "admin"), scannerDiagnosticLimit, validate({ body: testSpamSchema }), systemController.testSpam);
adminRouter.get("/quarantine", requireRoles("owner", "admin"), validate({ query: quarantineListQuerySchema }), systemController.getQuarantine);
adminRouter.post("/quarantine/bulk/rescan-release", requireRoles("owner", "admin"), quarantineRescanLimit, validate({ body: quarantineBulkSchema }), systemController.bulkRescanReleaseQuarantine);
adminRouter.post("/quarantine/bulk/delete", requireRoles("owner"), validate({ body: quarantineBulkSchema }), systemController.bulkDeleteQuarantine);
adminRouter.post("/quarantine/bulk/warn-sender", requireRoles("owner", "admin"), quarantineNotifyLimit, validate({ body: quarantineBulkNotifySchema }), systemController.bulkWarnQuarantineSender);
adminRouter.post("/quarantine/bulk/awareness-recipient", requireRoles("owner", "admin"), quarantineNotifyLimit, validate({ body: quarantineBulkNotifySchema }), systemController.bulkAwarenessQuarantineRecipient);
adminRouter.get("/quarantine/:queueId/preview", requireRoles("owner", "admin"), quarantinePreviewLimit, validate({ params: quarantineQueueIdParamSchema }), systemController.previewQuarantine);
adminRouter.post("/quarantine/:queueId/rescan-release", requireRoles("owner", "admin"), quarantineRescanLimit, validate({ params: quarantineQueueIdParamSchema }), systemController.rescanReleaseQuarantine);
adminRouter.post("/quarantine/:queueId/warn-sender", requireRoles("owner", "admin"), quarantineNotifyLimit, validate({ params: quarantineQueueIdParamSchema, body: quarantineNotifyBodySchema }), systemController.warnQuarantineSender);
adminRouter.post("/quarantine/:queueId/awareness-recipient", requireRoles("owner", "admin"), quarantineNotifyLimit, validate({ params: quarantineQueueIdParamSchema, body: quarantineNotifyBodySchema }), systemController.awarenessQuarantineRecipient);
adminRouter.delete("/quarantine/:queueId", requireRoles("owner"), validate({ params: quarantineQueueIdParamSchema }), systemController.deleteQuarantine);

// ── Organization security policies ───────────────────────────────────────────
adminRouter.get("/security-policies", requireRoles("owner", "admin"), securityPolicyController.overview);
adminRouter.get("/security-policies/history", requireRoles("owner", "admin"), securityPolicyController.history);
adminRouter.put("/security-policies/global", requireRoles("owner"), securityPolicyMutationLimit, validate({ body: globalSecurityPolicySchema }), securityPolicyController.updateGlobal);
adminRouter.put("/security-policies/domains/:id", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ params: administratorIdParamSchema, body: scopedSecurityPolicySchema }), securityPolicyController.updateDomain);
adminRouter.delete("/security-policies/domains/:id/reset", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ params: administratorIdParamSchema }), securityPolicyController.resetDomain);
adminRouter.put("/security-policies/mailboxes/:id", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ params: administratorIdParamSchema, body: scopedSecurityPolicySchema }), securityPolicyController.updateMailbox);
adminRouter.delete("/security-policies/mailboxes/:id/reset", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ params: administratorIdParamSchema }), securityPolicyController.resetMailbox);
adminRouter.post("/security-policies/entries", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ body: securityPolicyListEntrySchema }), securityPolicyController.addListEntry);
adminRouter.delete("/security-policies/entries/:id", requireRoles("owner", "admin"), securityPolicyMutationLimit, validate({ params: securityPolicyListEntryIdParamSchema }), securityPolicyController.deleteListEntry);
adminRouter.get("/system/task-queue", requireRoles("admin"), systemController.getTaskQueueStats);
adminRouter.get("/system/deliverability", validate({ query: deliverabilityQuerySchema }), systemController.checkDeliverability);
adminRouter.get("/system/dns-settings", requireRoles("admin"), systemController.getDnsSettings);
adminRouter.put("/system/dns-settings", requireRoles("owner"), validate({ body: mailDnsSettingsUpdateSchema }), systemController.updateDnsSettings);

// ── Backups & Disaster Recovery ────────────────────────────────────────────────
adminRouter.get("/backups", requireRoles("owner", "admin"), backupController.list);
adminRouter.post("/backups", requireRoles("owner", "admin"), backupController.create);
adminRouter.get("/backups/settings", requireRoles("owner", "admin"), backupController.getSettings);
adminRouter.put("/backups/settings", requireRoles("owner"), validate({ body: backupSettingsSchema }), backupController.updateSettings);
adminRouter.delete("/backups/:filename", requireRoles("owner"), backupController.delete);
adminRouter.get("/backups/:filename/download", requireRoles("owner"), backupController.download);
adminRouter.post("/backups/:filename/verify", requireRoles("owner", "admin"), backupController.verify);

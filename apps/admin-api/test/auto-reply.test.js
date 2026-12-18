const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const bcrypt = require("bcryptjs");

const {
  buildVacationSieveScript,
  syncMailboxAutoReplySieve
} = require("../dist/utils/sieve-auto-reply");
const {
  autoReplyUpdateSchema,
  mailboxSelfAutoReplyUpdateSchema
} = require("../dist/validation/schemas");
const { autoReplyService } = require("../dist/services/auto-reply.service");
const { autoReplyRepository } = require("../dist/repositories/auto-reply.repository");
const { mailboxRepository } = require("../dist/repositories/mailbox.repository");
const { auditService } = require("../dist/services/audit");
const { env } = require("../dist/config/env");

test("buildVacationSieveScript escapes quotes/backslashes and formats optional schedule", () => {
  const simple = buildVacationSieveScript({
    address: "Alice@Example.com",
    subject: 'Out of "Office"\r\nIgnored',
    body: 'Hello,\nI am away "until Monday".\\nThanks',
    replyIntervalDays: 3
  });

  assert.match(simple, /require \["vacation"\];/);
  assert.match(simple, /:days 3/);
  assert.match(simple, /:addresses \["alice@example\.com"\]/);
  assert.ok(simple.includes(':subject "Out of \\"Office\\" Ignored"'));
  assert.ok(simple.includes('"Hello,\nI am away \\"until Monday\\".\\\\nThanks";'));

  const scheduled = buildVacationSieveScript({
    address: "alice@example.com",
    subject: "Holiday",
    body: "Back soon",
    startAt: "2026-12-20T00:00:00.000Z",
    endAt: "2026-12-27T23:59:59.000Z",
    replyIntervalDays: 1
  });

  assert.match(scheduled, /require \["vacation", "date", "relational"\];/);
  assert.match(scheduled, /currentdate :zone "\+0000" "iso8601" :value "ge" "2026-12-20T00:00:00Z"/);
  assert.match(scheduled, /currentdate :zone "\+0000" "iso8601" :value "le" "2026-12-27T23:59:59Z"/);
});

test("syncMailboxAutoReplySieve writes and removes .dovecot.sieve safely", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mailcore-sieve-"));
  try {
    await syncMailboxAutoReplySieve(
      "example.com/alice/",
      {
        enabled: true,
        address: "alice@example.com",
        subject: "OOO",
        body: "Away today",
        replyIntervalDays: 2
      },
      tmpRoot
    );

    const sievePath = path.join(tmpRoot, "example.com/alice/.dovecot.sieve");
    const compiledPath = path.join(tmpRoot, "example.com/alice/.dovecot.svbin");
    const content = await fs.readFile(sievePath, "utf8");
    assert.match(content, /vacation/);
    assert.match(content, /Away today/);

    // Simulate compiled binary and ensure disabling removes both files.
    await fs.writeFile(compiledPath, "stub", "utf8");
    await syncMailboxAutoReplySieve(
      "example.com/alice/",
      {
        enabled: false,
        address: "alice@example.com",
        subject: "OOO",
        body: "Away today",
        replyIntervalDays: 2
      },
      tmpRoot
    );

    await assert.rejects(fs.stat(sievePath), { code: "ENOENT" });
    await assert.rejects(fs.stat(compiledPath), { code: "ENOENT" });

    await assert.rejects(
      syncMailboxAutoReplySieve(
        "../../etc/",
        {
          enabled: true,
          address: "alice@example.com",
          subject: "OOO",
          body: "Away",
          replyIntervalDays: 1
        },
        tmpRoot
      ),
      /Invalid mailbox storage path/
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("auto-reply validation enforces message when enabled and valid date range", () => {
  const missingBody = autoReplyUpdateSchema.safeParse({
    enabled: true,
    subject: "Out of Office",
    body: "   "
  });
  assert.equal(missingBody.success, false);

  const badDates = autoReplyUpdateSchema.safeParse({
    enabled: true,
    subject: "Out of Office",
    body: "Away",
    startAt: "2026-12-25T10:00:00Z",
    endAt: "2026-12-20T10:00:00Z"
  });
  assert.equal(badDates.success, false);

  const validSelf = mailboxSelfAutoReplyUpdateSchema.safeParse({
    email: "alice@example.com",
    password: "MailboxPassword123!",
    enabled: true,
    subject: "Out of Office",
    body: "I will reply next week.",
    startAt: "2026-12-20T00:00:00Z",
    endAt: "2026-12-27T23:59:59Z",
    replyIntervalDays: 2
  });
  assert.equal(validSelf.success, true);
});

test("autoReplyService authenticates mailbox user, saves DB, and syncs sieve script", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mailcore-autoreply-svc-"));
  const origStoragePath = env.mailStoragePath;
  const origFindByAddress = mailboxRepository.findByAddress;
  const origGetPasswordHash = mailboxRepository.getPasswordHash;
  const origFindByMailboxId = autoReplyRepository.findByMailboxId;
  const origUpsert = autoReplyRepository.upsert;
  const origAuditLog = auditService.log;

  try {
    env.mailStoragePath = tmpRoot;
    const hash = `{BLF-CRYPT}${await bcrypt.hash("CorrectPassword123!", 4)}`;
    let storedRow = null;
    const auditEvents = [];

    mailboxRepository.findByAddress = async (addr) => {
      if (addr !== "alice@example.com") return null;
      return {
        id: 42,
        domain_id: 1,
        address: "alice@example.com",
        display_name: "Alice",
        maildir: "example.com/alice/",
        quota_bytes: null,
        active: true,
        created_at: new Date(),
        updated_at: new Date()
      };
    };
    mailboxRepository.getPasswordHash = async () => hash;
    autoReplyRepository.findByMailboxId = async () => storedRow;
    autoReplyRepository.upsert = async (mailboxId, data) => {
      storedRow = {
        id: 7,
        mailbox_id: mailboxId,
        enabled: data.enabled,
        subject: data.subject,
        body: data.body,
        start_at: data.startAt,
        end_at: data.endAt,
        reply_interval_days: data.replyIntervalDays,
        created_at: new Date(),
        updated_at: new Date()
      };
      return storedRow;
    };
    auditService.log = async (_req, action, entityType, entityId) => {
      auditEvents.push({ action, entityType, entityId });
    };

    const fakeReq = { ip: "127.0.0.1" };

    await assert.rejects(
      autoReplyService.lookupByMailboxUser(fakeReq, {
        email: "alice@example.com",
        password: "WrongPassword!"
      }),
      /Invalid email address or password/
    );

    const saved = await autoReplyService.upsertByMailboxUser(fakeReq, {
      email: "alice@example.com",
      password: "CorrectPassword123!",
      enabled: true,
      subject: "Vacation",
      body: "On vacation until Monday.",
      replyIntervalDays: 3
    });

    assert.equal(saved.success, true);
    assert.equal(saved.autoReply.enabled, true);
    assert.equal(saved.autoReply.subject, "Vacation");
    assert.equal(saved.autoReply.replyIntervalDays, 3);

    const sieveContent = await fs.readFile(
      path.join(tmpRoot, "example.com/alice/.dovecot.sieve"),
      "utf8"
    );
    assert.match(sieveContent, /On vacation until Monday\./);

    const loaded = await autoReplyService.lookupByMailboxUser(fakeReq, {
      email: "alice@example.com",
      password: "CorrectPassword123!"
    });
    assert.equal(loaded.autoReply.enabled, true);
    assert.equal(loaded.autoReply.body, "On vacation until Monday.");
    assert.ok(auditEvents.some((e) => e.action === "mailbox.self_auto_reply.update"));
  } finally {
    env.mailStoragePath = origStoragePath;
    mailboxRepository.findByAddress = origFindByAddress;
    mailboxRepository.getPasswordHash = origGetPasswordHash;
    autoReplyRepository.findByMailboxId = origFindByMailboxId;
    autoReplyRepository.upsert = origUpsert;
    auditService.log = origAuditLog;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

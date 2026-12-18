const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const net = require("node:net");

const {
  sanitizeEmailHeader,
  isDeliverableEmail,
  formatSmtpEmail,
  isTransientSmtpError,
  sendSmtpEmailWithRetryFallback
} = require("../dist/utils/smtp-mailer");
const { taskQueue } = require("../dist/queue/task-queue");
const { mailboxService } = require("../dist/services/mailbox.service");
const { mailboxRepository } = require("../dist/repositories/mailbox.repository");
const { domainRepository } = require("../dist/repositories/domain.repository");
const { mailDnsSettingsRepository } = require("../dist/repositories/mail-dns-settings.repository");
const { auditService } = require("../dist/services/audit");
const { env } = require("../dist/config/env");

test("smtp-mailer sanitizes headers, validates emails, and dot-stuffs body lines", () => {
  assert.equal(sanitizeEmailHeader("Hello\r\nBcc: evil@example.com"), "Hello Bcc: evil@example.com");
  assert.equal(isDeliverableEmail("alice@example.com"), true);
  assert.equal(isDeliverableEmail("alice@example.com\r\n"), true); // trimmed
  assert.equal(isDeliverableEmail("bad\r\n@example.com"), false);
  assert.equal(isDeliverableEmail("not-an-email"), false);

  const raw = formatSmtpEmail(
    "security@example.com",
    "alice@example.com",
    "Test\r\nSubject",
    "Line 1\n.Leading dot",
    "<msg-1@example.com>"
  );
  assert.ok(raw.includes("Subject: Test Subject\r\n"));
  assert.ok(raw.includes("Line 1\r\n..Leading dot"));
});

test("notifyDefaultPasswordUser rejects suspended or already-updated mailboxes", async () => {
  const origFindById = mailboxRepository.findById;
  try {
    mailboxRepository.findById = async (id) => {
      if (id === 1) return { id: 1, address: "suspended@example.com", active: false, password_changed_at: null };
      if (id === 2) return { id: 2, address: "updated@example.com", active: true, password_changed_at: new Date().toISOString() };
      return null;
    };

    await assert.rejects(
      () => mailboxService.notifyDefaultPasswordUser({}, 999),
      (err) => err.statusCode === 404 && /not found/i.test(err.message)
    );
    await assert.rejects(
      () => mailboxService.notifyDefaultPasswordUser({}, 1),
      (err) => err.statusCode === 422 && /suspended/i.test(err.message)
    );
    await assert.rejects(
      () => mailboxService.notifyDefaultPasswordUser({}, 2),
      (err) => err.statusCode === 422 && /already changed/i.test(err.message)
    );
  } finally {
    mailboxRepository.findById = origFindById;
  }
});

test("notifyDefaultPasswordUser and bulk notify queue SMTP emails and audit events", async () => {
  const origFindById = mailboxRepository.findById;
  const origFindAll = mailboxRepository.findAll;
  const origFindVirtual = domainRepository.findAllVirtual;
  const origDnsGet = mailDnsSettingsRepository.get;
  const origAuditLog = auditService.log;
  const origCreateConnection = net.createConnection;
  const origHost = env.services.postfixHost;
  const origPort = env.services.postfixPort;

  const sentPayloads = [];
  const auditEvents = [];

  try {
    env.services.postfixHost = "127.0.0.1";
    env.services.postfixPort = 2525;

    const mailboxes = [
      { id: 10, address: "alice@example.com", display_name: "Alice", active: true, password_changed_at: null },
      { id: 11, address: "bob@example.com", display_name: "Bob", active: true, password_changed_at: new Date().toISOString() },
      { id: 12, address: "carol@example.com", display_name: "Carol", active: false, password_changed_at: null }
    ];

    mailboxRepository.findById = async (id) => mailboxes.find((m) => m.id === id) || null;
    mailboxRepository.findAll = async () => mailboxes;
    domainRepository.findAllVirtual = async () => [{ id: 1, name: "example.com" }];
    mailDnsSettingsRepository.get = async () => ({
      mail_domain: "example.com",
      mail_hostname: "mail.example.com"
    });
    auditService.log = async (_req, action, resourceType, resourceId, details) => {
      auditEvents.push({ action, resourceType, resourceId, details });
    };

    net.createConnection = () => {
      const socket = new EventEmitter();
      let written = "";
      socket.setTimeout = () => {};
      socket.destroy = () => {};
      socket.end = () => {};
      socket.write = (data) => {
        written += data;
        if (data.startsWith("EHLO")) socket.emit("data", Buffer.from("250-mail.example.com\r\n250 OK\r\n"));
        else if (data.startsWith("MAIL FROM")) socket.emit("data", Buffer.from("250 2.1.0 Ok\r\n"));
        else if (data.startsWith("RCPT TO")) socket.emit("data", Buffer.from("250 2.1.5 Ok\r\n"));
        else if (data.startsWith("DATA")) socket.emit("data", Buffer.from("354 End data with <CR><LF>.<CR><LF>\r\n"));
        else if (data.includes("\r\n.\r\n")) {
          sentPayloads.push(written);
          socket.emit("data", Buffer.from("250 2.0.0 Ok: queued as ABC123\r\n"));
        }
      };
      process.nextTick(() => socket.emit("data", Buffer.from("220 mail.example.com ESMTP\r\n")));
      return socket;
    };

    const single = await mailboxService.notifyDefaultPasswordUser({}, 10, {
      customMessage: "Please update today.",
      changePasswordUrl: "https://admin.example.com/#mailbox-password"
    });
    assert.equal(single.success, true);
    assert.equal(single.recipient, "alice@example.com");
    assert.equal(sentPayloads.length, 1);
    assert.ok(sentPayloads[0].includes("https://admin.example.com/#mailbox-password?email=alice%40example.com"));
    assert.ok(sentPayloads[0].includes("Please update today."));
    assert.equal(auditEvents[0].action, "mailbox.notify_default_password");

    const bulk = await mailboxService.notifyDefaultPasswordUsersBulk({}, {});
    assert.equal(bulk.total, 1); // only alice is active AND has password_changed_at === null
    assert.equal(bulk.succeeded, 1);
    assert.equal(bulk.failed, 0);
    assert.equal(auditEvents[1].action, "mailbox.notify_default_password_bulk");
  } finally {
    mailboxRepository.findById = origFindById;
    mailboxRepository.findAll = origFindAll;
    domainRepository.findAllVirtual = origFindVirtual;
    mailDnsSettingsRepository.get = origDnsGet;
    auditService.log = origAuditLog;
    net.createConnection = origCreateConnection;
    env.services.postfixHost = origHost;
    env.services.postfixPort = origPort;
  }
});

test("sendSmtpEmailWithRetryFallback queues transient Postfix failures for retry and rejects permanent 5xx errors", async () => {
  const origCreateConnection = net.createConnection;
  const origEnqueue = taskQueue.enqueue;
  const origHost = env.services.postfixHost;
  const origPort = env.services.postfixPort;

  const enqueuedJobs = [];

  try {
    env.services.postfixHost = "127.0.0.1";
    env.services.postfixPort = 2525;

    assert.equal(isTransientSmtpError(new Error("Postfix SMTP delivery unavailable: connect ECONNREFUSED")), true);
    assert.equal(isTransientSmtpError(new Error("Postfix rejected email: 451 4.3.0 Temporary failure")), true);
    assert.equal(isTransientSmtpError(new Error("Postfix rejected email: 550 5.1.1 User unknown")), false);

    taskQueue.enqueue = async (name, data, options) => {
      const job = { id: `retry_${enqueuedJobs.length + 1}`, name, data, options };
      enqueuedJobs.push(job);
      return job;
    };

    // Simulate Postfix down (ECONNREFUSED)
    net.createConnection = () => {
      const socket = new EventEmitter();
      socket.setTimeout = () => {};
      socket.destroy = () => {};
      socket.end = () => {};
      socket.write = () => {};
      process.nextTick(() => socket.emit("error", new Error("connect ECONNREFUSED 127.0.0.1:2525")));
      return socket;
    };

    const queued = await sendSmtpEmailWithRetryFallback(
      "security@example.com",
      "alice@example.com",
      "raw-message",
      "mail.example.com"
    );
    assert.equal(queued.status, "queued_for_retry");
    assert.equal(enqueuedJobs.length, 1);
    assert.equal(enqueuedJobs[0].name, "smtp.deliver");
    assert.equal(enqueuedJobs[0].options.maxAttempts, 10);

    // Simulate permanent 550 rejection (should NOT retry)
    net.createConnection = () => {
      const socket = new EventEmitter();
      socket.setTimeout = () => {};
      socket.destroy = () => {};
      socket.end = () => {};
      socket.write = (data) => {
        if (data.startsWith("EHLO")) socket.emit("data", Buffer.from("250 OK\r\n"));
        else if (data.startsWith("MAIL FROM")) socket.emit("data", Buffer.from("250 OK\r\n"));
        else if (data.startsWith("RCPT TO")) socket.emit("data", Buffer.from("550 5.1.1 User unknown\r\n"));
      };
      process.nextTick(() => socket.emit("data", Buffer.from("220 mail.example.com ESMTP\r\n")));
      return socket;
    };

    await assert.rejects(
      () => sendSmtpEmailWithRetryFallback("security@example.com", "bad@example.com", "raw-message", "mail.example.com"),
      /550 5\.1\.1 User unknown/
    );
    assert.equal(enqueuedJobs.length, 1);
  } finally {
    net.createConnection = origCreateConnection;
    taskQueue.enqueue = origEnqueue;
    env.services.postfixHost = origHost;
    env.services.postfixPort = origPort;
  }
});

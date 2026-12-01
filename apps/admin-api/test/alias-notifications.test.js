const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const net = require("node:net");

const { aliasService } = require("../dist/services/alias.service");
const { aliasRepository } = require("../dist/repositories/alias.repository");
const { domainRepository } = require("../dist/repositories/domain.repository");
const { mailboxRepository } = require("../dist/repositories/mailbox.repository");
const { mailDnsSettingsRepository } = require("../dist/repositories/mail-dns-settings.repository");
const { auditService } = require("../dist/services/audit");
const { env } = require("../dist/config/env");

test("aliasService.createAlias notifies active source mailbox BEFORE creating alias, then notifies destination AFTER", async () => {
  const origFindDomain = domainRepository.findActiveVerifiedByName;
  const origFindVirtual = domainRepository.findVirtualByName;
  const origFindMailboxByAddr = mailboxRepository.findByAddress;
  const origExists = aliasRepository.exists;
  const origCreateAlias = aliasRepository.create;
  const origDeleteAlias = aliasRepository.delete;
  const origDnsGet = mailDnsSettingsRepository.get;
  const origFindAllVirtual = domainRepository.findAllVirtual;
  const origAuditLog = auditService.log;
  const origCreateConnection = net.createConnection;
  const origHost = env.services.postfixHost;
  const origPort = env.services.postfixPort;

  const timeline = [];
  const sentBodies = [];
  const auditCalls = [];

  try {
    env.services.postfixHost = "127.0.0.1";
    env.services.postfixPort = 2525;

    domainRepository.findActiveVerifiedByName = async () => ({ id: 1, name: "example.com" });
    domainRepository.findVirtualByName = async () => ({ id: 1, name: "example.com" });
    domainRepository.findAllVirtual = async () => [{ id: 1, name: "example.com" }];
    mailDnsSettingsRepository.get = async () => ({
      mail_domain: "example.com",
      mail_hostname: "mail.example.com"
    });
    aliasRepository.exists = async () => false;
    aliasRepository.create = async (domainId, source, destination) => {
      timeline.push(`db:create:${source}->${destination}`);
      return {
        id: 42,
        domain_id: domainId,
        source,
        destination,
        active: true,
        created_at: new Date().toISOString()
      };
    };
    aliasRepository.delete = async (id) => {
      timeline.push(`db:delete:${id}`);
      return {
        id,
        domain_id: 1,
        source: id === 42 ? "user@example.com" : "purealias@example.com",
        destination: "demo@example.com"
      };
    };
    mailboxRepository.findByAddress = async (addr) =>
      addr === "user@example.com" ? { id: 7, address: addr, active: true } : null;
    auditService.log = async (_req, action, entityType, entityId, details) => {
      auditCalls.push({ action, entityType, entityId, details });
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
        else if (data.startsWith("RCPT TO")) {
          const match = data.match(/RCPT TO:<([^>]+)>/);
          if (match) timeline.push(`smtp:${match[1]}`);
          socket.emit("data", Buffer.from("250 2.1.5 Ok\r\n"));
        } else if (data.startsWith("DATA")) socket.emit("data", Buffer.from("354 End data with <CR><LF>.<CR><LF>\r\n"));
        else if (data.includes("\r\n.\r\n")) {
          sentBodies.push(written);
          socket.emit("data", Buffer.from("250 2.0.0 Ok: queued\r\n"));
        }
      };
      process.nextTick(() => socket.emit("data", Buffer.from("220 mail.example.com ESMTP\r\n")));
      return socket;
    };

    // On create when source IS an active mailbox:
    // 1) smtp:user@example.com (before forwarding exists)
    // 2) db:create:user@example.com->demo@example.com
    // 3) smtp:demo@example.com
    const created = await aliasService.createAlias({}, "user@example.com", "demo@example.com");
    assert.equal(created.notifications.attempted, 2);
    assert.equal(created.notifications.sent, 2);
    assert.deepEqual(timeline.slice(0, 3), [
      "smtp:user@example.com",
      "db:create:user@example.com->demo@example.com",
      "smtp:demo@example.com"
    ]);
    assert.ok(sentBodies[0].includes("Email Alias Created: user@example.com -> demo@example.com"));
    assert.equal(auditCalls[0].action, "alias.create");

    // On delete when source IS an active mailbox: both source and destination are notified after delete
    const deletedWithMailbox = await aliasService.deleteAlias({}, 42);
    assert.equal(deletedWithMailbox.notifications.attempted, 2);
    assert.equal(deletedWithMailbox.notifications.sent, 2);
    assert.deepEqual(timeline.slice(3, 6), [
      "db:delete:42",
      "smtp:user@example.com",
      "smtp:demo@example.com"
    ]);
    assert.ok(sentBodies[2].includes("Email Alias Removed: user@example.com -> demo@example.com"));
    assert.equal(auditCalls[1].action, "alias.delete");

    // On delete when source is NOT a mailbox (pure alias): only destination is notified
    const deletedPureAlias = await aliasService.deleteAlias({}, 43);
    assert.equal(deletedPureAlias.notifications.attempted, 1);
    assert.equal(deletedPureAlias.notifications.sent, 1);
    assert.deepEqual(timeline.slice(6, 8), [
      "db:delete:43",
      "smtp:demo@example.com"
    ]);
  } finally {
    domainRepository.findActiveVerifiedByName = origFindDomain;
    domainRepository.findVirtualByName = origFindVirtual;
    mailboxRepository.findByAddress = origFindMailboxByAddr;
    domainRepository.findAllVirtual = origFindAllVirtual;
    mailDnsSettingsRepository.get = origDnsGet;
    aliasRepository.exists = origExists;
    aliasRepository.create = origCreateAlias;
    aliasRepository.delete = origDeleteAlias;
    auditService.log = origAuditLog;
    net.createConnection = origCreateConnection;
    env.services.postfixHost = origHost;
    env.services.postfixPort = origPort;
  }
});

test("aliasService.createAlias still succeeds when SMTP is unavailable", async () => {
  const origFindDomain = domainRepository.findActiveVerifiedByName;
  const origFindVirtual = domainRepository.findVirtualByName;
  const origFindMailboxByAddr = mailboxRepository.findByAddress;
  const origExists = aliasRepository.exists;
  const origCreateAlias = aliasRepository.create;
  const origAuditLog = auditService.log;
  const origHost = env.services.postfixHost;
  const origPort = env.services.postfixPort;

  try {
    env.services.postfixHost = "";
    env.services.postfixPort = 0;

    domainRepository.findActiveVerifiedByName = async () => ({ id: 1, name: "example.com" });
    domainRepository.findVirtualByName = async () => ({ id: 1, name: "example.com" });
    mailboxRepository.findByAddress = async () => null;
    aliasRepository.exists = async () => false;
    aliasRepository.create = async (domainId, source, destination) => ({
      id: 43,
      domain_id: domainId,
      source,
      destination,
      active: true,
      created_at: new Date().toISOString()
    });
    auditService.log = async () => {};

    const created = await aliasService.createAlias({}, "info@example.com", "bob@example.com");
    assert.equal(created.id, 43);
    assert.equal(created.notifications.attempted, 1);
    assert.equal(created.notifications.sent, 0);
    assert.equal(created.notifications.failed, 1);
  } finally {
    domainRepository.findActiveVerifiedByName = origFindDomain;
    domainRepository.findVirtualByName = origFindVirtual;
    mailboxRepository.findByAddress = origFindMailboxByAddr;
    aliasRepository.exists = origExists;
    aliasRepository.create = origCreateAlias;
    auditService.log = origAuditLog;
    env.services.postfixHost = origHost;
    env.services.postfixPort = origPort;
  }
});

test("aliasService.updateActive notifies source and destination on disable and enable in correct order", async () => {
  const origFindById = aliasRepository.findById;
  const origUpdateActive = aliasRepository.updateActive;
  const origFindMailboxByAddr = mailboxRepository.findByAddress;
  const origDnsGet = mailDnsSettingsRepository.get;
  const origFindAllVirtual = domainRepository.findAllVirtual;
  const origAuditLog = auditService.log;
  const origCreateConnection = net.createConnection;
  const origHost = env.services.postfixHost;
  const origPort = env.services.postfixPort;

  const timeline = [];
  const sentBodies = [];

  try {
    env.services.postfixHost = "127.0.0.1";
    env.services.postfixPort = 2525;

    let currentActive = true;
    aliasRepository.findById = async (id) => ({
      id,
      domain_id: 1,
      source: "user@example.com",
      destination: "demo@example.com",
      active: currentActive
    });
    aliasRepository.updateActive = async (id, active) => {
      currentActive = active;
      timeline.push(`db:updateActive:${active}`);
      return {
        id,
        domain_id: 1,
        source: "user@example.com",
        destination: "demo@example.com",
        active
      };
    };
    mailboxRepository.findByAddress = async (addr) =>
      addr === "user@example.com" ? { id: 7, address: addr, active: true } : null;
    domainRepository.findAllVirtual = async () => [{ id: 1, name: "example.com" }];
    mailDnsSettingsRepository.get = async () => ({
      mail_domain: "example.com",
      mail_hostname: "mail.example.com"
    });
    auditService.log = async () => {};

    net.createConnection = () => {
      const socket = new EventEmitter();
      let written = "";
      socket.setTimeout = () => {};
      socket.destroy = () => {};
      socket.end = () => {};
      socket.write = (data) => {
        written += data;
        if (data.startsWith("EHLO")) socket.emit("data", Buffer.from("250 OK\r\n"));
        else if (data.startsWith("MAIL FROM")) socket.emit("data", Buffer.from("250 OK\r\n"));
        else if (data.startsWith("RCPT TO")) {
          const match = data.match(/RCPT TO:<([^>]+)>/);
          if (match) timeline.push(`smtp:${match[1]}`);
          socket.emit("data", Buffer.from("250 OK\r\n"));
        } else if (data.startsWith("DATA")) socket.emit("data", Buffer.from("354 End data\r\n"));
        else if (data.includes("\r\n.\r\n")) {
          sentBodies.push(written);
          socket.emit("data", Buffer.from("250 Ok: queued\r\n"));
        }
      };
      process.nextTick(() => socket.emit("data", Buffer.from("220 mail.example.com ESMTP\r\n")));
      return socket;
    };

    // Disable: DB update happens first, then both source and destination are notified
    const disabled = await aliasService.updateActive({}, 50, false);
    assert.equal(disabled.active, false);
    assert.equal(disabled.notifications.sent, 2);
    assert.deepEqual(timeline.slice(0, 3), [
      "db:updateActive:false",
      "smtp:user@example.com",
      "smtp:demo@example.com"
    ]);
    assert.ok(sentBodies[0].includes("Email Alias Disabled: user@example.com -> demo@example.com"));

    // Enable: source is notified BEFORE DB update, then destination AFTER DB update
    const enabled = await aliasService.updateActive({}, 50, true);
    assert.equal(enabled.active, true);
    assert.equal(enabled.notifications.sent, 2);
    assert.deepEqual(timeline.slice(3, 6), [
      "smtp:user@example.com",
      "db:updateActive:true",
      "smtp:demo@example.com"
    ]);
    assert.ok(sentBodies[2].includes("Email Alias Enabled: user@example.com -> demo@example.com"));
  } finally {
    aliasRepository.findById = origFindById;
    aliasRepository.updateActive = origUpdateActive;
    mailboxRepository.findByAddress = origFindMailboxByAddr;
    domainRepository.findAllVirtual = origFindAllVirtual;
    mailDnsSettingsRepository.get = origDnsGet;
    auditService.log = origAuditLog;
    net.createConnection = origCreateConnection;
    env.services.postfixHost = origHost;
    env.services.postfixPort = origPort;
  }
});

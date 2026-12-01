const test = require("node:test");
const assert = require("node:assert/strict");

const { groupService } = require("../dist/services/group.service");
const { groupRepository } = require("../dist/repositories/group.repository");
const { domainRepository } = require("../dist/repositories/domain.repository");
const { mailboxRepository } = require("../dist/repositories/mailbox.repository");
const { auditService } = require("../dist/services/audit");

test("groupService.createGroup validates domain, rejects collisions and self-membership, and deduplicates members", async () => {
  const origFindDomain = domainRepository.findActiveVerifiedByName;
  const origFindGroupByAddr = groupRepository.findByAddress;
  const origFindMailboxByAddr = mailboxRepository.findByAddress;
  const origCreateGroup = groupRepository.create;
  const origAuditLog = auditService.log;

  const auditCalls = [];
  let createdPayload = null;

  try {
    domainRepository.findActiveVerifiedByName = async (name) =>
      name === "example.com" ? { id: 1, name: "example.com" } : null;
    groupRepository.findByAddress = async (addr) =>
      addr === "existing@example.com" ? { id: 9, address: addr } : null;
    mailboxRepository.findByAddress = async (addr) =>
      addr === "alice@example.com" ? { id: 5, address: addr } : null;
    groupRepository.create = async (data) => {
      createdPayload = data;
      return {
        id: 100,
        domain_id: data.domainId,
        address: data.address,
        name: data.name,
        description: data.description,
        active: true,
        member_count: data.members.length,
        members: data.members.map((m, idx) => ({ id: idx + 1, group_id: 100, member_address: m, mailbox_id: null }))
      };
    };
    auditService.log = async (_req, action, entityType, entityId, details) => {
      auditCalls.push({ action, entityType, entityId, details });
    };

    // Unverified/unknown domain
    await assert.rejects(
      () => groupService.createGroup({}, { address: "all@unknown.com", members: [] }),
      /not active and verified/i
    );

    // Existing group collision
    await assert.rejects(
      () => groupService.createGroup({}, { address: "existing@example.com", members: [] }),
      (err) => err.statusCode === 409
    );

    // Existing mailbox collision
    await assert.rejects(
      () => groupService.createGroup({}, { address: "alice@example.com", members: [] }),
      (err) => err.statusCode === 409
    );

    // Self-membership rejection
    await assert.rejects(
      () => groupService.createGroup({}, { address: "all@example.com", members: ["all@example.com"] }),
      (err) => err.statusCode === 400 && /cannot contain itself/i.test(err.message)
    );

    // Valid creation with deduplication & lowercasing
    const created = await groupService.createGroup({}, {
      address: "ALL@example.com",
      name: "All Team",
      members: ["Alice@example.com", "bob@example.com", "alice@example.com"]
    });
    assert.equal(created.address, "all@example.com");
    assert.deepEqual(createdPayload.members, ["alice@example.com", "bob@example.com"]);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].action, "group.create");
  } finally {
    domainRepository.findActiveVerifiedByName = origFindDomain;
    groupRepository.findByAddress = origFindGroupByAddr;
    mailboxRepository.findByAddress = origFindMailboxByAddr;
    groupRepository.create = origCreateGroup;
    auditService.log = origAuditLog;
  }
});

test("groupService.updateGroup and deleteGroup update members, reject self-membership, and log audit events", async () => {
  const origFindById = groupRepository.findById;
  const origUpdate = groupRepository.update;
  const origDelete = groupRepository.delete;
  const origAuditLog = auditService.log;

  const auditCalls = [];

  try {
    groupRepository.findById = async (id) =>
      id === 10 ? { id: 10, domain_id: 1, address: "all@example.com", name: "All", active: true, members: [] } : null;
    groupRepository.update = async (id, fields) => ({
      id,
      domain_id: 1,
      address: "all@example.com",
      name: fields.name ?? "All",
      active: fields.active ?? true,
      member_count: fields.members?.length ?? 0,
      members: (fields.members || []).map((m, i) => ({ id: i + 1, group_id: id, member_address: m }))
    });
    groupRepository.delete = async (id) =>
      id === 10 ? { id: 10, address: "all@example.com" } : null;
    auditService.log = async (_req, action, entityType, entityId, details) => {
      auditCalls.push({ action, entityType, entityId, details });
    };

    await assert.rejects(
      () => groupService.updateGroup({}, 999, { active: false }),
      (err) => err.statusCode === 404
    );

    await assert.rejects(
      () => groupService.updateGroup({}, 10, { members: ["ALL@example.com"] }),
      (err) => err.statusCode === 400
    );

    const updated = await groupService.updateGroup({}, 10, {
      active: false,
      members: ["alice@example.com", "carol@example.com"]
    });
    assert.equal(updated.active, false);
    assert.equal(updated.member_count, 2);
    assert.equal(auditCalls[0].action, "group.update");

    await groupService.deleteGroup({}, 10);
    assert.equal(auditCalls[1].action, "group.delete");
  } finally {
    groupRepository.findById = origFindById;
    groupRepository.update = origUpdate;
    groupRepository.delete = origDelete;
    auditService.log = origAuditLog;
  }
});

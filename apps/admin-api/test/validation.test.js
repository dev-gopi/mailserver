const test = require("node:test");
const assert = require("node:assert/strict");
const {
  loginSchema,
  changePasswordSchema,
  clientConfigQuerySchema,
  mailboxChangePasswordSchema,
  mailboxIdParamSchema,
  mailboxPasswordNotifyBodySchema,
  mailboxPasswordBulkNotifySchema,
  groupIdParamSchema,
  groupCreateSchema,
  groupUpdateSchema,
  mailDnsSettingsUpdateSchema,
  quarantineBulkSchema,
  quarantineBulkNotifySchema,
  quarantineNotifyBodySchema
} = require("../dist/validation/schemas");
const { validate } = require("../dist/validation/validate");

test("login validation rejects empty credentials", () => {
  assert.throws(() => loginSchema.parse({ username: "", password: "" }));
});

test("login validation requires captcha fields", () => {
  assert.throws(() => loginSchema.parse({ username: "admin", password: "password" }));
  assert.doesNotThrow(() => loginSchema.parse({
    username: "admin",
    password: "password",
    captchaId: "test-captcha-uuid",
    captchaAnswer: "ABCDE"
  }));
});

test("password policy requires a long new password", () => {
  assert.throws(() => changePasswordSchema.parse({ currentPassword: "old", newPassword: "a".repeat(13) }));
  assert.doesNotThrow(() => changePasswordSchema.parse({ currentPassword: "old", newPassword: "a".repeat(14) }));
});

test("mailboxChangePasswordSchema validates email and enforces at least 12 characters", () => {
  assert.throws(() => mailboxChangePasswordSchema.parse({ email: "invalid-email", currentPassword: "old", newPassword: "secretPassword123" }));
  assert.throws(() => mailboxChangePasswordSchema.parse({ email: "user@example.com", currentPassword: "", newPassword: "secretPassword123" }));
  assert.throws(() => mailboxChangePasswordSchema.parse({ email: "user@example.com", currentPassword: "old", newPassword: "short" }));
  assert.doesNotThrow(() => mailboxChangePasswordSchema.parse({ email: "user@example.com", currentPassword: "oldPassword", newPassword: "newSecurePassword123" }));
});

test("validate middleware handles getter-only req.query (Express 5 compatibility)", () => {
  const req = {};
  Object.defineProperty(req, "query", {
    get() {
      return { format: "xml" };
    },
    configurable: true
  });

  let nextCalled = false;
  const res = {
    status() {
      return this;
    },
    json() {}
  };

  const middleware = validate({ query: clientConfigQuerySchema });
  middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.query.format, "xml");
});

test("mailDnsSettingsUpdateSchema validates dynamic DNS settings", () => {
  assert.throws(() => mailDnsSettingsUpdateSchema.parse({}));
  assert.throws(() => mailDnsSettingsUpdateSchema.parse({ mailDomain: "not a domain" }));
  assert.throws(() => mailDnsSettingsUpdateSchema.parse({ mailPublicIp: "999.999.999.999" }));
  assert.throws(() => mailDnsSettingsUpdateSchema.parse({ spfRecord: "invalid spf" }));
  assert.throws(() => mailDnsSettingsUpdateSchema.parse({ dmarcPolicy: "invalid" }));
  assert.doesNotThrow(() => mailDnsSettingsUpdateSchema.parse({
    mailDomain: "testdomain.com",
    mailHostname: "mail.testdomain.com",
    mailPublicIp: "14.194.177.90",
    mxPriority: 10,
    spfRecord: "v=spf1 mx ~all",
    dmarcPolicy: "quarantine",
    rblProviders: [{ name: "Spamhaus", host: "zen.spamhaus.org" }]
  }));
});

test("quarantineBulkSchema and notification schemas validate queue IDs and bounds", () => {
  assert.throws(() => quarantineBulkSchema.parse({ queueIds: [] }));
  assert.throws(() => quarantineBulkSchema.parse({ queueIds: ["bad!id"] }));
  assert.throws(() => quarantineBulkSchema.parse({ queueIds: Array.from({ length: 101 }, (_, i) => `QID00${i}`) }));
  assert.doesNotThrow(() => quarantineBulkSchema.parse({ queueIds: ["4F1A2B3C4D", "9E8D7C6B5A"] }));

  assert.doesNotThrow(() => quarantineNotifyBodySchema.parse(undefined));
  assert.doesNotThrow(() => quarantineNotifyBodySchema.parse({ customMessage: "Please review your outbound mail." }));
  assert.throws(() => quarantineNotifyBodySchema.parse({ customMessage: "x".repeat(2001) }));

  assert.doesNotThrow(() => quarantineBulkNotifySchema.parse({
    queueIds: ["4F1A2B3C4D"],
    customMessage: "Security team notice"
  }));
});

test("mailbox default-password notification schemas validate IDs, URLs, and bounds", () => {
  assert.deepEqual(mailboxIdParamSchema.parse({ id: "42" }), { id: 42 });
  assert.throws(() => mailboxIdParamSchema.parse({ id: "0" }));
  assert.throws(() => mailboxIdParamSchema.parse({ id: "abc" }));

  assert.doesNotThrow(() => mailboxPasswordNotifyBodySchema.parse(undefined));
  assert.doesNotThrow(() => mailboxPasswordNotifyBodySchema.parse({
    customMessage: "Please update your password by Friday.",
    changePasswordUrl: "https://mail.example.com/#mailbox-password"
  }));
  assert.throws(() => mailboxPasswordNotifyBodySchema.parse({
    changePasswordUrl: "javascript:alert(1)"
  }));
  assert.throws(() => mailboxPasswordNotifyBodySchema.parse({
    customMessage: "a".repeat(2001)
  }));

  assert.doesNotThrow(() => mailboxPasswordBulkNotifySchema.parse(undefined));
  assert.doesNotThrow(() => mailboxPasswordBulkNotifySchema.parse({ mailboxIds: [1, 2, 3] }));
  assert.throws(() => mailboxPasswordBulkNotifySchema.parse({ mailboxIds: [] }));
  assert.throws(() => mailboxPasswordBulkNotifySchema.parse({
    mailboxIds: Array.from({ length: 201 }, (_, i) => i + 1)
  }));
});

test("group schemas validate group creation, updates, and member bounds", () => {
  assert.deepEqual(groupIdParamSchema.parse({ id: "7" }), { id: 7 });
  assert.throws(() => groupIdParamSchema.parse({ id: "0" }));

  assert.doesNotThrow(() => groupCreateSchema.parse({
    address: "all@example.com",
    name: "All Staff",
    members: ["alice@example.com", "bob@example.com"]
  }));
  assert.throws(() => groupCreateSchema.parse({ address: "not-an-email" }));
  assert.throws(() => groupCreateSchema.parse({
    address: "all@example.com",
    members: ["bad-member"]
  }));

  assert.doesNotThrow(() => groupUpdateSchema.parse({ active: false }));
  assert.doesNotThrow(() => groupUpdateSchema.parse({ members: ["alice@example.com"] }));
  assert.throws(() => groupUpdateSchema.parse({}));
});

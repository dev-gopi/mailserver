import bcrypt from "bcryptjs";
import { Request } from "express";
import { promises as fs } from "fs";
import path from "path";
import { mailboxRepository } from "../repositories/mailbox.repository";
import { domainRepository } from "../repositories/domain.repository";
import { mailDnsSettingsRepository } from "../repositories/mail-dns-settings.repository";
import { auditService } from "./audit";
import { env } from "../config/env";
import {
  formatSmtpEmail,
  isDeliverableEmail,
  resolveSmtpNotificationContext,
  sendSmtpEmailWithRetryFallback
} from "../utils/smtp-mailer";

export class MailboxService {
  private escapeXml(value: string) {
    return value.replace(/[<>&'"]/g, (character) => ({
      "<": "&lt;",
      ">": "&gt;",
      "&": "&amp;",
      "'": "&apos;",
      '"': "&quot;"
    }[character] as string));
  }

  /**
   * Returns all mailboxes joined from virtual_users (Dovecot's view).
   * Active flag reflects what Dovecot actually sees.
   */
  async getAllMailboxes() {
    return mailboxRepository.findAll();
  }

  async getMailboxesPage(limit: number, offset: number) {
    return mailboxRepository.findPage(limit, offset);
  }

  async getMailboxById(id: number) {
    const mb = await mailboxRepository.findById(id);
    if (!mb) throw new Error("Mailbox not found");
    return mb;
  }

  async createMailbox(
    req: Request,
    input: {
      address: string;
      displayName?: string | null;
      password: string;
      quotaBytes?: number | null;
    }
  ) {
    const address = input.address.toLowerCase().trim();
    const [local, domainName] = address.split("@");

    if (!local || !domainName) {
      throw new Error("Invalid email address format");
    }

    // Domain must be active, verified AND present in virtual_domains (i.e. Postfix accepts it)
    const domain = await domainRepository.findActiveVerifiedByName(domainName);
    if (!domain) {
      throw new Error(
        `Domain "${domainName}" is not active and verified. Verify the domain first.`
      );
    }

    // Cross-check: confirm virtual_domains also exposes this domain
    const virtualDomain = await domainRepository.findVirtualByName(domainName);
    if (!virtualDomain) {
      throw new Error(
        `Domain "${domainName}" is not in the virtual_domains view. It must be active and verified before creating mailboxes.`
      );
    }

    const existing = await mailboxRepository.findByAddress(address);
    if (existing) {
      throw new Error(`Mailbox with address "${address}" already exists`);
    }

    // Store with Dovecot-compatible {BLF-CRYPT} prefix so virtual_users.password
    // is directly usable by Dovecot's authentication driver.
    const bcryptHash = await bcrypt.hash(input.password, 12);
    const passwordHash = `{BLF-CRYPT}${bcryptHash}`;
    const maildir = `${domainName}/${local}/`;

    const mailbox = await mailboxRepository.create({
      domainId: domain.id,
      address,
      displayName: input.displayName || null,
      passwordHash,
      maildir,
      quotaBytes: input.quotaBytes && input.quotaBytes > 0 ? input.quotaBytes : null
    });

    await auditService.log(req, "mailbox.create", "mailbox", mailbox.id, {
      address: mailbox.address,
      quota_bytes: mailbox.quota_bytes
    });

    return {
      ...mailbox,
      domain_name: domain.name
    };
  }

  async updateMailbox(
    req: Request,
    id: number,
    updates: {
      active?: boolean;
      password?: string;
      displayName?: string | null;
      quotaBytes?: number | null;
    }
  ) {
    const existing = await mailboxRepository.findById(id);
    if (!existing) throw new Error("Mailbox not found");

    const repoUpdates: Parameters<typeof mailboxRepository.update>[1] = {};

    if (typeof updates.active === "boolean") {
      repoUpdates.active = updates.active;
    }

    if (updates.password !== undefined) {
      if (!updates.password || updates.password.length < 12) {
        throw new Error("Password must be at least 12 characters");
      }
      const bcryptHash = await bcrypt.hash(updates.password, 12);
      repoUpdates.passwordHash = `{BLF-CRYPT}${bcryptHash}`;
    }

    if (updates.displayName !== undefined) {
      repoUpdates.displayName = updates.displayName || null;
    }

    if (updates.quotaBytes !== undefined) {
      repoUpdates.quotaBytes =
        updates.quotaBytes && updates.quotaBytes > 0 ? updates.quotaBytes : null;
    }

    const updated = await mailboxRepository.update(id, repoUpdates);
    if (!updated) throw new Error("Mailbox update failed");

    await auditService.log(req, "mailbox.update", "mailbox", id, {
      address: updated.address,
      active: updated.active,
      quota_bytes: updated.quota_bytes,
      password_changed: Boolean(updates.password)
    });

    return updated;
  }

  async deleteMailbox(req: Request, id: number) {
    // Fetch via virtual_users first so we have the address and maildir
    const target = await mailboxRepository.findById(id);
    if (!target) throw new Error("Mailbox not found");

    const deleted = await mailboxRepository.delete(id);
    if (!deleted) throw new Error("Mailbox not found");

    // Clean up mailbox directory from storage disk
    try {
      const root = path.resolve(env.mailStoragePath);
      const mailboxPath = path.resolve(root, target.maildir);
      if (mailboxPath.startsWith(`${root}${path.sep}`) && mailboxPath !== root) {
        await fs.rm(mailboxPath, { recursive: true, force: true });
      }
    } catch (err) {
      console.error(`Failed to delete maildir for ${target.address}:`, err);
    }

    await auditService.log(req, "mailbox.delete", "mailbox", id, { address: target.address });
    return deleted;
  }

  /**
   * Verify a user's password against the hash stored in virtual_users /
   * mailboxes.  Mimics exactly what Dovecot does during IMAP login.
   */
  async testUserAuth(req: Request, id: number, password: string) {
    // Use virtual_users-backed findById so only accounts Dovecot can see are tested
    const mailbox = await mailboxRepository.findById(id);
    if (!mailbox) throw new Error("Mailbox not found in virtual_users");

    if (!mailbox.active) {
      await auditService.log(req, "mailbox.auth.failed", "mailbox", id, {
        address: mailbox.address,
        active: false,
        reason: "Account is suspended. IMAP/SMTP login rejected by Dovecot.",
        error: "Mailbox is suspended"
      });
      return {
        success: false,
        address: mailbox.address,
        active: false,
        imapReady: false,
        smtpReady: false,
        message: "Account is suspended. IMAP/SMTP login rejected by Dovecot."
      };
    }

    // Retrieve the raw hash from base table (virtual_users.password = mailboxes.password_hash)
    const storedHash = await mailboxRepository.getPasswordHash(id);
    if (!storedHash) {
      throw new Error("No password hash found for this mailbox");
    }

    // Strip Dovecot scheme prefix before bcrypt.compare
    const cleanHash = storedHash.replace(/^\{BLF-CRYPT\}/i, "");
    const matches = await bcrypt.compare(password, cleanHash);

    if (!matches) {
      await auditService.log(req, "mailbox.auth.failed", "mailbox", id, {
        address: mailbox.address,
        active: mailbox.active,
        reason: "Invalid password. IMAP/SMTP login rejected (Dovecot BLF-CRYPT mismatch).",
        error: "Password verification failed"
      });
    }

    return {
      success: matches,
      address: mailbox.address,
      active: mailbox.active,
      imapReady: matches && mailbox.active,
      smtpReady: matches && mailbox.active,
      dovecotScheme: "BLF-CRYPT",
      message: matches
        ? "Credentials valid! Mailbox can authenticate via Thunderbird / IMAP (993 SSL) and SMTP (587 STARTTLS)."
        : "Invalid password. IMAP/SMTP login rejected (Dovecot BLF-CRYPT mismatch)."
    };
  }

  /**
   * Allows a mailbox user to change their own password using their existing password
   * (e.g. the initial password created by the administrator).
   */
  async changePasswordByMailboxUser(
    req: Request,
    input: {
      email: string;
      currentPassword: string;
      newPassword: string;
    }
  ) {
    const address = input.email.toLowerCase().trim();
    const mailbox = await mailboxRepository.findByAddress(address);
    if (!mailbox) {
      throw new Error("Invalid email address or current password");
    }

    if (!mailbox.active) {
      throw new Error("Account is suspended. Please contact your system administrator.");
    }

    const storedHash = await mailboxRepository.getPasswordHash(mailbox.id);
    if (!storedHash) {
      throw new Error("Invalid email address or current password");
    }

    const cleanHash = storedHash.replace(/^\{BLF-CRYPT\}/i, "");
    const matches = await bcrypt.compare(input.currentPassword, cleanHash);

    if (!matches) {
      await auditService.log(req, "mailbox.self_password_change.failed", "mailbox", mailbox.id, {
        address: mailbox.address,
        reason: "Invalid current password"
      });
      throw new Error("Invalid email address or current password");
    }

    if (input.currentPassword === input.newPassword) {
      throw new Error("New password must be different from current password");
    }

    if (input.newPassword.length < 12) {
      throw new Error("New password must be at least 12 characters");
    }

    const bcryptHash = await bcrypt.hash(input.newPassword, 12);
    const passwordHash = `{BLF-CRYPT}${bcryptHash}`;

    await mailboxRepository.update(mailbox.id, {
      passwordHash
    });

    await auditService.log(req, "mailbox.self_password_change.success", "mailbox", mailbox.id, {
      address: mailbox.address
    });

    return {
      success: true,
      address: mailbox.address,
      message: "Mailbox password successfully updated. You can now use your new password with your mail client."
    };
  }

  /**
   * Returns Thunderbird / Apple Mail / Outlook auto-configure payload for a
   * given email address or domain.
   */
  async getClientConfig(emailOrDomain?: string) {
    const settings = await mailDnsSettingsRepository.get();
    let domain = settings.mail_domain;
    let email = `user@${domain}`;

    if (emailOrDomain) {
      if (emailOrDomain.includes("@")) {
        email = emailOrDomain;
        domain = emailOrDomain.split("@")[1];
      } else {
        domain = emailOrDomain;
        email = `user@${domain}`;
      }
    }

    // Client-facing settings must always use the selected mailbox domain's
    // public host. The server-level hostname may be an internal bootstrap
    // value and must never be shown to an email client.
    const mailHost = `mail.${domain}`;

    const xmlDomain = this.escapeXml(domain);
    const xmlEmail = this.escapeXml(email);
    const thunderbirdXml = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${xmlDomain}">
    <domain>${xmlDomain}</domain>
    <displayName>Mail Server (${xmlDomain})</displayName>
    <displayShortName>${xmlDomain}</displayShortName>
    <incomingServer type="imap">
      <hostname>${this.escapeXml(mailHost)}</hostname>
      <port>${env.client.imapPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>${xmlEmail}</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${this.escapeXml(mailHost)}</hostname>
      <port>${env.client.smtpPort}</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>${xmlEmail}</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;

    return {
      domain,
      email,
      incoming: {
        protocol: "IMAP",
        hostname: mailHost,
        port: env.client.imapPort,
        socketType: "SSL/TLS",
        authentication: "Normal password",
        username: email,
        alternativePort: env.client.imapStarttlsEnabled ? env.client.imapAlternativePort : null,
        alternativeSocketType: env.client.imapStarttlsEnabled ? "STARTTLS (TLS required)" : "Disabled by default"
      },
      pop3: {
        protocol: "POP3",
        hostname: mailHost,
        port: env.client.pop3Port,
        alternativePort: env.client.pop3StarttlsEnabled ? env.client.pop3AlternativePort : null,
        socketType: "SSL/TLS",
        alternativeSocketType: env.client.pop3StarttlsEnabled ? "STARTTLS (TLS required)" : "Disabled by default",
        authentication: "Normal password",
        username: email
      },
      outgoing: {
        protocol: "SMTP",
        hostname: mailHost,
        port: env.client.smtpPort,
        socketType: "STARTTLS",
        alternativePort: env.client.smtpAlternativePort,
        alternativeSocketType: "SSL/TLS",
        plaintextPort: env.client.smtpPlainPort,
        plaintextSocketType: "Server-to-server only; SMTP AUTH disabled",
        authentication: "Normal password",
        username: email
      },
      thunderbirdXml
    };
  }

  async getMailboxStats() {
    return mailboxRepository.countStats();
  }

  private buildPasswordChangeLink(
    address: string,
    mailHostname: string,
    changePasswordUrl?: string
  ): string {
    const encodedEmail = encodeURIComponent(address);
    if (changePasswordUrl) {
      const base = changePasswordUrl.replace(/#.*$/, "").replace(/\/+$/, "");
      return `${base}/#mailbox-password?email=${encodedEmail}`;
    }
    return `https://${mailHostname}/#mailbox-password?email=${encodedEmail}`;
  }

  private assertEligibleForDefaultPasswordReminder(mailbox: {
    address: string;
    active: boolean;
    password_changed_at?: string | Date | null;
  }) {
    if (!mailbox.active) {
      const error = new Error(`Mailbox "${mailbox.address}" is suspended and cannot be notified`) as Error & { statusCode?: number };
      error.statusCode = 422;
      throw error;
    }
    if (mailbox.password_changed_at) {
      const error = new Error(`Mailbox "${mailbox.address}" has already changed its initial password`) as Error & { statusCode?: number };
      error.statusCode = 422;
      throw error;
    }
    if (!isDeliverableEmail(mailbox.address)) {
      const error = new Error(`Mailbox address "${mailbox.address}" is not deliverable`) as Error & { statusCode?: number };
      error.statusCode = 422;
      throw error;
    }
  }

  private async deliverDefaultPasswordReminder(
    mailbox: {
      id: number;
      address: string;
      display_name?: string | null;
      active: boolean;
      password_changed_at?: string | Date | null;
    },
    ctx: { sender: string; domain: string; mailHostname: string },
    options?: { customMessage?: string; changePasswordUrl?: string }
  ) {
    this.assertEligibleForDefaultPasswordReminder(mailbox);

    const changeLink = this.buildPasswordChangeLink(
      mailbox.address,
      ctx.mailHostname,
      options?.changePasswordUrl
    );
    const greetingName = mailbox.display_name?.trim() || mailbox.address;
    const messageId = `<default-password-reminder-${mailbox.id}-${Date.now()}@${ctx.domain}>`;
    const subject = "Action Required: Please change your initial email password";
    const bodyLines = [
      `Hello ${greetingName},`,
      "",
      "This is a security reminder from your mail administrator.",
      "",
      `Your mailbox (${mailbox.address}) is still using the initial/default password assigned when your account was created.`,
      "For the security of your account and organization, please change your password immediately.",
      "",
      "How to change your password:",
      `  1. Open the self-service password change page: ${changeLink}`,
      `  2. Enter your email address (${mailbox.address}) and your current (initial) password.`,
      "  3. Choose a strong new password (at least 12 characters) and save.",
      ...(options?.customMessage?.trim()
        ? ["", "Additional administrator note:", options.customMessage.trim()]
        : []),
      "",
      "If you have already changed your password or need assistance signing in, please contact your mail administrator."
    ];

    const rawMessage = formatSmtpEmail(ctx.sender, mailbox.address, subject, bodyLines.join("\n"), messageId);
    const delivery = await sendSmtpEmailWithRetryFallback(ctx.sender, mailbox.address, rawMessage, ctx.mailHostname);
    return {
      mailboxId: mailbox.id,
      recipient: mailbox.address,
      messageId,
      deliveryStatus: delivery.status,
      queueResponse: delivery.queueResponse ?? `Queued for automatic retry (${delivery.jobId})`,
      sentAt: new Date().toISOString()
    };
  }

  async notifyDefaultPasswordUser(
    req: Request,
    id: number,
    options?: { customMessage?: string; changePasswordUrl?: string }
  ) {
    const mailbox = await mailboxRepository.findById(id);
    if (!mailbox) {
      const error = new Error("Mailbox not found") as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }

    this.assertEligibleForDefaultPasswordReminder(mailbox);
    const ctx = await resolveSmtpNotificationContext("security");
    const delivery = await this.deliverDefaultPasswordReminder(mailbox, ctx, options);
    const result = { success: true, ...delivery };
    await auditService.log(req, "mailbox.notify_default_password", "mailbox", mailbox.id, result);
    return result;
  }

  async notifyDefaultPasswordUsersBulk(
    req: Request,
    options?: { mailboxIds?: number[]; customMessage?: string; changePasswordUrl?: string }
  ) {
    const allMailboxes = await mailboxRepository.findAll();
    const idFilter = options?.mailboxIds ? new Set(options.mailboxIds) : null;

    const targets = allMailboxes.filter((m) => {
      if (idFilter && !idFilter.has(m.id)) return false;
      if (idFilter) return true;
      return m.active && !m.password_changed_at;
    });

    if (targets.length === 0) {
      return {
        success: true,
        total: 0,
        succeeded: 0,
        failed: 0,
        results: [] as Array<{ mailboxId: number; address: string; status: "succeeded" | "failed"; message: string }>
      };
    }

    const ctx = await resolveSmtpNotificationContext("security");
    const results: Array<{ mailboxId: number; address: string; status: "succeeded" | "failed"; message: string }> = [];

    for (const mailbox of targets) {
      try {
        const delivery = await this.deliverDefaultPasswordReminder(mailbox, ctx, options);
        results.push({
          mailboxId: mailbox.id,
          address: mailbox.address,
          status: "succeeded",
          message: `Notification queued (${delivery.messageId})`
        });
      } catch (err: any) {
        results.push({
          mailboxId: mailbox.id,
          address: mailbox.address,
          status: "failed",
          message: err?.message || "Failed to send notification"
        });
      }
    }

    const succeeded = results.filter((r) => r.status === "succeeded").length;
    const failed = results.length - succeeded;
    const summary = {
      success: failed === 0,
      total: results.length,
      succeeded,
      failed,
      results
    };
    await auditService.log(req, "mailbox.notify_default_password_bulk", "mailbox", "bulk", {
      total: results.length,
      succeeded,
      failed
    });
    return summary;
  }
}

export const mailboxService = new MailboxService();

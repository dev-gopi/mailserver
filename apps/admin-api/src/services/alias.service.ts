import { Request } from "express";
import { aliasRepository } from "../repositories/alias.repository";
import { domainRepository } from "../repositories/domain.repository";
import { mailboxRepository } from "../repositories/mailbox.repository";
import { auditService } from "./audit";
import {
  formatSmtpEmail,
  isDeliverableEmail,
  resolveSmtpNotificationContext,
  sendSmtpEmailWithRetryFallback
} from "../utils/smtp-mailer";

export class AliasService {
  /** Admin view — all aliases including inactive ones. */
  async getAllAliases() {
    return aliasRepository.findAll();
  }

  async getAliasesPage(limit: number, offset: number) {
    return aliasRepository.findPage(limit, offset);
  }

  /** Mail-routing view — only active aliases (mirrors virtual_aliases). */
  async getActiveAliases() {
    return aliasRepository.findAllActive();
  }

  async getAliasById(id: number) {
    const alias = await aliasRepository.findById(id);
    if (!alias) throw new Error("Alias not found");
    return alias;
  }

  private async sendSingleAliasNotification(
    event: "created" | "removed" | "enabled" | "disabled",
    recipient: string,
    cleanSource: string,
    cleanDest: string,
    ctx: Awaited<ReturnType<typeof resolveSmtpNotificationContext>>
  ): Promise<{ recipient: string; status: "sent" | "queued_for_retry" | "failed"; jobId?: string; error?: string }> {
    const subjectMap: Record<typeof event, string> = {
      created: `Email Alias Created: ${cleanSource} -> ${cleanDest}`,
      removed: `Email Alias Removed: ${cleanSource} -> ${cleanDest}`,
      enabled: `Email Alias Enabled: ${cleanSource} -> ${cleanDest}`,
      disabled: `Email Alias Disabled: ${cleanSource} -> ${cleanDest}`
    };
    const introMap: Record<typeof event, string> = {
      created: "This is an automated notification from your mail server confirming that a new email alias has been created:",
      removed: "This is an automated notification from your mail server confirming that an email alias has been removed:",
      enabled: "This is an automated notification from your mail server confirming that an email alias has been enabled:",
      disabled: "This is an automated notification from your mail server confirming that an email alias has been disabled:"
    };
    const statusMap: Record<typeof event, string> = {
      created: "Active (emails sent to the source address will forward to the destination)",
      removed: "Removed (emails sent to the source address will no longer forward to the destination)",
      enabled: "Active (emails sent to the source address will forward to the destination)",
      disabled: "Disabled (forwarding is paused; emails sent to the source address will not forward to the destination)"
    };

    const subject = subjectMap[event];
    const roleNote =
      recipient === cleanSource && recipient === cleanDest
        ? "your address (source and destination)"
        : recipient === cleanSource
          ? `source address (${cleanSource})`
          : `forwarding destination (${cleanDest})`;

    const bodyLines = [
      "Hello,",
      "",
      introMap[event],
      "",
      `  - Source Alias: ${cleanSource}`,
      `  - Forwarding Destination: ${cleanDest}`,
      `  - Affected Role: ${roleNote}`,
      `  - Status: ${statusMap[event]}`,
      "",
      "If you did not expect this change, please contact your mail administrator immediately."
    ];

    const messageId = `<alias-${event}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@${ctx.domain}>`;
    const rawMessage = formatSmtpEmail(ctx.sender, recipient, subject, bodyLines.join("\n"), messageId);
    try {
      const delivery = await sendSmtpEmailWithRetryFallback(ctx.sender, recipient, rawMessage, ctx.mailHostname);
      return {
        recipient,
        status: delivery.status,
        ...(delivery.jobId ? { jobId: delivery.jobId } : {})
      };
    } catch (err: any) {
      return { recipient, status: "failed", error: err?.message || "SMTP delivery failed" };
    }
  }

  private summarizeNotificationResults(
    results: Array<{ recipient: string; status: "sent" | "queued_for_retry" | "failed"; jobId?: string; error?: string }>
  ) {
    const sent = results.filter((r) => r.status === "sent").length;
    const queuedForRetry = results.filter((r) => r.status === "queued_for_retry").length;
    return {
      attempted: results.length,
      sent,
      queuedForRetry,
      failed: results.length - sent - queuedForRetry,
      results
    };
  }

  private async sendAliasLifecycleNotifications(
    event: "created" | "removed" | "enabled" | "disabled",
    source: string,
    destination: string,
    overrideRecipients?: string[]
  ) {
    const cleanSource = source.toLowerCase().trim();
    const cleanDest = destination.toLowerCase().trim();

    let targetAddresses: string[];
    if (overrideRecipients) {
      targetAddresses = overrideRecipients;
    } else {
      targetAddresses = [cleanDest];
      if (cleanSource && cleanSource !== cleanDest) {
        const sourceMailbox = await mailboxRepository.findByAddress(cleanSource).catch(() => null);
        if (sourceMailbox?.active) {
          targetAddresses.unshift(cleanSource);
        }
      }
    }

    const recipients = Array.from(
      new Set(targetAddresses.map((addr) => addr.toLowerCase().trim()).filter((addr) => isDeliverableEmail(addr)))
    );
    if (recipients.length === 0) {
      return this.summarizeNotificationResults([]);
    }

    let ctx: Awaited<ReturnType<typeof resolveSmtpNotificationContext>>;
    try {
      ctx = await resolveSmtpNotificationContext("security");
    } catch (err: any) {
      return this.summarizeNotificationResults(
        recipients.map((recipient) => ({
          recipient,
          status: "failed" as const,
          error: err?.message || "SMTP delivery unavailable"
        }))
      );
    }

    const results: Array<{ recipient: string; status: "sent" | "queued_for_retry" | "failed"; jobId?: string; error?: string }> = [];
    for (const recipient of recipients) {
      results.push(await this.sendSingleAliasNotification(event, recipient, cleanSource, cleanDest, ctx));
    }
    return this.summarizeNotificationResults(results);
  }

  async createAlias(req: Request, source: string, destination: string) {
    const cleanSource = source.toLowerCase().trim();
    const cleanDest = destination.toLowerCase().trim();

    const domainPart = cleanSource.split("@")[1];
    if (!domainPart) throw new Error("Invalid source email address");

    // Domain must be active, verified, and present in virtual_domains
    const domain = await domainRepository.findActiveVerifiedByName(domainPart);
    if (!domain) {
      throw new Error(
        `Domain "${domainPart}" is not active and verified. Verify the domain first.`
      );
    }

    // Also confirm Postfix can accept mail for this domain
    const virtualDomain = await domainRepository.findVirtualByName(domainPart);
    if (!virtualDomain) {
      throw new Error(
        `Domain "${domainPart}" is not in virtual_domains. It must be active and verified.`
      );
    }

    if (await aliasRepository.exists(cleanSource, cleanDest)) {
      throw new Error(`An alias for ${cleanSource} -> ${cleanDest} already exists`);
    }

    // 1. Before activating the forwarding rule, notify the source mailbox (if it
    // is an active local mailbox) so Postfix delivers to its own inbox before
    // virtual_alias_maps starts forwarding `cleanSource` -> `cleanDest`.
    const preCreateResults: Array<{ recipient: string; status: "sent" | "queued_for_retry" | "failed"; jobId?: string; error?: string }> = [];
    if (cleanSource !== cleanDest) {
      const sourceMailbox = await mailboxRepository.findByAddress(cleanSource).catch(() => null);
      if (sourceMailbox?.active && isDeliverableEmail(cleanSource)) {
        const preNotify = await this.sendAliasLifecycleNotifications("created", cleanSource, cleanDest, [cleanSource]);
        preCreateResults.push(...preNotify.results);
      }
    }

    try {
      // 2. Activate the forwarding rule in PostgreSQL (Postfix virtual_aliases)
      const alias = await aliasRepository.create(domain.id, cleanSource, cleanDest);

      // 3. Notify the destination mailbox after forwarding is active
      const postNotify = await this.sendAliasLifecycleNotifications("created", alias.source, alias.destination, [alias.destination]);
      const notifications = this.summarizeNotificationResults([...preCreateResults, ...postNotify.results]);

      await auditService.log(req, "alias.create", "alias", alias.id, {
        source: alias.source,
        destination: alias.destination,
        notifications
      });

      return {
        ...alias,
        domain_name: domain.name,
        notifications
      };
    } catch (err: any) {
      if (err?.code === "23505") {
        throw new Error(`An alias for ${cleanSource} -> ${cleanDest} already exists`);
      }
      throw err;
    }
  }

  async updateActive(req: Request, id: number, active: boolean) {
    const existing = await aliasRepository.findById(id);
    if (!existing) throw new Error("Alias not found");

    const cleanSource = existing.source.toLowerCase().trim();
    const cleanDest = existing.destination.toLowerCase().trim();

    if (active) {
      // Notify active source mailbox BEFORE re-enabling forwarding so it
      // receives the message in its own inbox rather than forwarding to dest.
      const preEnableResults: Array<{ recipient: string; status: "sent" | "queued_for_retry" | "failed"; jobId?: string; error?: string }> = [];
      if (!existing.active && cleanSource !== cleanDest) {
        const sourceMailbox = await mailboxRepository.findByAddress(cleanSource).catch(() => null);
        if (sourceMailbox?.active && isDeliverableEmail(cleanSource)) {
          const preNotify = await this.sendAliasLifecycleNotifications("enabled", cleanSource, cleanDest, [cleanSource]);
          preEnableResults.push(...preNotify.results);
        }
      }

      const alias = await aliasRepository.updateActive(id, true);
      if (!alias) throw new Error("Alias not found");

      const postNotify = existing.active
        ? this.summarizeNotificationResults([])
        : await this.sendAliasLifecycleNotifications("enabled", alias.source, alias.destination, [alias.destination]);
      const notifications = this.summarizeNotificationResults([...preEnableResults, ...postNotify.results]);

      await auditService.log(req, "alias.update", "alias", alias.id, {
        active: alias.active,
        notifications
      });
      return { ...alias, notifications };
    }

    // Disabling: turn off forwarding first, then notify both source (if active
    // local mailbox) and destination.
    const alias = await aliasRepository.updateActive(id, false);
    if (!alias) throw new Error("Alias not found");

    const notifications = existing.active
      ? await this.sendAliasLifecycleNotifications("disabled", alias.source, alias.destination)
      : this.summarizeNotificationResults([]);

    await auditService.log(req, "alias.update", "alias", alias.id, {
      active: alias.active,
      notifications
    });
    return { ...alias, notifications };
  }

  async deleteAlias(req: Request, id: number) {
    const deleted = await aliasRepository.delete(id);
    if (!deleted) throw new Error("Alias not found");

    const notifications = await this.sendAliasLifecycleNotifications(
      "removed",
      deleted.source,
      deleted.destination || ""
    );
    await auditService.log(req, "alias.delete", "alias", id, {
      source: deleted.source,
      destination: deleted.destination,
      notifications
    });
    return { ...deleted, notifications };
  }

  async getAliasStats() {
    return aliasRepository.countStats();
  }
}

export const aliasService = new AliasService();

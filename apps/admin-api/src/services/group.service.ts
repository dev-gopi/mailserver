import { Request } from "express";
import { domainRepository } from "../repositories/domain.repository";
import { mailboxRepository } from "../repositories/mailbox.repository";
import { groupRepository } from "../repositories/group.repository";
import { auditService } from "./audit";

export class GroupService {
  async getAllGroups() {
    return groupRepository.findAll();
  }

  async getGroupsPage(limit: number, offset: number) {
    return groupRepository.findPage(limit, offset);
  }

  async getGroupById(id: number) {
    const group = await groupRepository.findById(id);
    if (!group) {
      const error = new Error("Group not found") as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }
    return group;
  }

  private normalizeMembers(groupAddress: string, members: string[]): string[] {
    const normalized = Array.from(
      new Set(members.map((m) => m.toLowerCase().trim()).filter(Boolean))
    );
    if (normalized.includes(groupAddress)) {
      const error = new Error(`Group "${groupAddress}" cannot contain itself as a member`) as Error & { statusCode?: number };
      error.statusCode = 400;
      throw error;
    }
    return normalized;
  }

  async createGroup(
    req: Request,
    input: {
      address: string;
      name?: string | null;
      description?: string | null;
      members?: string[];
    }
  ) {
    const address = input.address.toLowerCase().trim();
    const [local, domainName] = address.split("@");
    if (!local || !domainName) {
      throw new Error("Invalid group email address format");
    }

    const domain = await domainRepository.findActiveVerifiedByName(domainName);
    if (!domain) {
      throw new Error(`Domain "${domainName}" is not active and verified. Verify the domain first.`);
    }

    const existingGroup = await groupRepository.findByAddress(address);
    if (existingGroup) {
      const error = new Error(`Group "${address}" already exists`) as Error & { statusCode?: number };
      error.statusCode = 409;
      throw error;
    }

    const existingMailbox = await mailboxRepository.findByAddress(address);
    if (existingMailbox) {
      const error = new Error(`A mailbox with address "${address}" already exists. Use a distinct group address.`) as Error & { statusCode?: number };
      error.statusCode = 409;
      throw error;
    }

    const members = this.normalizeMembers(address, input.members ?? []);
    const created = await groupRepository.create({
      domainId: domain.id,
      address,
      name: input.name?.trim() || null,
      description: input.description?.trim() || null,
      members
    });

    await auditService.log(req, "group.create", "mail_group", created.id, {
      address: created.address,
      name: created.name,
      member_count: created.member_count ?? members.length
    });

    return created;
  }

  async updateGroup(
    req: Request,
    id: number,
    updates: {
      name?: string | null;
      description?: string | null;
      active?: boolean;
      members?: string[];
    }
  ) {
    const existing = await groupRepository.findById(id);
    if (!existing) {
      const error = new Error("Group not found") as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }

    const normalizedMembers = updates.members !== undefined
      ? this.normalizeMembers(existing.address.toLowerCase(), updates.members)
      : undefined;

    const updated = await groupRepository.update(id, {
      ...(updates.name !== undefined ? { name: updates.name?.trim() || null } : {}),
      ...(updates.description !== undefined ? { description: updates.description?.trim() || null } : {}),
      ...(typeof updates.active === "boolean" ? { active: updates.active } : {}),
      ...(normalizedMembers !== undefined ? { members: normalizedMembers } : {})
    });

    if (!updated) {
      const error = new Error("Group not found") as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }

    await auditService.log(req, "group.update", "mail_group", updated.id, {
      address: updated.address,
      active: updated.active,
      member_count: updated.member_count ?? updated.members?.length ?? 0
    });

    return updated;
  }

  async deleteGroup(req: Request, id: number) {
    const deleted = await groupRepository.delete(id);
    if (!deleted) {
      const error = new Error("Group not found") as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }
    await auditService.log(req, "group.delete", "mail_group", deleted.id, {
      address: deleted.address
    });
    return deleted;
  }
}

export const groupService = new GroupService();

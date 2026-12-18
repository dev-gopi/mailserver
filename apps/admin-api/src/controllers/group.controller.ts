import { Request, Response } from "express";
import { groupService } from "../services/group.service";

const canWrite = (req: Request) => req.admin?.role !== "viewer";

export class GroupController {
  async list(req: Request, res: Response) {
    try {
      const { limit, offset } = req.query as { limit?: number; offset?: number };
      if (limit !== undefined || offset !== undefined) {
        const pageLimit = limit ?? 25;
        const pageOffset = offset ?? 0;
        const page = await groupService.getGroupsPage(pageLimit, pageOffset);
        return res.json({
          items: page.items,
          pagination: {
            limit: pageLimit,
            offset: pageOffset,
            total: page.total,
            hasMore: pageOffset + page.items.length < page.total
          }
        });
      }
      const groups = await groupService.getAllGroups();
      return res.json(groups);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to list groups" });
    }
  }

  async get(req: Request, res: Response) {
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid group ID" });

    try {
      const group = await groupService.getGroupById(id);
      return res.json(group);
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 404;
      return res.status(status).json({ error: err?.message || "Group not found" });
    }
  }

  async create(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const created = await groupService.createGroup(req, req.body);
      return res.status(201).json(created);
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 400;
      return res.status(status).json({ error: err?.message || "Failed to create group" });
    }
  }

  async update(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid group ID" });

    try {
      const updated = await groupService.updateGroup(req, id, req.body);
      return res.json(updated);
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 400;
      return res.status(status).json({ error: err?.message || "Failed to update group" });
    }
  }

  async delete(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid group ID" });

    try {
      await groupService.deleteGroup(req, id);
      return res.status(204).end();
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 404;
      return res.status(status).json({ error: err?.message || "Failed to delete group" });
    }
  }
}

export const groupController = new GroupController();

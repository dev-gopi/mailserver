import { PoolClient } from "pg";
import { db } from "../db/pool";
import { MailGroupEntity, MailGroupMemberEntity } from "../models/entities";

export class GroupRepository {
  private async attachMembers(groups: MailGroupEntity[]): Promise<MailGroupEntity[]> {
    if (groups.length === 0) return [];
    const groupIds = groups.map((g) => g.id);
    const membersRes = await db.query<MailGroupMemberEntity>(
      `SELECT
         gm.id,
         gm.group_id,
         gm.member_address,
         gm.mailbox_id,
         m.display_name,
         m.active AS mailbox_active,
         gm.created_at
       FROM mail_group_members gm
       LEFT JOIN mailboxes m ON m.id = gm.mailbox_id
       WHERE gm.group_id = ANY($1::bigint[])
       ORDER BY gm.member_address ASC`,
      [groupIds]
    );

    const byGroup = new Map<number, MailGroupMemberEntity[]>();
    for (const row of membersRes.rows) {
      const list = byGroup.get(row.group_id) || [];
      list.push(row);
      byGroup.set(row.group_id, list);
    }

    return groups.map((group) => {
      const members = byGroup.get(group.id) || [];
      return {
        ...group,
        member_count: members.length,
        members
      };
    });
  }

  async findAll(): Promise<MailGroupEntity[]> {
    const res = await db.query<MailGroupEntity>(`
      SELECT
        g.id,
        g.domain_id,
        d.name AS domain_name,
        g.address,
        g.name,
        g.description,
        g.active,
        g.created_at,
        g.updated_at
      FROM mail_groups g
      JOIN domains d ON d.id = g.domain_id
      ORDER BY g.address ASC
    `);
    return this.attachMembers(res.rows);
  }

  async findPage(limit: number, offset: number): Promise<{ items: MailGroupEntity[]; total: number }> {
    const [rows, count] = await Promise.all([
      db.query<MailGroupEntity>(
        `SELECT
           g.id,
           g.domain_id,
           d.name AS domain_name,
           g.address,
           g.name,
           g.description,
           g.active,
           g.created_at,
           g.updated_at
         FROM mail_groups g
         JOIN domains d ON d.id = g.domain_id
         ORDER BY g.address ASC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      db.query<{ total: string }>("SELECT count(*)::text AS total FROM mail_groups")
    ]);
    const items = await this.attachMembers(rows.rows);
    return { items, total: Number(count.rows[0]?.total || 0) };
  }

  async findById(id: number): Promise<MailGroupEntity | null> {
    const res = await db.query<MailGroupEntity>(
      `SELECT
         g.id,
         g.domain_id,
         d.name AS domain_name,
         g.address,
         g.name,
         g.description,
         g.active,
         g.created_at,
         g.updated_at
       FROM mail_groups g
       JOIN domains d ON d.id = g.domain_id
       WHERE g.id = $1`,
      [id]
    );
    if (!res.rows[0]) return null;
    const [group] = await this.attachMembers([res.rows[0]]);
    return group;
  }

  async findByAddress(address: string): Promise<MailGroupEntity | null> {
    const res = await db.query<MailGroupEntity>(
      `SELECT
         g.id,
         g.domain_id,
         d.name AS domain_name,
         g.address,
         g.name,
         g.description,
         g.active,
         g.created_at,
         g.updated_at
       FROM mail_groups g
       JOIN domains d ON d.id = g.domain_id
       WHERE g.address = $1`,
      [address.toLowerCase()]
    );
    if (!res.rows[0]) return null;
    const [group] = await this.attachMembers([res.rows[0]]);
    return group;
  }

  private async syncMembers(client: PoolClient, groupId: number, memberAddresses: string[]): Promise<void> {
    await client.query("DELETE FROM mail_group_members WHERE group_id = $1", [groupId]);
    if (memberAddresses.length === 0) return;

    const normalized = Array.from(new Set(memberAddresses.map((m) => m.toLowerCase().trim()).filter(Boolean)));
    if (normalized.length === 0) return;

    const mailboxRes = await client.query<{ id: number; address: string }>(
      "SELECT id, address FROM mailboxes WHERE address = ANY($1::citext[])",
      [normalized]
    );
    const mailboxMap = new Map<string, number>();
    for (const row of mailboxRes.rows) {
      mailboxMap.set(row.address.toLowerCase(), row.id);
    }

    for (const memberAddress of normalized) {
      const mailboxId = mailboxMap.get(memberAddress) ?? null;
      await client.query(
        `INSERT INTO mail_group_members (group_id, member_address, mailbox_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (group_id, member_address) DO NOTHING`,
        [groupId, memberAddress, mailboxId]
      );
    }
  }

  async create(data: {
    domainId: number;
    address: string;
    name: string | null;
    description: string | null;
    members: string[];
  }): Promise<MailGroupEntity> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<MailGroupEntity>(
        `INSERT INTO mail_groups (domain_id, address, name, description)
         VALUES ($1, $2, $3, $4)
         RETURNING id, domain_id, address, name, description, active, created_at, updated_at`,
        [data.domainId, data.address.toLowerCase(), data.name, data.description]
      );
      const created = res.rows[0];
      await this.syncMembers(client, created.id, data.members);
      await client.query("COMMIT");
      return (await this.findById(created.id)) || created;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async update(
    id: number,
    fields: {
      name?: string | null;
      description?: string | null;
      active?: boolean;
      members?: string[];
    }
  ): Promise<MailGroupEntity | null> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const updates: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (fields.name !== undefined) {
        updates.push(`name = $${idx++}`);
        values.push(fields.name);
      }
      if (fields.description !== undefined) {
        updates.push(`description = $${idx++}`);
        values.push(fields.description);
      }
      if (fields.active !== undefined) {
        updates.push(`active = $${idx++}`);
        values.push(fields.active);
      }

      if (updates.length > 0) {
        values.push(id);
        const res = await client.query<MailGroupEntity>(
          `UPDATE mail_groups
           SET ${updates.join(", ")}
           WHERE id = $${idx}
           RETURNING id`,
          values
        );
        if (!res.rows[0]) {
          await client.query("ROLLBACK");
          return null;
        }
      } else {
        const check = await client.query<{ id: number }>("SELECT id FROM mail_groups WHERE id = $1", [id]);
        if (!check.rows[0]) {
          await client.query("ROLLBACK");
          return null;
        }
      }

      if (fields.members !== undefined) {
        await this.syncMembers(client, id, fields.members);
      }

      await client.query("COMMIT");
      return this.findById(id);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(id: number): Promise<MailGroupEntity | null> {
    const res = await db.query<MailGroupEntity>(
      "DELETE FROM mail_groups WHERE id = $1 RETURNING id, domain_id, address, name, description, active, created_at, updated_at",
      [id]
    );
    return res.rows[0] || null;
  }

  async countStats(): Promise<{ total: number; active: number }> {
    const [totalRes, activeRes] = await Promise.all([
      db.query<{ total: number }>("SELECT count(*)::int AS total FROM mail_groups"),
      db.query<{ active: number }>(
        `SELECT count(*)::int AS active
         FROM mail_groups g
         JOIN domains d ON d.id = g.domain_id
         WHERE g.active AND d.active AND d.verified_at IS NOT NULL`
      )
    ]);
    return {
      total: totalRes.rows[0].total,
      active: activeRes.rows[0].active
    };
  }
}

export const groupRepository = new GroupRepository();

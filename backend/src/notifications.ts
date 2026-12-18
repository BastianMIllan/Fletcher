// NOTIFICATIONS — per-user inbox for social events: someone followed you, liked or replied to
// your post, @mentioned you, or (bell on) a wallet you follow made a new post. Connected wallet
// = identity. One atomic JSON, bounded per user. No self-notifications.

export type NotifType = "follow" | "like" | "reply" | "mention" | "post";

export type Notification = {
  id: string;
  user: string; // recipient wallet (lowercased)
  type: NotifType;
  from: string; // actor wallet (lowercased)
  postId?: string;
  at: number;
  read: boolean;
};

const PER_USER_CAP = 200;

export type NotificationStore = {
  add(input: { user: string; type: NotifType; from: string; postId?: string }): void;
  list(user: string, limit?: number): Notification[];
  unreadCount(user: string): number;
  markAllRead(user: string): void;
};

export function notificationStore(dataDir: string): NotificationStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const path = `${dataDir}/notifications.json`;
  const byUser = new Map<string, Notification[]>();

  try {
    if (fs.existsSync(path)) {
      const raw = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, Notification[]>;
      for (const [u, list] of Object.entries(raw)) byUser.set(u, list);
    }
  } catch {
    byUser.clear();
  }

  const persist = () => {
    try {
      const tmp = `${path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(byUser)));
      fs.renameSync(tmp, path);
    } catch {
      /* best effort */
    }
  };

  const genId = () => `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  return {
    add({ user, type, from, postId }) {
      const u = user.toLowerCase();
      const f = from.toLowerCase();
      if (u === f) return; // never notify yourself about your own action
      const list = byUser.get(u) ?? [];
      // Collapse like-spam: one like notification per (actor, post); re-liking bumps it to top.
      if (type === "like" && postId) {
        const i = list.findIndex((n) => n.type === "like" && n.from === f && n.postId === postId);
        if (i >= 0) list.splice(i, 1);
      }
      list.push({ id: genId(), user: u, type, from: f, postId, at: Date.now(), read: false });
      if (list.length > PER_USER_CAP) list.splice(0, list.length - PER_USER_CAP);
      byUser.set(u, list);
      persist();
    },
    list: (user, limit = 50) =>
      [...(byUser.get(user.toLowerCase()) ?? [])].sort((a, z) => z.at - a.at).slice(0, Math.min(Math.max(1, limit), 100)),
    unreadCount: (user) => (byUser.get(user.toLowerCase()) ?? []).reduce((n, x) => n + (x.read ? 0 : 1), 0),
    markAllRead(user) {
      const list = byUser.get(user.toLowerCase());
      if (!list) return;
      let changed = false;
      for (const n of list) if (!n.read) { n.read = true; changed = true; }
      if (changed) persist();
    },
  };
}

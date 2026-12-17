// Обёртка над Supabase Realtime.
// Один канал на комнату: Broadcast для сообщений, Presence для игроков.
// Postgres и таблицы не используются.

export class Room {
  constructor(supabase, code, me, hooks = {}) {
    this.supabase = supabase;
    this.code = code;
    this.me = me;
    this.hooks = hooks;
    this.channel = null;
  }

  connect() {
    const channel = this.supabase.channel(`crocodile:${this.code}`, {
      config: {
        broadcast: { self: false },
        presence: { key: this.me.id },
      },
    });
    this.channel = channel;

    channel.on("broadcast", { event: "msg" }, ({ payload }) => {
      if (payload && typeof payload === "object") this.hooks.onMessage?.(payload);
    });

    channel.on("presence", { event: "sync" }, () => this.emitPresence());
    channel.on("presence", { event: "join" }, () => this.emitPresence());
    channel.on("presence", { event: "leave" }, () => this.emitPresence());

    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        channel.track({
          id: this.me.id,
          name: this.me.name,
          joinedAt: this.me.joinedAt,
        });
        this.hooks.onStatus?.("online");
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        this.hooks.onStatus?.("reconnecting");
      } else if (status === "CLOSED") {
        this.hooks.onStatus?.("offline");
      } else {
        this.hooks.onStatus?.("connecting");
      }
    });
  }

  emitPresence() {
    if (!this.channel) return;
    const state = this.channel.presenceState();
    const map = new Map();
    for (const key of Object.keys(state)) {
      for (const meta of state[key]) {
        if (!meta || !meta.id) continue;
        const prev = map.get(meta.id);
        if (!prev || (meta.joinedAt || 0) <= (prev.joinedAt || 0)) {
          map.set(meta.id, {
            id: meta.id,
            name: meta.name || "Игрок",
            joinedAt: meta.joinedAt || 0,
          });
        }
      }
    }
    this.hooks.onPresence?.([...map.values()]);
  }

  send(type, data = {}) {
    if (!this.channel) return;
    this.channel.send({
      type: "broadcast",
      event: "msg",
      payload: { ...data, type, from: this.me.id },
    });
  }

  async close() {
    const channel = this.channel;
    this.channel = null;
    if (!channel) return;
    try {
      await channel.untrack();
    } catch {}
    try {
      await this.supabase.removeChannel(channel);
    } catch {}
  }
}

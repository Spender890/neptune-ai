import type { NeptuneEngine } from './engine';

/**
 * Lightweight zero-dependency 2-Way Discord House Concierge.
 * Activated only when DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID are set in .env.
 * Polls the private house channel every 3s for commands (!status, !adhan, !unlock, !stop, !say, !help).
 */
export class DiscordConciergeBot {
  private readonly token: string;
  private readonly channelId: string;
  private readonly engine: NeptuneEngine;
  private timer: NodeJS.Timeout | null = null;
  private lastMessageId = '';
  private polling = false;

  constructor(engine: NeptuneEngine) {
    this.engine = engine;
    this.token = (process.env.DISCORD_BOT_TOKEN || '').trim();
    this.channelId = (process.env.DISCORD_CHANNEL_ID || '').trim();
  }

  public isEnabled(): boolean {
    return Boolean(this.token && this.channelId);
  }

  public async start(): Promise<void> {
    if (!this.isEnabled()) return;
    console.log(`[DiscordBot] 2-Way House Concierge active on channel ${this.channelId}`);
    // Seed lastMessageId so we don't replay old messages on restart
    await this.seedLastMessageId();
    this.timer = setInterval(() => {
      void this.pollMessages();
    }, 3000);
    if (this.timer.unref) this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async discordApi(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: {
        Authorization: `Bot ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return res.json().catch(() => null);
  }

  private async seedLastMessageId(): Promise<void> {
    try {
      const msgs = await this.discordApi(`/channels/${this.channelId}/messages?limit=1`);
      if (Array.isArray(msgs) && msgs[0]?.id) {
        this.lastMessageId = String(msgs[0].id);
      }
    } catch {
      // Ignore startup network hiccup
    }
  }

  private async reply(content: string): Promise<void> {
    try {
      await this.discordApi(`/channels/${this.channelId}/messages`, 'POST', {
        content: content.slice(0, 1900),
      });
    } catch {
      // Ignore send errors
    }
  }

  private async pollMessages(): Promise<void> {
    if (this.polling || !this.isEnabled()) return;
    this.polling = true;
    try {
      const qs = this.lastMessageId ? `?after=${this.lastMessageId}&limit=5` : '?limit=1';
      const msgs = await this.discordApi(`/channels/${this.channelId}/messages${qs}`);
      if (!Array.isArray(msgs) || msgs.length === 0) return;

      // Process oldest-first
      const ordered = [...msgs].reverse();
      for (const msg of ordered) {
        if (msg?.id) this.lastMessageId = String(msg.id);
        if (msg?.author?.bot) continue;
        const text = String(msg?.content || '').trim();
        if (!text.startsWith('!')) continue;
        await this.handleCommand(text, String(msg?.author?.username || 'User'));
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      this.polling = false;
    }
  }

  private async handleCommand(raw: string, author: string): Promise<void> {
    const [cmd, ...rest] = raw.split(/\s+/);
    const command = cmd.toLowerCase();
    const arg = rest.join(' ').trim();

    if (command === '!help') {
      await this.reply(
        '**Neptune-AI House Concierge Commands:**\n' +
          '• `!status` — Services health + next Adhan\n' +
          '• `!adhan` — Today\'s UAE prayer times\n' +
          '• `!unlock` — Unlock the front door\n' +
          '• `!stop` — Stop Adhan / house speaker audio\n' +
          '• `!say <text>` — Announce message on house speakers'
      );
      return;
    }

    if (command === '!status') {
      const topo = this.engine.getMonitorTopology();
      const sched = this.engine.adhanManager.getSchedule();
      const offline = topo.nodes.filter((n) => n.status === 'offline').map((n) => n.name);
      const nextP = sched.nextPrayer ? `${sched.nextPrayer.label} at ${sched.nextPrayer.time}` : 'N/A';
      await this.reply(
        `🏠 **Neptune Status**\n` +
          `• Services: **${topo.summary.online}/${topo.summary.total} online**` +
          (offline.length ? ` (Offline: ${offline.join(', ')})` : '') +
          `\n• Next Adhan: **${nextP}**`
      );
      return;
    }

    if (command === '!adhan') {
      const sched = this.engine.adhanManager.getSchedule();
      const lines = sched.schedule
        .filter((s) => s.key !== 'sunrise')
        .map((s) => `${s.isNext ? '👉 ' : ''}**${s.label}**: ${s.time}`);
      await this.reply(`🕌 **Prayer Times (${sched.date})**\n` + lines.join('\n'));
      return;
    }

    if (command === '!unlock' || command === '!door') {
      const res = await this.engine.handleCommand({ text: 'unlock the front door', caller_name: `Discord:${author}` });
      await this.reply(`🔓 ${res.body.speech}`);
      return;
    }

    if (command === '!stop') {
      const res = await this.engine.adhanManager.stopAdhan();
      await this.reply(`⏹️ ${res.speech}`);
      return;
    }

    if (command === '!say' && arg) {
      const res = await this.engine.handleCommand({ text: `announce ${arg}`, caller_name: `Discord:${author}` });
      await this.reply(`📢 ${res.body.speech}`);
      return;
    }
  }
}

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import type { NeptuneConfig } from './engine';
import { HomeAssistantClient } from './homeassistant';
import { performHttpRequest } from './httpClient';

export type NodeCategory = 'core' | 'media' | 'camera' | 'intercom' | 'voice' | 'smart_home';
export type ProbeType = 'self' | 'group' | 'http' | 'tcp' | 'ha_entity';
export type NodeStatus = 'online' | 'offline' | 'sleeping' | 'unknown';

export interface MonitorNodeConfig {
  id: string;
  name: string;
  category: NodeCategory;
  probeType: ProbeType;
  target: string;
  parentId?: string;
  icon?: string;
  webUrl?: string;
  alertEnabled: boolean;
  custom?: boolean;
}

export interface MonitorNodeRuntime extends MonitorNodeConfig {
  status: NodeStatus;
  latencyMs: number | null;
  lastCheckedAt: string | null;
  lastOnlineAt: string | null;
  consecutiveFailures: number;
  detail: string;
  alertedOffline: boolean;
}

export interface MonitorIncident {
  id: string;
  nodeId: string;
  nodeName: string;
  type: 'offline' | 'recovered' | 'test';
  message: string;
  timestamp: string;
  discordSent: boolean;
}

export interface MonitorLink {
  source: string;
  target: string;
  category: NodeCategory;
}

export interface MonitorTopologySnapshot {
  updatedAt: string | null;
  summary: {
    total: number;
    online: number;
    offline: number;
    sleeping: number;
    unknown: number;
  };
  alertsEnabled: boolean;
  discordConfigured: boolean;
  discordWebhookMasked: string;
  pollIntervalMs: number;
  failureThreshold: number;
  nodes: MonitorNodeRuntime[];
  links: MonitorLink[];
  incidents: MonitorIncident[];
}

interface MonitorConfigFile {
  discordWebhookUrl: string;
  alertsEnabled: boolean;
  pollIntervalMs: number;
  failureThreshold: number;
  customNodes: MonitorNodeConfig[];
  nodeOverrides: Record<string, Partial<Pick<MonitorNodeConfig, 'alertEnabled' | 'name' | 'target'>>>;
  incidents: MonitorIncident[];
}

const VALID_CATEGORIES = new Set<NodeCategory>(['core', 'media', 'camera', 'intercom', 'voice', 'smart_home']);
const VALID_PROBE_TYPES = new Set<ProbeType>(['self', 'group', 'http', 'tcp', 'ha_entity']);

function maskWebhookUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 36) return '••••••••';
  return `${trimmed.slice(0, 32)}••••${trimmed.slice(-6)}`;
}

function parseHostPort(target: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0) {
    return { host: trimmed, port: defaultPort };
  }
  const host = trimmed.slice(0, colonIdx).trim();
  const port = Number.parseInt(trimmed.slice(colonIdx + 1).trim(), 10);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) {
    return null;
  }
  return { host, port };
}

function probeTcp(host: string, port: number, timeoutMs = 3500): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - start, detail });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, `TCP ${host}:${port} reachable`));
    socket.once('timeout', () => finish(false, `TCP timeout (${timeoutMs}ms) on ${host}:${port}`));
    socket.once('error', (err) => finish(false, `TCP error: ${err.message}`));
    socket.connect(port, host);
  });
}

export class HomeMonitor {
  private readonly configPath: string;
  private readonly haClient: HomeAssistantClient;
  private readonly appConfig: NeptuneConfig;
  private persisted: MonitorConfigFile;
  private runtimeMap = new Map<string, MonitorNodeRuntime>();
  private timer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private updatedAt: string | null = null;
  private doorOpenSince = new Map<string, number>();
  private doorAlerted = new Set<string>();
  private highTempAlerted = false;

  constructor(appConfig: NeptuneConfig, haClient: HomeAssistantClient) {
    this.appConfig = appConfig;
    this.haClient = haClient;
    this.configPath = path.join(appConfig.dataDir, 'monitor_config.json');
    this.persisted = this.loadPersistedConfig();
    this.syncRuntimeNodes();
  }

  private getDefaultNodes(): MonitorNodeConfig[] {
    const haBase = this.appConfig.haUrl.replace(/\/+$/, '');
    const jellyfinBase = this.appConfig.jellyfinUrl.replace(/\/+$/, '');
    const visionBase = this.appConfig.visionUrl.replace(/\/+$/, '');

    return [
      {
        id: 'neptune-core',
        name: 'Neptune AI Core',
        category: 'core',
        probeType: 'self',
        target: 'local',
        icon: '🧠',
        webUrl: '/',
        alertEnabled: false,
      },
      {
        id: 'hub-cctv',
        name: 'CCTV Cameras',
        category: 'camera',
        probeType: 'group',
        target: 'CCTV & Door Cameras',
        parentId: 'neptune-core',
        icon: '📹',
        alertEnabled: false,
      },
      {
        id: 'hub-smarthome',
        name: 'Smart Home & Media',
        category: 'smart_home',
        probeType: 'group',
        target: 'HA, Jellyfin, TV & Audio',
        parentId: 'neptune-core',
        icon: '🏠',
        alertEnabled: false,
      },
      {
        id: 'hub-ai',
        name: 'AI & Voice',
        category: 'voice',
        probeType: 'group',
        target: 'Vision, STT & TTS',
        parentId: 'neptune-core',
        icon: '🎙️',
        alertEnabled: false,
      },
      {
        id: 'cctv-ch1',
        name: 'Ch1 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.102:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.102',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch2',
        name: 'Ch2 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.15:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.15',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch3',
        name: 'Ch3 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.17:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.17',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch4',
        name: 'Ch4 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.18:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.18',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch5',
        name: 'Ch5 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.19:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.19',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch6',
        name: 'Ch6 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.21:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.21',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch7',
        name: 'Ch7 · IPC2124LE',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.22:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.22',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch8',
        name: 'Ch8 · IPC324LB',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.130:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.130',
        alertEnabled: true,
      },
      {
        id: 'cctv-ch9',
        name: 'Ch9 · IPC324LB',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.191:554',
        parentId: 'hub-cctv',
        icon: '📷',
        webUrl: 'http://192.168.1.191',
        alertEnabled: true,
      },
      {
        id: 'home-assistant',
        name: 'Home Assistant',
        category: 'smart_home',
        probeType: 'http',
        target: `${haBase}/api/`,
        parentId: 'hub-smarthome',
        icon: '🏡',
        webUrl: haBase,
        alertEnabled: true,
      },
      {
        id: 'jellyfin',
        name: 'Jellyfin Media Server',
        category: 'media',
        probeType: 'http',
        target: `${jellyfinBase}/System/Info/Public`,
        parentId: 'hub-smarthome',
        icon: '🎬',
        webUrl: jellyfinBase,
        alertEnabled: true,
      },
      {
        id: 'lg-webos-tv',
        name: 'Living Room LG TV',
        category: 'media',
        probeType: 'ha_entity',
        target: this.appConfig.tvEntity || 'media_player.living_room_lg_webos_tv_qned806qa',
        parentId: 'hub-smarthome',
        icon: '📺',
        webUrl: haBase,
        alertEnabled: true,
      },
      {
        id: 'vlc-speakers',
        name: 'House Speakers (VLC)',
        category: 'media',
        probeType: 'ha_entity',
        target: this.appConfig.speakerEntity || 'media_player.living_room_vlc_telnet',
        parentId: 'hub-smarthome',
        icon: '🔊',
        webUrl: haBase,
        alertEnabled: true,
      },
      {
        id: 'cam-front-door',
        name: 'Front Door Camera',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.39:554',
        parentId: 'hub-cctv',
        icon: '🚪',
        webUrl: 'http://192.168.1.39',
        alertEnabled: true,
      },
      {
        id: 'cam-garage',
        name: 'Garage Camera',
        category: 'camera',
        probeType: 'tcp',
        target: '192.168.1.40:554',
        parentId: 'hub-cctv',
        icon: '🚗',
        webUrl: 'http://192.168.1.40',
        alertEnabled: true,
      },
      {
        id: 'neptune-vision',
        name: 'Neptune Vision AI',
        category: 'voice',
        probeType: 'http',
        target: `${visionBase}/health`,
        parentId: 'hub-ai',
        icon: '👁️',
        alertEnabled: false,
      },
      {
        id: 'whisper-stt',
        name: 'Whisper STT',
        category: 'voice',
        probeType: 'tcp',
        target: 'whisper:10300',
        parentId: 'hub-ai',
        icon: '🎤',
        alertEnabled: true,
      },
      {
        id: 'piper-tts',
        name: 'Piper TTS',
        category: 'voice',
        probeType: 'tcp',
        target: 'piper:10200',
        parentId: 'hub-ai',
        icon: '🗣️',
        alertEnabled: true,
      },
    ];
  }

  private loadPersistedConfig(): MonitorConfigFile {
    const envWebhook = (process.env.DISCORD_WEBHOOK_URL || '').trim();
    const defaults: MonitorConfigFile = {
      discordWebhookUrl: envWebhook,
      alertsEnabled: true,
      pollIntervalMs: 30000,
      failureThreshold: 2,
      customNodes: [],
      nodeOverrides: {},
      incidents: [],
    };

    try {
      if (!fs.existsSync(this.configPath)) {
        return defaults;
      }
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<MonitorConfigFile>;
      return {
        discordWebhookUrl:
          typeof raw.discordWebhookUrl === 'string' && raw.discordWebhookUrl.trim()
            ? raw.discordWebhookUrl.trim()
            : envWebhook,
        alertsEnabled: typeof raw.alertsEnabled === 'boolean' ? raw.alertsEnabled : true,
        pollIntervalMs:
          typeof raw.pollIntervalMs === 'number' && raw.pollIntervalMs >= 10000 ? raw.pollIntervalMs : 30000,
        failureThreshold:
          typeof raw.failureThreshold === 'number' && raw.failureThreshold >= 1 ? raw.failureThreshold : 2,
        customNodes: Array.isArray(raw.customNodes) ? raw.customNodes : [],
        nodeOverrides: raw.nodeOverrides && typeof raw.nodeOverrides === 'object' ? raw.nodeOverrides : {},
        incidents: Array.isArray(raw.incidents) ? raw.incidents.slice(0, 40) : [],
      };
    } catch {
      return defaults;
    }
  }

  private savePersistedConfig(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.persisted, null, 2), 'utf8');
    } catch (err) {
      console.warn('[HomeMonitor] Failed to save monitor_config.json:', err);
    }
  }

  private getEffectiveConfigs(): MonitorNodeConfig[] {
    const defaults = this.getDefaultNodes();
    const combined: MonitorNodeConfig[] = [...defaults, ...this.persisted.customNodes];
    return combined.map((node) => {
      const override = this.persisted.nodeOverrides[node.id];
      if (!override) return node;
      return {
        ...node,
        alertEnabled: typeof override.alertEnabled === 'boolean' ? override.alertEnabled : node.alertEnabled,
        name: typeof override.name === 'string' && override.name.trim() ? override.name.trim() : node.name,
        target: typeof override.target === 'string' && override.target.trim() ? override.target.trim() : node.target,
      };
    });
  }

  private syncRuntimeNodes(): void {
    const configs = this.getEffectiveConfigs();
    const nextMap = new Map<string, MonitorNodeRuntime>();

    for (const cfg of configs) {
      const existing = this.runtimeMap.get(cfg.id);
      nextMap.set(cfg.id, {
        ...cfg,
        status: existing?.status || (cfg.probeType === 'self' ? 'online' : 'unknown'),
        latencyMs: existing?.latencyMs ?? (cfg.probeType === 'self' ? 0 : null),
        lastCheckedAt: existing?.lastCheckedAt ?? null,
        lastOnlineAt: existing?.lastOnlineAt ?? null,
        consecutiveFailures: existing?.consecutiveFailures ?? 0,
        detail: existing?.detail ?? (cfg.probeType === 'self' ? 'Backend process active' : 'Awaiting first probe'),
        alertedOffline: existing?.alertedOffline ?? false,
      });
    }

    this.runtimeMap = nextMap;
  }

  public start(intervalMs?: number): void {
    if (this.timer) return;
    const ms = intervalMs || this.persisted.pollIntervalMs || 30000;
    this.persisted.pollIntervalMs = ms;
    setTimeout(() => {
      void this.probeAll();
    }, 1500);
    this.timer = setInterval(() => {
      void this.probeAll();
    }, ms);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async probeSingle(node: MonitorNodeRuntime): Promise<{
    status: NodeStatus;
    latencyMs: number;
    detail: string;
  }> {
    const start = Date.now();

    if (node.probeType === 'self') {
      return {
        status: 'online',
        latencyMs: 0,
        detail: `Uptime ${Math.floor(process.uptime())}s`,
      };
    }

    if (node.probeType === 'http') {
      const headers: Record<string, string> = {};
      if (node.id === 'home-assistant' && this.appConfig.haToken) {
        headers.Authorization = `Bearer ${this.appConfig.haToken}`;
      }
      const res = await performHttpRequest(node.target, {
        method: 'GET',
        headers,
        timeoutMs: 4000,
      });
      const latencyMs = Date.now() - start;

      if (!res.ok) {
        return {
          status: 'offline',
          latencyMs,
          detail: res.error || `HTTP ${res.statusCode || 'error'}`,
        };
      }

      if (node.id === 'neptune-vision') {
        try {
          const parsed = JSON.parse(res.body) as { enabled?: boolean; source_mode?: string };
          if (parsed.enabled === false || parsed.source_mode === 'sleeping') {
            return {
              status: 'sleeping',
              latencyMs,
              detail: 'Sleeping (intentional standby)',
            };
          }
        } catch {
          // Ignore non-JSON health body
        }
      }

      return {
        status: 'online',
        latencyMs,
        detail: `HTTP ${res.statusCode || 200} (${latencyMs}ms)`,
      };
    }

    if (node.probeType === 'tcp') {
      const hp = parseHostPort(node.target, 80);
      if (!hp) {
        return { status: 'offline', latencyMs: 0, detail: `Invalid target: ${node.target}` };
      }
      const tcpRes = await probeTcp(hp.host, hp.port, 3500);
      return {
        status: tcpRes.ok ? 'online' : 'offline',
        latencyMs: tcpRes.latencyMs,
        detail: tcpRes.detail,
      };
    }

    if (node.probeType === 'ha_entity') {
      const haRes = await this.haClient.getState(node.target);
      const latencyMs = Date.now() - start;
      if (!haRes.success) {
        return {
          status: 'offline',
          latencyMs,
          detail: haRes.message || 'HA entity unreachable',
        };
      }
      const stateVal = String(haRes.state || 'unknown').toLowerCase();
      if (stateVal === 'unavailable' || stateVal === 'unknown') {
        return {
          status: 'offline',
          latencyMs,
          detail: `HA state: ${stateVal}`,
        };
      }
      return {
        status: 'online',
        latencyMs,
        detail: `State: ${haRes.state}`,
      };
    }

    return { status: 'unknown', latencyMs: 0, detail: 'Unsupported probe type' };
  }

  public async sendCustomDiscordAlert(
    title: string,
    description: string,
    color = 0xef4444,
    fields: Array<{ name: string; value: string; inline?: boolean }> = [],
  ): Promise<boolean> {
    if (!this.persisted.alertsEnabled || !this.persisted.discordWebhookUrl.trim()) {
      return false;
    }
    return this.sendDiscordEmbed(title, description, color, fields);
  }

  private async sendDiscordEmbed(
    title: string,
    description: string,
    color: number,
    fields: Array<{ name: string; value: string; inline?: boolean }>,
  ): Promise<boolean> {
    const webhookUrl = this.persisted.discordWebhookUrl.trim();
    if (!webhookUrl) return false;

    const payload = {
      username: 'Neptune AI Monitor',
      embeds: [
        {
          title,
          description,
          color,
          fields,
          timestamp: new Date().toISOString(),
        },
      ],
    };

    const res = await performHttpRequest(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 8000,
    });
    return res.ok;
  }

  private recordIncident(incident: MonitorIncident): void {
    this.persisted.incidents = [incident, ...this.persisted.incidents].slice(0, 40);
    this.savePersistedConfig();
  }

  public async probeAll(): Promise<MonitorTopologySnapshot> {
    if (this.isPolling) {
      return this.getTopology();
    }
    this.isPolling = true;
    try {
      this.syncRuntimeNodes();
      const allNodes = Array.from(this.runtimeMap.values());
      const nodes = allNodes.filter((n) => n.probeType !== 'group');
      const results = await Promise.all(nodes.map((node) => this.probeSingle(node)));
      const nowIso = new Date().toISOString();

      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const res = results[i];
        node.status = res.status;
        node.latencyMs = res.latencyMs;
        node.detail = res.detail;
        node.lastCheckedAt = nowIso;

        if (res.status === 'online') {
          node.lastOnlineAt = nowIso;
          const wasAlertedOffline = node.alertedOffline;
          node.consecutiveFailures = 0;

          if (wasAlertedOffline) {
            node.alertedOffline = false;
            const shouldNotify = this.persisted.alertsEnabled && node.alertEnabled && Boolean(this.persisted.discordWebhookUrl);
            let discordSent = false;
            if (shouldNotify) {
              discordSent = await this.sendDiscordEmbed(
                `🟢 SERVICE RECOVERED: ${node.name}`,
                `\`${node.name}\` is back online.`,
                0x10b981,
                [
                  { name: 'Category', value: node.category, inline: true },
                  { name: 'Target', value: `\`${node.target}\``, inline: true },
                  { name: 'Latency', value: `${res.latencyMs}ms`, inline: true },
                ],
              );
            }
            this.recordIncident({
              id: `inc_${Date.now()}_${node.id}`,
              nodeId: node.id,
              nodeName: node.name,
              type: 'recovered',
              message: `${node.name} recovered (${res.detail})`,
              timestamp: nowIso,
              discordSent,
            });
          }
        } else if (res.status === 'sleeping') {
          node.consecutiveFailures = 0;
        } else if (res.status === 'offline') {
          node.consecutiveFailures += 1;
          if (
            node.consecutiveFailures >= this.persisted.failureThreshold &&
            !node.alertedOffline
          ) {
            node.alertedOffline = true;
            const shouldNotify = this.persisted.alertsEnabled && node.alertEnabled && Boolean(this.persisted.discordWebhookUrl);
            let discordSent = false;
            if (shouldNotify) {
              discordSent = await this.sendDiscordEmbed(
                `🔴 SERVICE OFFLINE: ${node.name}`,
                `\`${node.name}\` failed ${node.consecutiveFailures} consecutive health checks.`,
                0xef4444,
                [
                  { name: 'Category', value: node.category, inline: true },
                  { name: 'Target', value: `\`${node.target}\``, inline: true },
                  { name: 'Detail', value: res.detail, inline: false },
                ],
              );
            }
            this.recordIncident({
              id: `inc_${Date.now()}_${node.id}`,
              nodeId: node.id,
              nodeName: node.name,
              type: 'offline',
              message: `${node.name} went offline (${res.detail})`,
              timestamp: nowIso,
              discordSent,
            });
          }
        }
      }

      for (const groupNode of allNodes) {
        if (groupNode.probeType !== 'group') continue;
        const children = allNodes.filter((c) => c.parentId === groupNode.id);
        const onlineCount = children.filter((c) => c.status === 'online').length;
        const offlineCount = children.filter((c) => c.status === 'offline').length;
        groupNode.status = offlineCount > 0 ? 'offline' : 'online';
        groupNode.latencyMs = null;
        groupNode.lastCheckedAt = nowIso;
        if (groupNode.status === 'online') {
          groupNode.lastOnlineAt = nowIso;
        }
        groupNode.consecutiveFailures = 0;
        groupNode.detail = `${onlineCount}/${children.length} online`;
      }

      this.updatedAt = nowIso;
      await this.checkPhysicalHouseWatchdog();
    } finally {
      this.isPolling = false;
    }

    return this.getTopology();
  }

  public getTopology(): MonitorTopologySnapshot {
    this.syncRuntimeNodes();
    const nodes = Array.from(this.runtimeMap.values());
    const validIds = new Set(nodes.map((n) => n.id));

    const links: MonitorLink[] = nodes
      .filter((n) => n.parentId && validIds.has(n.parentId))
      .map((n) => ({
        source: n.parentId as string,
        target: n.id,
        category: n.category,
      }));

    const monitored = nodes.filter((n) => n.probeType !== 'group');
    const summary = {
      total: monitored.length,
      online: monitored.filter((n) => n.status === 'online').length,
      offline: monitored.filter((n) => n.status === 'offline').length,
      sleeping: monitored.filter((n) => n.status === 'sleeping').length,
      unknown: monitored.filter((n) => n.status === 'unknown').length,
    };

    return {
      updatedAt: this.updatedAt,
      summary,
      alertsEnabled: this.persisted.alertsEnabled,
      discordConfigured: Boolean(this.persisted.discordWebhookUrl.trim()),
      discordWebhookMasked: maskWebhookUrl(this.persisted.discordWebhookUrl),
      pollIntervalMs: this.persisted.pollIntervalMs,
      failureThreshold: this.persisted.failureThreshold,
      nodes,
      links,
      incidents: this.persisted.incidents,
    };
  }

  public updateConfig(patch: {
    discordWebhookUrl?: string;
    alertsEnabled?: boolean;
    failureThreshold?: number;
    nodeAlertOverrides?: Record<string, boolean>;
  }): MonitorTopologySnapshot {
    if (typeof patch.discordWebhookUrl === 'string') {
      const nextUrl = patch.discordWebhookUrl.trim();
      if (nextUrl && !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(nextUrl)) {
        throw new Error('Discord webhook URL must start with https://discord.com/api/webhooks/');
      }
      this.persisted.discordWebhookUrl = nextUrl;
    }

    if (typeof patch.alertsEnabled === 'boolean') {
      this.persisted.alertsEnabled = patch.alertsEnabled;
    }

    if (typeof patch.failureThreshold === 'number' && Number.isFinite(patch.failureThreshold)) {
      this.persisted.failureThreshold = Math.max(1, Math.min(10, Math.round(patch.failureThreshold)));
    }

    if (patch.nodeAlertOverrides && typeof patch.nodeAlertOverrides === 'object') {
      for (const [nodeId, enabled] of Object.entries(patch.nodeAlertOverrides)) {
        if (typeof enabled === 'boolean') {
          this.persisted.nodeOverrides[nodeId] = {
            ...(this.persisted.nodeOverrides[nodeId] || {}),
            alertEnabled: enabled,
          };
        }
      }
    }

    this.savePersistedConfig();
    this.syncRuntimeNodes();
    return this.getTopology();
  }

  public async addCustomNode(input: {
    name: string;
    category: NodeCategory;
    probeType: ProbeType;
    target: string;
    parentId?: string;
    icon?: string;
    webUrl?: string;
    alertEnabled?: boolean;
  }): Promise<MonitorTopologySnapshot> {
    const name = String(input.name || '').trim();
    const target = String(input.target || '').trim();
    const category = VALID_CATEGORIES.has(input.category) ? input.category : 'smart_home';
    const probeType =
      VALID_PROBE_TYPES.has(input.probeType) && input.probeType !== 'self' && input.probeType !== 'group'
        ? input.probeType
        : 'tcp';

    if (!name || !target) {
      throw new Error('Node name and target are required');
    }

    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28);
    const id = `custom-${slug || 'node'}-${Date.now().toString(36).slice(-4)}`;

    const webUrl = typeof input.webUrl === 'string' ? input.webUrl.trim() : '';

    const node: MonitorNodeConfig = {
      id,
      name,
      category,
      probeType,
      target,
      parentId: (input.parentId || 'neptune-core').trim() || 'neptune-core',
      icon: (input.icon || '🔌').trim().slice(0, 4) || '🔌',
      ...(webUrl ? { webUrl } : {}),
      alertEnabled: typeof input.alertEnabled === 'boolean' ? input.alertEnabled : true,
      custom: true,
    };

    this.persisted.customNodes.push(node);
    this.savePersistedConfig();
    this.syncRuntimeNodes();
    return this.probeAll();
  }

  public deleteCustomNode(nodeId: string): { removed: boolean; topology: MonitorTopologySnapshot } {
    const before = this.persisted.customNodes.length;
    this.persisted.customNodes = this.persisted.customNodes.filter((n) => n.id !== nodeId);
    const removed = this.persisted.customNodes.length < before;
    if (removed) {
      delete this.persisted.nodeOverrides[nodeId];
      this.runtimeMap.delete(nodeId);
      this.savePersistedConfig();
    }
    return { removed, topology: this.getTopology() };
  }

  public async notifyDiscord(
    title: string,
    description: string,
    color = 0x38bdf8,
    fields: Array<{ name: string; value: string; inline?: boolean }> = []
  ): Promise<boolean> {
    if (!this.persisted.alertsEnabled || !this.persisted.discordWebhookUrl.trim()) {
      return false;
    }
    return this.sendDiscordEmbed(title, description, color, fields);
  }

  private async checkPhysicalHouseWatchdog(): Promise<void> {
    if (!this.persisted.alertsEnabled || !this.persisted.discordWebhookUrl.trim()) return;

    const doorEntities = (process.env.WATCHDOG_DOOR_ENTITIES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const openLimitMin = Math.max(1, Number.parseInt(process.env.WATCHDOG_DOOR_OPEN_MIN || '5', 10) || 5);
    const openLimitMs = openLimitMin * 60_000;
    const now = Date.now();

    for (const entityId of doorEntities) {
      try {
        const st = await this.haClient.getState(entityId);
        if (!st) continue;
        const val = String(st.state || '').toLowerCase();
        const isOpen = val === 'on' || val === 'open' || val === 'unlocked';
        const label = String(st.attributes?.friendly_name || entityId);

        if (isOpen) {
          const since = this.doorOpenSince.get(entityId) ?? now;
          if (!this.doorOpenSince.has(entityId)) this.doorOpenSince.set(entityId, now);
          if (now - since >= openLimitMs && !this.doorAlerted.has(entityId)) {
            this.doorAlerted.add(entityId);
            await this.sendDiscordEmbed(
              `🚪 HOUSE WATCHDOG: ${label} Left Open`,
              `${label} has been **${val}** for over **${openLimitMin} minutes**.`,
              0xf59e0b,
              [
                { name: 'Entity', value: entityId, inline: true },
                { name: 'State', value: val.toUpperCase(), inline: true },
              ]
            );
          }
        } else {
          if (this.doorAlerted.has(entityId)) {
            this.doorAlerted.delete(entityId);
            await this.sendDiscordEmbed(
              `✅ HOUSE WATCHDOG: ${label} Secured`,
              `${label} is now **${val}**.`,
              0x10b981,
              []
            );
          }
          this.doorOpenSince.delete(entityId);
        }
      } catch {
        // Ignore transient HA read errors
      }
    }

    const tempEntity = (process.env.WATCHDOG_AC_TEMP_ENTITY || '').trim();
    const maxTempC = Number.parseFloat(process.env.WATCHDOG_MAX_TEMP_C || '28');
    if (tempEntity && Number.isFinite(maxTempC)) {
      try {
        const st = await this.haClient.getState(tempEntity);
        const temp = Number.parseFloat(String(st?.state ?? st?.attributes?.current_temperature ?? ''));
        if (Number.isFinite(temp)) {
          if (temp >= maxTempC && !this.highTempAlerted) {
            this.highTempAlerted = true;
            await this.sendDiscordEmbed(
              `🌡️ HOUSE WATCHDOG: High Indoor Temp (${temp.toFixed(1)}°C)`,
              `Temperature on **${tempEntity}** reached **${temp.toFixed(1)}°C** (threshold: ${maxTempC}°C).`,
              0xef4444,
              []
            );
          } else if (temp <= maxTempC - 1.5 && this.highTempAlerted) {
            this.highTempAlerted = false;
            await this.sendDiscordEmbed(
              `❄️ HOUSE WATCHDOG: Indoor Temp Normal (${temp.toFixed(1)}°C)`,
              `Temperature on **${tempEntity}** cooled back to **${temp.toFixed(1)}°C**.`,
              0x10b981,
              []
            );
          }
        }
      } catch {
        // Ignore transient HA read errors
      }
    }
  }

  public async testDiscord(customMessage?: string): Promise<{ ok: boolean; error?: string }> {
    const webhookUrl = this.persisted.discordWebhookUrl.trim();
    if (!webhookUrl) {
      return { ok: false, error: 'No Discord Webhook URL configured yet.' };
    }

    const topology = this.getTopology();
    const sent = await this.sendDiscordEmbed(
      '🧪 Neptune AI Monitor Test',
      customMessage?.trim() || 'Discord outage alerts are connected and operational.',
      0x38bdf8,
      [
        { name: 'Online', value: String(topology.summary.online), inline: true },
        { name: 'Offline', value: String(topology.summary.offline), inline: true },
        { name: 'Sleeping', value: String(topology.summary.sleeping), inline: true },
      ],
    );

    if (sent) {
      this.recordIncident({
        id: `inc_${Date.now()}_test`,
        nodeId: 'neptune-core',
        nodeName: 'Neptune AI Core',
        type: 'test',
        message: 'Sent test notification to Discord webhook',
        timestamp: new Date().toISOString(),
        discordSent: true,
      });
      return { ok: true };
    }

    return { ok: false, error: 'Discord webhook request failed. Check the webhook URL.' };
  }
}

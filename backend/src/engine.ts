import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { FastPathRouter } from './fastpath';
import { PermissionsGateway } from './permissions';
import { HomeAssistantClient } from './homeassistant';
import { OllamaAgent } from './ollama';
import { JellyfinClient } from './jellyfin';
import { LGWebOSManager } from './webos';
import { ReminderStore, type Reminder } from './reminders';
import { AgendaDaemon } from './agenda';
import { TelephonyManager } from './telephony';
import { CONTACT_DIRECTORY, getContactByExtension, addContact, removeContact, reloadContacts } from './contacts';
import { IntercomManager, type DoorUnlockResult } from './intercom';
import { AdhanManager, type AdhanConfig } from './adhan';
import { HomeMonitor, type MonitorTopologySnapshot, type NodeCategory, type ProbeType } from './monitor';
import { NeptuneBrain } from './assistant';
import { SatelliteManager, type SatelliteAudioJob } from './satellites';
import { generateQrSvg } from './qr';
import { performHttpRequest } from './httpClient';
import { synthesizeSpeechWyoming, transcribeAudioWyoming } from './speech';

export interface GuestPass {
  id: string;
  name: string;
  code: string;
  door: 'door1' | 'door2' | 'all';
  oneTime: boolean;
  usedCount: number;
  expiresAt: string | null;
  createdAt: string;
  active: boolean;
}

export interface NeptuneConfig {
  port: number;
  host: string;
  configPath: string;
  dataDir: string;
  spoolDir: string;
  haUrl: string;
  haToken: string;
  jellyfinUrl: string;
  jellyfinKey: string;
  ollamaUrl: string;
  llmModel: string;
  visionUrl: string;
  tvEntity: string;
  speakerEntity: string;
  primaryUserName: string;
  apiKey: string;
}

export interface NeptuneDependencies {
  config?: Partial<NeptuneConfig>;
  fastPath?: FastPathRouter;
  permissions?: PermissionsGateway;
  haClient?: HomeAssistantClient;
  jellyfinClient?: JellyfinClient;
  webOSManager?: LGWebOSManager;
  ollamaAgent?: OllamaAgent;
  reminderStore?: ReminderStore;
  agendaDaemon?: AgendaDaemon;
  telephonyManager?: TelephonyManager;
  intercomManager?: IntercomManager;
  adhanManager?: AdhanManager;
  homeMonitor?: HomeMonitor;
}

export const VALID_SOUND_OUTPUTS = [
  'external_arc',
  'optical',
  'tv_speaker',
  'tv_external_speaker',
  'lineout',
  'headphone',
] as const;

export const MAX_COMMAND_TEXT_LENGTH = 1000;

export const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'ha_set_state',
      description: 'Turn on, turn off, or toggle a smart home light or switch.',
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string', enum: ['light', 'switch'] },
          entity_id: { type: 'string' },
          state: { type: 'string', enum: ['on', 'off', 'toggle'] },
        },
        required: ['domain', 'entity_id', 'state'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ha_set_climate',
      description: 'Adjust target temperature or mode on an AC or thermostat.',
      parameters: {
        type: 'object',
        properties: {
          entity_id: { type: 'string' },
          temperature: { type: 'number' },
          hvac_mode: { type: 'string', enum: ['heat', 'cool', 'auto', 'off'] },
        },
        required: ['entity_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'broadcast_announcement',
      description: 'Broadcast or announce a message aloud to the whole house through the VLC-Telnet home speakers.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The spoken announcement text for the whole house.' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'telephony_call',
      description: 'Call a person or extension and deliver a spoken message.',
      parameters: {
        type: 'object',
        properties: {
          recipient: { type: 'string', description: 'Name or extension of recipient (e.g. Primary, Desk, 1001, 1002)' },
          message: { type: 'string', description: 'Message to speak to them' },
        },
        required: ['recipient', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'media_control',
      description: 'Control media playback, apps, or volume on TVs and speakers.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['play', 'pause', 'stop', 'next', 'previous', 'set_volume', 'volume_up', 'volume_down', 'select_source'],
          },
          target_player: { type: 'string' },
          volume_level: { type: 'number' },
          source: { type: 'string' },
        },
        required: ['action', 'target_player'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'unlock_door',
      description: 'Unlock or open the front door, gate, or both doors.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['door1', 'door2', 'all'], description: 'Which door to unlock: door1 (front), door2 (gate), or all' },
        },
      },
    },
  },
];

function resolveDefaultEntitiesPath(): string {
  if (process.env.ALLOWED_ENTITIES_PATH) {
    return process.env.ALLOWED_ENTITIES_PATH;
  }
  const candidates: string[] = [];
  if (typeof __dirname !== 'undefined') {
    candidates.push(path.join(__dirname, '../../config/allowed_entities.json'));
    candidates.push(path.join(__dirname, '../../../config/allowed_entities.json'));
  }
  candidates.push(path.resolve(process.cwd(), 'config/allowed_entities.json'));
  candidates.push(path.resolve(process.cwd(), '../config/allowed_entities.json'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function loadConfigFromEnv(overrides: Partial<NeptuneConfig> = {}): NeptuneConfig {
  const parsedPort = parseInt(process.env.NEPTUNE_PORT || '3000', 10);
  return {
    port: overrides.port ?? (Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000),
    host: overrides.host ?? (process.env.NEPTUNE_HOST || '0.0.0.0'),
    configPath: overrides.configPath ?? resolveDefaultEntitiesPath(),
    dataDir: overrides.dataDir ?? (process.env.DATA_DIR || '/app/data'),
    spoolDir: overrides.spoolDir ?? (process.env.ASTERISK_SPOOL_DIR || '/var/spool/asterisk/outgoing'),
    haUrl: overrides.haUrl ?? (process.env.HOMEASSISTANT_URL || process.env.HA_URL || 'http://homeassistant.local:8123'),
    haToken: overrides.haToken ?? (process.env.HOMEASSISTANT_TOKEN || process.env.HA_TOKEN || ''),
    jellyfinUrl: overrides.jellyfinUrl ?? (process.env.JELLYFIN_URL || 'http://jellyfin.local:8096'),
    jellyfinKey: overrides.jellyfinKey ?? (process.env.JELLYFIN_API_KEY || ''),
    ollamaUrl: overrides.ollamaUrl ?? (process.env.OLLAMA_BASE_URL || 'http://ollama:11434'),
    llmModel: overrides.llmModel ?? (process.env.LLM_MODEL || 'qwen2.5:1.5b'),
    visionUrl: overrides.visionUrl ?? (process.env.VISION_URL || 'http://neptune-vision:8090'),
    tvEntity: overrides.tvEntity ?? (process.env.TV_ENTITY_ID || 'media_player.living_room_lg_webos_tv_qned806qa'),
    speakerEntity: overrides.speakerEntity ?? (process.env.SPEAKER_ENTITY_ID || 'media_player.living_room_vlc_telnet'),
    primaryUserName: overrides.primaryUserName ?? (process.env.PRIMARY_USER_NAME || 'Primary'),
    apiKey: overrides.apiKey ?? (process.env.NEPTUNE_API_KEY || ''),
  };
}

/**
 * Core application engine decoupled from Fastify HTTP transport so business logic,
 * routing, permissions, and integrations can be tested deterministically.
 */
export class NeptuneEngine {
  public readonly config: NeptuneConfig;
  public readonly fastPath: FastPathRouter;
  public readonly permissions: PermissionsGateway;
  public readonly haClient: HomeAssistantClient;
  public readonly jellyfinClient: JellyfinClient;
  public readonly webOSManager: LGWebOSManager;
  public readonly ollamaAgent: OllamaAgent;
  public readonly reminderStore: ReminderStore;
  public readonly agendaDaemon: AgendaDaemon;
  public readonly telephonyManager: TelephonyManager;
  public readonly intercomManager: IntercomManager;
  public readonly adhanManager: AdhanManager;
  public readonly homeMonitor: HomeMonitor;
  public readonly brain: NeptuneBrain;
  public readonly satellites: SatelliteManager;
  private readonly hasInjectedOllama: boolean;
  private visionEvents: Array<Record<string, unknown>> = [];
  private guestPasses: GuestPass[] = [];

  constructor(deps: NeptuneDependencies = {}) {
    this.config = loadConfigFromEnv(deps.config);
    this.fastPath = deps.fastPath || new FastPathRouter(this.config.tvEntity, this.config.speakerEntity);
    this.permissions = deps.permissions || new PermissionsGateway(this.config.configPath);
    this.haClient = deps.haClient || new HomeAssistantClient(this.config.haUrl, this.config.haToken);
    this.jellyfinClient = deps.jellyfinClient || new JellyfinClient(this.config.jellyfinUrl, this.config.jellyfinKey);
    this.webOSManager = deps.webOSManager || new LGWebOSManager(this.haClient, this.jellyfinClient, this.config.tvEntity);
    this.hasInjectedOllama = Boolean(deps.ollamaAgent);
    this.ollamaAgent = deps.ollamaAgent || new OllamaAgent(this.config.ollamaUrl, this.config.llmModel);
    this.reminderStore = deps.reminderStore || new ReminderStore(this.config.dataDir);
    this.agendaDaemon =
      deps.agendaDaemon ||
      new AgendaDaemon(this.reminderStore, this.webOSManager, this.haClient, this.config.speakerEntity, this.config.spoolDir);
    this.telephonyManager = deps.telephonyManager || new TelephonyManager(this.config.spoolDir);
    this.intercomManager =
      deps.intercomManager ||
      new IntercomManager({}, this.haClient, this.webOSManager, this.telephonyManager, this.config.speakerEntity);
    this.adhanManager =
      deps.adhanManager ||
      new AdhanManager(this.config.dataDir, this.haClient, this.webOSManager, this.config.speakerEntity);
    this.homeMonitor = deps.homeMonitor || new HomeMonitor(this.config, this.haClient);
    this.brain = new NeptuneBrain(this.config.dataDir);
    this.satellites = new SatelliteManager(this.config.dataDir);
    this.visionEvents = this.loadVisionEvents();
    this.guestPasses = this.loadGuestPasses();
  }

  public getHealth(): Record<string, unknown> {
    return {
      status: 'ok',
      service: 'neptune-backend',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    };
  }

  public getStatus(): Record<string, unknown> {
    return {
      system: 'Neptune-AI',
      version: '0.1.0',
      phase: 'v0.1.0 Operational: Siri-Style Engine, Vision Hand-Sign, Adhan & Media',
      engine: {
        mode: 'Siri-Style Deterministic Engine (Zero-Hallucination)',
        fast_path_latency_target: '< 5 ms',
        api_auth_enabled: Boolean(this.config.apiKey),
      },
      integrations: {
        home_assistant: { url: this.config.haUrl, configured: Boolean(this.config.haToken) },
        lg_webos: 'Integrated via Home Assistant webostv & Jellyfin',
        vision: { url: this.config.visionUrl },
        speech: { stt: 'Wyoming Whisper (10300)', tts: 'Wyoming Piper (10200)' },
        telephony: { pbx: 'Asterisk PJSIP', contacts: CONTACT_DIRECTORY.length },
        reminders: { active_count: this.reminderStore.listActive().length },
      },
    };
  }

  public getContacts() {
    return { contacts: CONTACT_DIRECTORY };
  }

  public async getTVState() {
    return this.webOSManager.getPlaybackState();
  }

  public async setTVSoundOutput(soundOutput: string) {
    if (typeof soundOutput !== 'string' || !VALID_SOUND_OUTPUTS.includes(soundOutput as (typeof VALID_SOUND_OUTPUTS)[number])) {
      return {
        statusCode: 400,
        body: {
          error: `Invalid "sound_output". Allowed values: ${VALID_SOUND_OUTPUTS.join(', ')}`,
        },
      };
    }
    const result = await this.webOSManager.selectSoundOutput(soundOutput);
    return { statusCode: 200, body: result };
  }

  public async setTVPower(action: 'on' | 'off' | 'toggle') {
    let res;
    if (action === 'on') {
      res = await this.webOSManager.powerOn();
    } else if (action === 'off') {
      res = await this.webOSManager.powerOff();
    } else {
      res = await this.webOSManager.togglePower();
    }
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async setTVSource(source: string) {
    if (!source || typeof source !== 'string') {
      return { statusCode: 400, body: { error: 'Source parameter is required.' } };
    }
    const res = await this.webOSManager.launchAppOrSource(source);
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async setTVVolume(action: 'up' | 'down' | 'mute' | 'set', level?: number) {
    let res;
    if (action === 'up') {
      res = await this.webOSManager.volumeUp();
    } else if (action === 'down') {
      res = await this.webOSManager.volumeDown();
    } else if (action === 'mute') {
      res = await this.webOSManager.setMute();
    } else {
      const vol = typeof level === 'number' && Number.isFinite(level) ? level : 25;
      res = await this.webOSManager.setVolume(vol);
    }
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async launchTVApp(app: string) {
    if (!app || typeof app !== 'string') {
      return { statusCode: 400, body: { error: 'App name is required.' } };
    }
    const res = await this.webOSManager.launchAppOrSource(app);
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public addContact(data: { name: string; extension: string; role?: string; aliases?: string[] }) {
    if (!data || !data.name || !data.extension) {
      return { statusCode: 400, body: { error: 'Name and extension are required.' } };
    }
    const created = addContact(data);
    return { statusCode: 201, body: { success: true, contact: created } };
  }

  public deleteContact(id: string) {
    if (!id || typeof id !== 'string') {
      return { statusCode: 400, body: { error: 'Contact ID or extension is required.' } };
    }
    const removed = removeContact(id);
    if (!removed) {
      return { statusCode: 404, body: { error: 'Contact not found or cannot remove protected operator.' } };
    }
    return { statusCode: 200, body: { success: true, id } };
  }

  public getIntercomStatus() {
    return this.intercomManager.getStatus();
  }

  public async unlockDoor(target: string = 'door1') {
    const res = await this.intercomManager.unlockDoor(target);
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async handleDoorbellRing(door: string = 'door1', source?: string) {
    const res = await this.intercomManager.handleDoorbellRing(door, source);
    return { statusCode: 200, body: res };
  }

  public getAdhanStatus() {
    return this.adhanManager.getStatus();
  }

  public updateAdhanConfig(patch: Partial<AdhanConfig>) {
    const config = this.adhanManager.updateConfig(patch || {});
    return { statusCode: 200, body: { success: true, status: this.adhanManager.getStatus(), config } };
  }

  public async triggerAdhan(prayer: string = 'maghrib', requestOrigin?: string, volume?: number) {
    const res = await this.adhanManager.triggerAdhan(prayer, { requestOrigin, volume });
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async setAdhanSpeakerVolume(level: number, kind: 'default' | 'fajr' = 'default') {
    const res = await this.adhanManager.setSpeakerVolume(level, kind);
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public async stopAdhan() {
    const res = await this.adhanManager.stopAdhan();
    return { statusCode: res.success ? 200 : 500, body: res };
  }

  public uploadAdhanAudio(kind: 'default' | 'fajr', audioBase64: string) {
    const res = this.adhanManager.saveAudioFile(kind, audioBase64);
    return { statusCode: res.success ? 200 : 400, body: res };
  }

  public getAdhanAudioFile(filename: string): string | null {
    return this.adhanManager.getAudioFilePath(filename);
  }

  public async getVisionStatus(): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const base = this.config.visionUrl.replace(/\/+$/, '');
    const res = await performHttpRequest(`${base}/status`, { method: 'GET', timeoutMs: 2500 });
    if (!res.ok) {
      return {
        statusCode: 503,
        body: { ok: false, error: res.error || `Vision service HTTP ${res.statusCode || 503}` },
      };
    }
    try {
      return { statusCode: 200, body: JSON.parse(res.body) as Record<string, unknown> };
    } catch {
      return { statusCode: 502, body: { ok: false, error: 'Invalid JSON from vision service.' } };
    }
  }

  public async updateVisionConfig(patch: Record<string, unknown>): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const base = this.config.visionUrl.replace(/\/+$/, '');
    const res = await performHttpRequest(`${base}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch || {}),
      timeoutMs: 3000,
    });
    if (!res.ok) {
      return {
        statusCode: res.statusCode || 503,
        body: { success: false, error: res.error || `Vision service HTTP ${res.statusCode}` },
      };
    }
    try {
      return { statusCode: 200, body: JSON.parse(res.body) as Record<string, unknown> };
    } catch {
      return { statusCode: 200, body: { success: true } };
    }
  }

  public async resetVisionSequence(): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const base = this.config.visionUrl.replace(/\/+$/, '');
    const res = await performHttpRequest(`${base}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      timeoutMs: 2500,
    });
    if (!res.ok) {
      return { statusCode: res.statusCode || 503, body: { success: false, error: res.error || 'Vision service unavailable' } };
    }
    return { statusCode: 200, body: { success: true } };
  }

  public async getVisionSnapshot(): Promise<{ ok: boolean; statusCode: number; buffer?: Buffer; error?: string }> {
    const base = this.config.visionUrl.replace(/\/+$/, '');
    try {
      const resp = await fetch(`${base}/snapshot.jpg`, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) {
        return { ok: false, statusCode: resp.status, error: `Snapshot HTTP ${resp.status}` };
      }
      const arr = await resp.arrayBuffer();
      return { ok: true, statusCode: 200, buffer: Buffer.from(arr) };
    } catch (err: unknown) {
      return {
        ok: false,
        statusCode: 503,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private getVisionEventsPath(): string {
    return path.join(this.config.dataDir, 'vision_events.json');
  }

  private loadVisionEvents(): Array<Record<string, unknown>> {
    try {
      const p = this.getVisionEventsPath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (Array.isArray(parsed)) return parsed.slice(-30);
      }
    } catch {
      // Ignore parse/read error
    }
    return [];
  }

  private saveVisionEvents(): void {
    try {
      const p = this.getVisionEventsPath();
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.visionEvents.slice(-30), null, 2), 'utf-8');
      fs.renameSync(tmp, p);
    } catch (err) {
      console.warn('[NeptuneEngine] Failed to persist vision_events.json:', err);
    }
  }

  public getVisionEvents() {
    return { events: [...this.visionEvents].reverse() };
  }

  public async clearVisionEvents(): Promise<{ success: boolean }> {
    this.visionEvents = [];
    this.saveVisionEvents();
    const eventsDir = path.join(this.config.dataDir, 'vision_events');
    try {
      if (fs.existsSync(eventsDir)) {
        for (const f of fs.readdirSync(eventsDir)) {
          if (/^evt_\d+\.jpg$/.test(f)) {
            try {
              fs.unlinkSync(path.join(eventsDir, f));
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
    const base = this.config.visionUrl.replace(/\/+$/, '');
    try {
      await fetch(`${base}/events`, { method: 'DELETE', signal: AbortSignal.timeout(3000) });
    } catch {
      // best-effort
    }
    return { success: true };
  }

  public async deleteVisionEvent(eventId: string): Promise<{ success: boolean; removed: boolean }> {
    const idx = this.visionEvents.findIndex((ev) => ev.id === eventId);
    if (idx === -1) {
      return { success: true, removed: false };
    }
    const [removedEv] = this.visionEvents.splice(idx, 1);
    this.saveVisionEvents();

    const snapshotUrl = typeof removedEv?.snapshotUrl === 'string' ? removedEv.snapshotUrl : '';
    const m = snapshotUrl.match(/\/(evt_\d+\.jpg)$/);
    if (m) {
      const filename = m[1];
      const localPath = path.join(this.config.dataDir, 'vision_events', filename);
      try {
        if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
      } catch {
        // ignore
      }
      const base = this.config.visionUrl.replace(/\/+$/, '');
      try {
        await fetch(`${base}/events/${filename}`, { method: 'DELETE', signal: AbortSignal.timeout(3000) });
      } catch {
        // best-effort
      }
    }
    return { success: true, removed: true };
  }

  private getGuestPassesPath(): string {
    return path.join(this.config.dataDir, 'guest_passes.json');
  }

  private loadGuestPasses(): GuestPass[] {
    try {
      const p = this.getGuestPassesPath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Ignore parse/read error
    }
    return [];
  }

  private saveGuestPasses(): void {
    try {
      const p = this.getGuestPassesPath();
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.guestPasses, null, 2), 'utf-8');
      fs.renameSync(tmp, p);
    } catch (err) {
      console.warn('[NeptuneEngine] Failed to persist guest_passes.json:', err);
    }
  }

  public getGuestPasses(): { passes: GuestPass[] } {
    return { passes: [...this.guestPasses].reverse() };
  }

  public createGuestPass(input: {
    name: string;
    door?: 'door1' | 'door2' | 'all';
    oneTime?: boolean;
    expiresHours?: number | null;
  }): GuestPass {
    const name = String(input?.name || '').trim().slice(0, 50);
    if (!name) {
      throw new Error('Guest name is required.');
    }
    const door: 'door1' | 'door2' | 'all' =
      input?.door === 'door2' || input?.door === 'all' ? input.door : 'door1';
    const oneTime = Boolean(input?.oneTime);
    const hours =
      typeof input?.expiresHours === 'number' && Number.isFinite(input.expiresHours) && input.expiresHours > 0
        ? input.expiresHours
        : null;
    const expiresAt = hours ? new Date(Date.now() + hours * 3600 * 1000).toISOString() : null;
    const code = `NP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const pass: GuestPass = {
      id: `gp_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      name,
      code,
      door,
      oneTime,
      usedCount: 0,
      expiresAt,
      createdAt: new Date().toISOString(),
      active: true,
    };
    this.guestPasses.push(pass);
    this.saveGuestPasses();
    return pass;
  }

  public deleteGuestPass(id: string): { success: boolean; removed: boolean } {
    const before = this.guestPasses.length;
    this.guestPasses = this.guestPasses.filter((p) => p.id !== id);
    const removed = this.guestPasses.length < before;
    if (removed) this.saveGuestPasses();
    return { success: true, removed };
  }

  public getGuestPassQrSvg(id: string): string | null {
    const pass = this.guestPasses.find((p) => p.id === id);
    if (!pass) return null;
    return generateQrSvg(pass.code);
  }

  public async handleGuestScan(body: { code?: string; snapshot?: string }): Promise<{
    allowed: boolean;
    guestName?: string;
    door?: string;
    reason?: string;
  }> {
    const code = String(body?.code || '').trim();
    const snapshot = typeof body?.snapshot === 'string' && /^evt_\d+\.jpg$/.test(body.snapshot) ? body.snapshot : '';
    const nowMs = Date.now();

    const pass = this.guestPasses.find((p) => p.code.toUpperCase() === code.toUpperCase());
    const isExpired = pass?.expiresAt ? new Date(pass.expiresAt).getTime() <= nowMs : false;
    const isUsedUp = pass ? pass.oneTime && pass.usedCount >= 1 : false;

    if (pass && pass.active && !isExpired && !isUsedUp) {
      pass.usedCount += 1;
      if (pass.oneTime) {
        pass.active = false;
      }
      this.saveGuestPasses();

      await this.unlockDoor(pass.door);

      const record = {
        id: `vevt_${Date.now()}`,
        type: 'guest_unlock',
        timestamp: nowMs,
        message: `Guest "${pass.name}" unlocked ${pass.door} via QR`,
        transcript: pass.code,
        snapshotUrl: snapshot ? `/api/vision/events/${snapshot}` : '',
        announcedToHouse: true,
        quietMode: false,
      };
      this.visionEvents.push(record);
      if (this.visionEvents.length > 30) this.visionEvents = this.visionEvents.slice(-30);
      this.saveVisionEvents();

      void this.webOSManager.showToast(`🔓 Guest ${pass.name} unlocked the front door`).catch(() => undefined);
      return { allowed: true, guestName: pass.name, door: pass.door };
    }

    // Invalid / expired / used QR -> alert the house!
    const reason = !pass ? 'Unknown barcode' : isExpired ? 'Expired guest pass' : 'Pass already used or revoked';
    const record = {
      id: `vevt_${Date.now()}`,
      type: 'guest_denied',
      timestamp: nowMs,
      message: `ALERT: Invalid guest barcode scanned (${reason})`,
      transcript: code.slice(0, 40),
      snapshotUrl: snapshot ? `/api/vision/events/${snapshot}` : '',
      announcedToHouse: true,
      quietMode: false,
    };
    this.visionEvents.push(record);
    if (this.visionEvents.length > 30) this.visionEvents = this.visionEvents.slice(-30);
    this.saveVisionEvents();

    void this.haClient
      .callService('tts', 'speak', 'tts.google_translate_en_com', {
        media_player_entity_id: this.config.speakerEntity,
        message: 'Alert! An invalid guest barcode was scanned at the front door.',
      })
      .catch(() => undefined);
    void this.webOSManager.showToast('⚠️ Invalid guest barcode scanned at Front Door!').catch(() => undefined);
    void this.homeMonitor
      .sendCustomDiscordAlert(
        '⚠️ INVALID GUEST BARCODE SCANNED',
        `Someone scanned an invalid or expired barcode at the front door.`,
        0xf59e0b,
        [
          { name: 'Reason', value: reason, inline: true },
          { name: 'Scanned Code', value: `\`${code.slice(0, 40) || 'empty'}\``, inline: true },
        ],
      )
      .catch(() => undefined);

    return { allowed: false, reason };
  }

  public async triggerVisionBeep(pattern = 'wake'): Promise<{ ok: boolean; statusCode: number; body: Record<string, unknown> }> {
    const base = this.config.visionUrl.replace(/\/+$/, '');
    try {
      const resp = await fetch(`${base}/beep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern }),
        signal: AbortSignal.timeout(3000),
      });
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: resp.ok, statusCode: resp.status, body: data };
    } catch (err: unknown) {
      return {
        ok: false,
        statusCode: 503,
        body: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  public async getVisionEventSnapshot(filename: string): Promise<{ ok: boolean; statusCode: number; buffer?: Buffer; error?: string }> {
    if (!/^evt_\d+\.jpg$/.test(filename)) {
      return { ok: false, statusCode: 400, error: 'Invalid event snapshot filename.' };
    }
    const localPath = path.join(this.config.dataDir, 'vision_events', filename);
    if (fs.existsSync(localPath)) {
      return { ok: true, statusCode: 200, buffer: fs.readFileSync(localPath) };
    }
    const base = this.config.visionUrl.replace(/\/+$/, '');
    try {
      const resp = await fetch(`${base}/events/${filename}`, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return { ok: false, statusCode: resp.status, error: `Event snapshot HTTP ${resp.status}` };
      return { ok: true, statusCode: 200, buffer: Buffer.from(await resp.arrayBuffer()) };
    } catch (err: unknown) {
      return { ok: false, statusCode: 503, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public async handleVisionEvent(body: Record<string, unknown>) {
    const type = typeof body?.type === 'string' ? body.type : 'wake';
    const message = typeof body?.message === 'string' ? body.message : 'Front door activity detected';
    const snapshot = typeof body?.snapshot === 'string' && /^evt_\d+\.jpg$/.test(body.snapshot) ? body.snapshot : '';
    const transcript = typeof body?.transcript === 'string' ? body.transcript : '';
    const startHour = typeof body?.announceStartHour === 'number' ? body.announceStartHour : 10;
    const endHour = typeof body?.announceEndHour === 'number' ? body.announceEndHour : 23;

    const tz = this.adhanManager.getConfig().timezone || 'Asia/Dubai';
    const localHour = parseInt(
      new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date()),
      10
    ) % 24;
    const isDaytime = startHour <= endHour ? localHour >= startHour && localHour < endHour : localHour >= startHour || localHour < endHour;

    let announcedToHouse = false;
    if (isDaytime) {
      if (type === 'wake') {
        announcedToHouse = true;
        void this.haClient
          .callService('tts', 'speak', 'tts.google_translate_en_com', {
            media_player_entity_id: this.config.speakerEntity,
            message: 'Someone is at the front door.',
          })
          .catch(() => undefined);
        void this.webOSManager.showToast('🔔 Front Door: Someone is outside').catch(() => undefined);
      } else if (type === 'unlock_success') {
        void this.webOSManager.showToast('🔓 Front Door unlocked via Smart Access').catch(() => undefined);
      } else if (type === 'lockout') {
        void this.webOSManager.showToast('⚠️ Front Door Smart Access locked out!').catch(() => undefined);
      }
    }

    const record = {
      id: `vevt_${Date.now()}`,
      type,
      timestamp: typeof body?.timestamp === 'number' ? body.timestamp : Date.now(),
      message,
      transcript,
      snapshotUrl: snapshot ? `/api/vision/events/${snapshot}` : '',
      announcedToHouse,
      quietMode: !isDaytime,
    };

    this.visionEvents.push(record);
    if (this.visionEvents.length > 30) {
      this.visionEvents = this.visionEvents.slice(-30);
    }
    this.saveVisionEvents();

    // Proactive Discord notification for front door visitor / unlock / lockout
    const discordMeta: Record<string, { title: string; color: number }> = {
      wake: { title: '🔔 Front Door: Someone is Outside', color: 0x38bdf8 },
      unlock_success: { title: '🔓 Front Door Unlocked (Smart Access)', color: 0x10b981 },
      lockout: { title: '🚨 Front Door Smart Access Locked Out!', color: 0xef4444 },
    };
    const meta = discordMeta[type];
    if (meta) {
      void this.homeMonitor
        .notifyDiscord(meta.title, message, meta.color, [
          { name: 'Mode', value: isDaytime ? 'Daytime' : 'Quiet Hours', inline: true },
          ...(transcript ? [{ name: 'Note', value: transcript.slice(0, 120), inline: true }] : []),
        ])
        .catch(() => undefined);
    }

    // Auto-popup visitor snapshot card on Wall Display (/display.html)
    if (type === 'wake' || type === 'unlock_success' || type === 'lockout') {
      this.brain.pushDisplayCard(
        {
          type: 'answer',
          title: type === 'wake' ? '🔔 Front Door Visitor' : type === 'unlock_success' ? '🔓 Front Door Unlocked' : '⚠️ Smart Access Lockout',
          subtitle: 'Live Smart Access Camera',
          speech: message,
          imageUrl: record.snapshotUrl || undefined,
        },
        45000
      );
    }

    return { statusCode: 200, body: { success: true, event: record } };
  }

  public getMonitorTopology(): MonitorTopologySnapshot {
    return this.homeMonitor.getTopology();
  }

  public async refreshMonitor(): Promise<MonitorTopologySnapshot> {
    return this.homeMonitor.probeAll();
  }

  public updateMonitorConfig(patch: {
    discordWebhookUrl?: string;
    alertsEnabled?: boolean;
    failureThreshold?: number;
    nodeAlertOverrides?: Record<string, boolean>;
  }): MonitorTopologySnapshot {
    return this.homeMonitor.updateConfig(patch);
  }

  public async addMonitorNode(input: {
    name: string;
    category: NodeCategory;
    probeType: ProbeType;
    target: string;
    parentId?: string;
    icon?: string;
    webUrl?: string;
    alertEnabled?: boolean;
  }): Promise<MonitorTopologySnapshot> {
    return this.homeMonitor.addCustomNode(input);
  }

  public deleteMonitorNode(nodeId: string): { removed: boolean; topology: MonitorTopologySnapshot } {
    return this.homeMonitor.deleteCustomNode(nodeId);
  }

  public async testMonitorDiscord(message?: string): Promise<{ ok: boolean; error?: string }> {
    return this.homeMonitor.testDiscord(message);
  }

  public async handleVoiceInteract(audioBase64?: string, text?: string): Promise<{
    statusCode: number;
    body: {
      speech: string;
      transcription: string;
      audio?: string;
      latency_ms: number;
      error?: string;
    };
  }> {
    const start = Date.now();
    let transcript = text || '';

    if (audioBase64 && !transcript) {
      try {
        const buf = Buffer.from(audioBase64, 'base64');
        transcript = await transcribeAudioWyoming(buf);
      } catch (err) {
        console.error('Wyoming Whisper STT error:', err);
      }
    }

    if (!transcript) {
      return {
        statusCode: 400,
        body: {
          speech: 'I could not hear any speech. Please try speaking again.',
          transcription: '',
          latency_ms: Date.now() - start,
          error: 'No audio detected or transcription failed',
        },
      };
    }

    const cmdRes = await this.handleCommand({
      text: transcript,
      caller_id: 'browser_cockpit',
      caller_name: 'Cockpit Voice',
    });

    const bodyObj = cmdRes.body as Record<string, unknown>;
    const replySpeech = typeof bodyObj.speech === 'string' ? bodyObj.speech : 'Command processed.';
    let audioOutput = '';
    try {
      const wavBuf = await synthesizeSpeechWyoming(replySpeech);
      if (wavBuf && wavBuf.length > 44) {
        audioOutput = wavBuf.toString('base64');
      }
    } catch (err) {
      console.error('Wyoming Piper TTS error:', err);
    }

    return {
      statusCode: 200,
      body: {
        speech: replySpeech,
        transcription: transcript,
        audio: audioOutput || undefined,
        latency_ms: Date.now() - start,
      },
    };
  }

  private timerWatchHandle: NodeJS.Timeout | null = null;
  private delayedDoorTimer: NodeJS.Timeout | null = null;
  private delayedDoorLabel = '';
  private announcedTimers: Set<string> = new Set();

  /**
   * Synthesize text with Piper (en_US-ryan-high) and play it on the House Speakers (VLC-Telnet).
   */
  public async speakOnHouseSpeakers(text: string, hostHeader?: string): Promise<boolean> {
    const clean = String(text || '').trim();
    if (!clean) return false;
    try {
      const wav = await synthesizeSpeechWyoming(clean);
      if (!wav || wav.length <= 44) return false;
      const clipId = this.satellites.saveIntercomClip(wav);
      const host = String(hostHeader || process.env.NEPTUNE_LAN_HOST || '192.168.1.16').split(':')[0];
      const clipUrl = `http://${host}/api/satellites/intercom/clip/${clipId}.wav`;
      const haRes = await this.haClient.callService('media_player', 'play_media', this.config.speakerEntity, {
        media_content_id: clipUrl,
        media_content_type: 'music',
      });
      return haRes.success;
    } catch (err) {
      console.error('speakOnHouseSpeakers error:', err);
      return false;
    }
  }

  public startTimerWatcher(): void {
    if (this.timerWatchHandle) return;
    this.timerWatchHandle = setInterval(() => {
      const now = Date.now();
      for (const t of this.brain.getActiveTimers()) {
        const endMs = new Date(t.endsAt).getTime();
        if (Number.isFinite(endMs) && endMs <= now && !this.announcedTimers.has(t.id)) {
          this.announcedTimers.add(t.id);
          const msg = `Attention! Your timer for ${t.label} is finished.`;
          this.brain.pushDisplayCard({ type: 'timer', title: `Timer Finished: ${t.label}`, speech: msg }, 20000);
          void this.speakOnHouseSpeakers(msg);
          this.brain.deleteTimer(t.id);
        }
      }
    }, 2000);
  }

  public stopTimerWatcher(): void {
    if (this.timerWatchHandle) {
      clearInterval(this.timerWatchHandle);
      this.timerWatchHandle = null;
    }
  }

  /**
   * Fast zero-base64 binary voice pipeline for ESP32-S3 Voice Satellites.
   * By default, plays Piper's reply through the House Speakers (Ethernet/VLC) so the
   * tiny 3.3V ESP32 speaker stays silent unless House Speakers fail or outputMode='satellite'.
   */
  public async handleSatelliteVoice(
    wavBuf: Buffer,
    meta: { id: string; room?: string; ip?: string; host?: string }
  ): Promise<{
    statusCode: number;
    wav: Buffer | null;
    transcript: string;
    reply: string;
    latencyMs: number;
    followup: boolean;
    playedOn: 'house_speakers' | 'satellite' | 'none';
  }> {
    const start = Date.now();
    const satId = meta.id || 'esp32-satellite';
    const satState = this.satellites.heartbeat({ id: satId, room: meta.room, ip: meta.ip });

    let transcript = '';
    if (wavBuf && wavBuf.length > 44) {
      try {
        transcript = (await transcribeAudioWyoming(wavBuf)).trim();
      } catch (err) {
        console.error('Satellite Whisper STT error:', err);
      }
    }

    if (!transcript) {
      return {
        statusCode: 204,
        wav: null,
        transcript: '',
        reply: '',
        latencyMs: Date.now() - start,
        followup: false,
        playedOn: 'none',
      };
    }

    // Check if user explicitly asked to play/reply on house/home speakers
    const wantsHouseSpeakers = /\b(?:on|through|via|to)\s+(?:the\s+)?(?:house|home)\s+speakers?\b/i.test(transcript);
    const cleanCommandText = wantsHouseSpeakers
      ? transcript.replace(/\b(?:on|through|via|to)\s+(?:the\s+)?(?:house|home)\s+speakers?\b/gi, '').replace(/\s+/g, ' ').trim() || transcript
      : transcript;

    const cmdRes = await this.handleCommand({
      text: cleanCommandText,
      caller_id: satId,
      caller_name: satState.room || meta.room || satId,
    });

    const bodyObj = cmdRes.body as Record<string, unknown>;
    const replySpeech = typeof bodyObj.speech === 'string' ? bodyObj.speech : 'Done.';
    this.satellites.recordInteraction(satId, transcript, replySpeech, meta.ip);

    // Record turn in Ollama short-term memory only if Ollama didn't already record it
    if (bodyObj.path !== 'llm-conversational') {
      this.ollamaAgent.recordTurn(transcript, replySpeech);
    }

    // If this command started Quran/Radio playback on House Speakers, don't overwrite the stream with TTS!
    if (bodyObj.route === 'brain_stream') {
      return {
        statusCode: 204,
        wav: null,
        transcript,
        reply: replySpeech,
        latencyMs: Date.now() - start,
        followup: false,
        playedOn: 'house_speakers',
      };
    }

    let wavOut: Buffer | null = null;
    try {
      const synthesized = await synthesizeSpeechWyoming(replySpeech);
      if (synthesized && synthesized.length > 44) {
        wavOut = synthesized;
      }
    } catch (err) {
      console.error('Satellite Piper TTS error:', err);
    }

    // Route to House Speakers if explicitly requested OR satellite is configured for house_speakers;
    // otherwise normal commands reply on the ESP32 satellite speaker.
    if (wavOut && (wantsHouseSpeakers || satState.outputMode === 'house_speakers')) {
      const clipId = this.satellites.saveIntercomClip(wavOut);
      const host = String(meta.host || process.env.NEPTUNE_LAN_HOST || '192.168.1.16').split(':')[0];
      const clipUrl = `http://${host}/api/satellites/intercom/clip/${clipId}.wav`;
      const haRes = await this.haClient.callService('media_player', 'play_media', this.config.speakerEntity, {
        media_content_id: clipUrl,
        media_content_type: 'music',
      });
      if (haRes.success) {
        return {
          statusCode: 204,
          wav: null,
          transcript,
          reply: replySpeech,
          latencyMs: Date.now() - start,
          followup: satState.followup,
          playedOn: 'house_speakers',
        };
      }
    }

    return {
      statusCode: 200,
      wav: wavOut,
      transcript,
      reply: replySpeech,
      latencyMs: Date.now() - start,
      followup: satState.followup,
      playedOn: wavOut ? 'satellite' : 'none',
    };
  }

  public async broadcastToSatellites(
    text: string,
    targetId: string = 'all',
    kind: SatelliteAudioJob['kind'] = 'broadcast'
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      return { statusCode: 400, body: { error: 'Announcement text is required.' } };
    }
    try {
      const wav = await synthesizeSpeechWyoming(cleanText);
      if (!wav || wav.length <= 44) {
        return { statusCode: 502, body: { error: 'Piper TTS failed to synthesize audio.' } };
      }
      const res = this.satellites.enqueueAudio(wav, cleanText, kind, targetId);
      return {
        statusCode: 200,
        body: {
          success: true,
          text: cleanText,
          kind,
          queuedFor: res.queuedFor,
          skippedMuted: res.skippedMuted,
        },
      };
    } catch (err: unknown) {
      return {
        statusCode: 500,
        body: { error: err instanceof Error ? err.message : 'Satellite broadcast failed.' },
      };
    }
  }

  public async placeOutboundCall(to: string, message: string, from?: string) {
    if (typeof to !== 'string' || !to.trim() || typeof message !== 'string' || !message.trim()) {
      return {
        statusCode: 400,
        body: { error: 'Missing "to" or "message" in request body.' },
      };
    }
    const result = await this.telephonyManager.dispatchCallMessage({
      recipientQuery: to,
      message,
      senderName: from || 'Neptune',
    });
    return { statusCode: 200, body: result };
  }

  public listReminders(): { active: Reminder[]; recent: Reminder[] } {
    return {
      active: this.reminderStore.listActive(),
      recent: this.reminderStore.listRecent(15),
    };
  }

  public createReminder(body: {
    title?: unknown;
    duration_minutes?: unknown;
    channels?: unknown;
    source?: 'phone_call' | 'web_cockpit' | 'api' | 'voice_assistant';
    created_by?: unknown;
    target_person?: unknown;
  }) {
    const { title, duration_minutes, channels, source, created_by, target_person } = body || {};
    if (typeof title !== 'string' || !title.trim() || typeof duration_minutes !== 'number') {
      return { statusCode: 400, body: { error: 'Missing or invalid title or duration_minutes.' } };
    }
    try {
      const rem = this.reminderStore.create(
        title,
        duration_minutes,
        Array.isArray(channels) ? channels.map(String) : ['tv', 'speaker', 'call', 'web'],
        source || 'web_cockpit',
        typeof created_by === 'string' ? created_by : 'Web Cockpit',
        typeof target_person === 'string' ? target_person : this.config.primaryUserName
      );
      return { statusCode: 200, body: { success: true, reminder: rem } };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Invalid reminder request.';
      return { statusCode: 400, body: { error: message } };
    }
  }

  public deleteReminder(id: string) {
    if (!id || typeof id !== 'string') {
      return { statusCode: 400, body: { error: 'Missing reminder id.' } };
    }
    const deleted = this.reminderStore.delete(id);
    return { statusCode: 200, body: { success: deleted } };
  }

  public async getDisplayState() {
    const adhan = await this.adhanManager.getStatus();
    const weather = await this.brain.getWeather();
    const topology = this.homeMonitor.getTopology();
    return {
      card: this.brain.getCurrentCard(),
      weather,
      nextPrayer: adhan.nextPrayer || null,
      timers: this.brain.getActiveTimers(),
      lists: {
        shopping: this.brain.getLists('shopping'),
        todo: this.brain.getLists('todo'),
      },
      reminders: this.reminderStore.listActive().slice(0, 6),
      monitorSummary: topology.summary,
      serverTime: new Date().toISOString(),
    };
  }

  private async handleBrainIntent(text: string): Promise<Record<string, unknown> | null> {
    let trimmed = text.trim();
    trimmed = trimmed
      .replace(/^(?:hey|hi|hello|ok|okay)?\s*,?\s*neptune[,!.\s]+/i, '')
      .replace(/^(?:hello|hi|hey)[,!.\s]+(?=[a-z0-9])/i, '')
      .trim();

    // 0b. Quran & Live Radio Streaming on House Speakers
    if (/^(?:play|start|turn on)\s+(?:the\s+)?(?:holy\s+)?(?:quran|koran|mishary|surah|recitation)\b/i.test(trimmed)) {
      const streamUrl = 'https://backup.qurango.net/radio/mishary_alafasi';
      const haRes = await this.haClient.callService('media_player', 'play_media', this.config.speakerEntity, {
        media_content_id: streamUrl,
        media_content_type: 'music',
      });
      const speech = haRes.success
        ? 'Playing Holy Quran recitation by Mishary Alafasy on the house speakers.'
        : 'Could not start Quran stream on the house speakers.';
      this.brain.pushDisplayCard({
        type: 'answer',
        title: 'Now Playing: Holy Quran',
        subtitle: 'Mishary Rashid Alafasy · House Speakers',
        speech,
      }, 60000);
      return { route: 'brain_stream', speech, success: haRes.success };
    }

    if (/^(?:play|start|turn on)\s+(?:the\s+)?(?:dubai\s+)?(?:radio|lofi|chill\s+radio|news\s+radio)\b/i.test(trimmed)) {
      const isNews = /\bnews\b/i.test(trimmed);
      const isLofi = /\blofi|chill\b/i.test(trimmed);
      const streamUrl = isNews
        ? 'https://stream.live.vc.bbcmedia.co.uk/bbc_world_service'
        : isLofi
          ? 'https://play.streamafrica.net/lofiradio'
          : 'https://n0a.radiojar.com/8s5u5tpdtwzuv';
      const label = isNews ? 'BBC World Service News' : isLofi ? 'Lo-Fi Chill Radio' : 'Live Radio';
      const haRes = await this.haClient.callService('media_player', 'play_media', this.config.speakerEntity, {
        media_content_id: streamUrl,
        media_content_type: 'music',
      });
      const speech = haRes.success
        ? `Playing ${label} on the house speakers.`
        : `Could not start ${label} on the house speakers.`;
      this.brain.pushDisplayCard({
        type: 'answer',
        title: `Now Playing: ${label}`,
        subtitle: 'House Speakers',
        speech,
      }, 60000);
      return { route: 'brain_stream', speech, success: haRes.success };
    }

    if (/^(?:stop|pause|turn off)\s+(?:the\s+)?(?:quran|koran|radio|music|house\s+speakers?|speakers?)\b/i.test(trimmed)) {
      const haRes = await this.haClient.callService('media_player', 'media_stop', this.config.speakerEntity, {});
      const speech = haRes.success ? 'Stopped playback on the house speakers.' : 'House speakers stopped.';
      return { route: 'brain_stream', speech, success: haRes.success };
    }

    // 0. Conversational & Capability Intents (before web search)
    if (/^(?:what can you do|help|what are your features|who are you|what are you|what is your name|introduce yourself)[?!.\s]*$/i.test(trimmed)) {
      const speech =
        "I'm Neptune, your local home assistant. I can control your LG TV and doors, answer questions with web images, check Dubai weather and prayer times, set visual timers, manage your shopping list, remember notes, and run routines like Good Morning or Movie Time.";
      this.brain.pushDisplayCard({
        type: 'answer',
        title: 'Neptune-AI Capabilities',
        subtitle: 'Local Home Assistant',
        speech,
        facts: [
          { label: 'Smart Home', value: 'LG TV, Doors & Intercom' },
          { label: 'Knowledge', value: 'Web Answers, Images, Math' },
          { label: 'Daily', value: 'Dubai Weather, Adhan, Timers' },
          { label: 'Personal', value: 'Lists, Memory & Routines' },
        ],
      }, 30000);
      return { route: 'brain_chat', speech };
    }

    if (/^(?:hello|hi|hey|salam|assalamu alaikum|good afternoon|good evening)[!.\s]*$/i.test(trimmed)) {
      const speech = "Hello! I'm Neptune. How can I help around the house?";
      this.brain.pushDisplayCard({ type: 'answer', title: 'Hello!', subtitle: 'Neptune-AI', speech }, 15000);
      return { route: 'brain_chat', speech };
    }

    if (/^(?:how are you|how's it going|how are things)[?!.\s]*$/i.test(trimmed)) {
      const summary = this.homeMonitor.getTopology().summary;
      const speech = `I'm doing great! ${summary.online} of ${summary.total} home devices are online. What can I help you with?`;
      this.brain.pushDisplayCard({ type: 'answer', title: 'System Status', subtitle: 'Neptune-AI', speech }, 15000);
      return { route: 'brain_chat', speech };
    }

    if (/^(?:thanks|thank you|thx|appreciate it)[!.\s]*$/i.test(trimmed)) {
      return { route: 'brain_chat', speech: "You're welcome! Let me know anytime you need anything." };
    }

    if (/\b(?:tell me a joke|make me laugh|say a joke)\b/i.test(trimmed)) {
      const jokes = [
        'Why do programmers prefer dark mode? Because light attracts bugs.',
        'I told my smart home a joke, and even the fridge gave me the cold shoulder.',
        'Why did the Wi-Fi router go to therapy? It had too many dropped connections.',
      ];
      const speech = jokes[Math.floor(Math.random() * jokes.length)];
      this.brain.pushDisplayCard({ type: 'answer', title: 'Neptune Joke', speech }, 20000);
      return { route: 'brain_chat', speech };
    }

    // 1. Memory: Remember / Recall
    const memSave = trimmed.match(/^remember\s+(?:that\s+)?(.+)$/i);
    if (memSave) {
      const item = this.brain.addMemory(memSave[1]);
      const speech = `Got it, I will remember that: ${item.text}`;
      this.brain.pushDisplayCard({ type: 'answer', title: 'Memory Saved', speech });
      return { route: 'brain_memory', speech };
    }

    const memRecall = trimmed.match(/^(?:what do you remember|where did i put|what is my|do you remember)\s*(.*)$/i);
    if (memRecall) {
      const matches = this.brain.searchMemories(memRecall[1] || trimmed);
      const speech = matches.length
        ? `Here is what I remember: ${matches.slice(0, 3).map((m) => m.text).join('; ')}`
        : 'I do not have any matching memories saved yet.';
      this.brain.pushDisplayCard({
        type: 'answer',
        title: 'Family Memory',
        speech,
        facts: matches.slice(0, 4).map((m) => ({ label: 'Saved', value: m.text })),
      });
      return { route: 'brain_memory', speech };
    }

    // 2. Shopping & To-Do Lists
    const listAdd = trimmed.match(/^add\s+(.+?)\s+to\s+(?:my\s+|the\s+)?(shopping|to-?do)\s+list$/i);
    if (listAdd) {
      const listType = listAdd[2].toLowerCase().startsWith('shop') ? 'shopping' : 'todo';
      const item = this.brain.addListItem(listType, listAdd[1]);
      const all = this.brain.getLists(listType).filter((i) => !i.done);
      const speech = `Added ${item.text} to your ${listType} list.`;
      this.brain.pushDisplayCard({
        type: 'list',
        title: listType === 'shopping' ? 'Shopping List' : 'To-Do List',
        speech,
        facts: all.slice(0, 6).map((i, idx) => ({ label: `#${idx + 1}`, value: i.text })),
      });
      return { route: 'brain_list', speech };
    }

    const listRemove = trimmed.match(/^remove\s+(.+?)\s+from\s+(?:my\s+|the\s+)?(shopping|to-?do)\s+list$/i);
    if (listRemove) {
      const listType = listRemove[2].toLowerCase().startsWith('shop') ? 'shopping' : 'todo';
      const removed = this.brain.removeListItemByText(listType, listRemove[1]);
      const speech = removed
        ? `Removed ${listRemove[1]} from your ${listType} list.`
        : `I could not find ${listRemove[1]} on your ${listType} list.`;
      return { route: 'brain_list', speech };
    }

    const listClear = trimmed.match(/^clear\s+(?:my\s+|the\s+)?(shopping|to-?do)\s+list$/i);
    if (listClear) {
      const listType = listClear[1].toLowerCase().startsWith('shop') ? 'shopping' : 'todo';
      this.brain.clearList(listType);
      return { route: 'brain_list', speech: `Cleared your ${listType} list.` };
    }

    const listRead = trimmed.match(/^(?:what(?:'s| is) on|read|show)\s+(?:my\s+|the\s+)?(shopping|to-?do)\s+list$/i);
    if (listRead) {
      const listType = listRead[1].toLowerCase().startsWith('shop') ? 'shopping' : 'todo';
      const items = this.brain.getLists(listType).filter((i) => !i.done);
      const speech = items.length
        ? `Your ${listType} list has ${items.length} items: ${items.slice(0, 6).map((i) => i.text).join(', ')}.`
        : `Your ${listType} list is empty.`;
      this.brain.pushDisplayCard({
        type: 'list',
        title: listType === 'shopping' ? 'Shopping List' : 'To-Do List',
        speech,
        facts: items.slice(0, 6).map((i, idx) => ({ label: `#${idx + 1}`, value: i.text })),
      });
      return { route: 'brain_list', speech };
    }

    // 3. Visual Countdown Timers
    const timerMatch = trimmed.match(
      /^set\s+(?:a\s+)?timer\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)(?:\s+(?:for|called|named)\s+(.+))?$/i,
    );
    if (timerMatch) {
      const num = parseFloat(timerMatch[1]);
      const unit = timerMatch[2].toLowerCase();
      const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
      const label = (timerMatch[3] || 'Timer').trim();
      const timer = this.brain.createTimer(label, num * mult);
      const speech = `Timer set for ${timerMatch[1]} ${timerMatch[2]}${timerMatch[3] ? ` (${label})` : ''}.`;
      this.brain.pushDisplayCard({
        type: 'timer',
        title: `Timer: ${timer.label}`,
        speech,
      }, 15000);
      return { route: 'brain_timer', speech, timer };
    }

    // 4. Multi-Step Routines & Morning Briefing
    if (/^(?:good\s*morning|morning\s+briefing)$/i.test(trimmed)) {
      const [weather, adhan] = await Promise.all([this.brain.getWeather(), this.adhanManager.getStatus()]);
      const reminders = this.reminderStore.listActive();
      const shopping = this.brain.getLists('shopping').filter((i) => !i.done);
      const summary = this.homeMonitor.getTopology().summary;
      const weatherPart = weather ? `${weather.tempC} degrees and ${weather.condition} in Dubai.` : 'Weather unavailable.';
      const prayerPart = adhan.nextPrayer ? `Next prayer is ${adhan.nextPrayer.label} at ${adhan.nextPrayer.time}.` : '';
      const speech = `Good morning! Today is ${weatherPart} ${prayerPart} You have ${reminders.length} active reminders, ${shopping.length} items on your shopping list, and ${summary.online} of ${summary.total} home devices online.`;
      this.brain.pushDisplayCard({
        type: 'briefing',
        title: 'Morning Briefing',
        subtitle: 'Dubai, UAE',
        speech,
        facts: [
          { label: 'Weather', value: weather ? `${weather.tempC}°C · ${weather.condition}` : '—' },
          { label: 'Next Prayer', value: adhan.nextPrayer ? `${adhan.nextPrayer.label} (${adhan.nextPrayer.time})` : '—' },
          { label: 'Reminders', value: String(reminders.length) },
          { label: 'Home Health', value: `${summary.online}/${summary.total} Online` },
        ],
      }, 60000);
      return { route: 'brain_routine', speech };
    }

    if (/^(?:good\s*night|bedtime)$/i.test(trimmed)) {
      void this.webOSManager.powerOff().catch(() => undefined);
      const speech = 'Goodnight! Powering off the living room TV.';
      this.brain.pushDisplayCard({ type: 'routine', title: 'Goodnight Routine', speech }, 20000);
      return { route: 'brain_routine', speech };
    }

    if (/^(?:movie\s+time|cinema\s+mode)$/i.test(trimmed)) {
      void this.webOSManager.powerOn().catch(() => undefined);
      void this.webOSManager.launchAppOrSource('Jellyfin').catch(() => undefined);
      const speech = 'Movie time! Turning on the TV and launching Jellyfin.';
      this.brain.pushDisplayCard({ type: 'routine', title: 'Movie Time', speech }, 20000);
      return { route: 'brain_routine', speech };
    }

    if (/^(?:leaving\s+home|i(?:'m| am)\s+leaving)$/i.test(trimmed)) {
      void this.webOSManager.powerOff().catch(() => undefined);
      const summary = this.homeMonitor.getTopology().summary;
      const speech = `Goodbye! TV powered off. ${summary.online} of ${summary.total} home devices are online.`;
      this.brain.pushDisplayCard({ type: 'routine', title: 'Leaving Home', speech }, 20000);
      return { route: 'brain_routine', speech };
    }

    // 5. Weather
    if (/\b(?:weather|forecast|temperature|how hot|how cold)\b/i.test(trimmed)) {
      const w = await this.brain.getWeather();
      if (!w) {
        return { route: 'brain_weather', speech: 'Sorry, I could not reach the weather service right now.' };
      }
      const speech = `It is currently ${w.tempC} degrees Celsius and ${w.condition} in ${w.location}, with a high of ${w.highC} and a low of ${w.lowC}.`;
      this.brain.pushDisplayCard({
        type: 'weather',
        title: w.location,
        subtitle: w.condition,
        speech,
        facts: [
          { label: 'Temp', value: `${w.tempC}°C (Feels ${w.feelsLikeC}°C)` },
          { label: 'High / Low', value: `${w.highC}°C / ${w.lowC}°C` },
          { label: 'Humidity', value: `${w.humidity}%` },
          { label: 'Wind', value: `${w.windKmh} km/h` },
        ],
      });
      return { route: 'brain_weather', speech, weather: w };
    }

    // 5.5 Date & Time
    if (/\b(?:what time is it|current time|time now|what day is it|what(?:'s| is) the date|today(?:'s)? date)\b/i.test(trimmed)) {
      const tz = this.adhanManager.getConfig().timezone || 'Asia/Dubai';
      const now = new Date();
      const timeStr = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(now);
      const dateStr = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(now);
      const speech = `It is ${timeStr} on ${dateStr}.`;
      this.brain.pushDisplayCard({ type: 'answer', title: timeStr, subtitle: dateStr, speech }, 20000);
      return { route: 'brain_time', speech };
    }

    // 5.6 Calculator / Math
    const mathRes = this.brain.tryEvaluateMath(trimmed);
    if (mathRes) {
      const speech = `${mathRes.expr} equals ${mathRes.result}.`;
      this.brain.pushDisplayCard({ type: 'answer', title: `= ${mathRes.result}`, subtitle: mathRes.expr, speech }, 25000);
      return { route: 'brain_math', speech };
    }

    // 6. Live Web + Image Search (Explicit queries or general questions)
    const webMatch = trimmed.match(
      /^(?:show me|who is|who was|who are|what is|what was|what are|where is|when was|why is|why does|how tall is|how big is|how old is|how far is|tell me about|explain|define|search(?:\s+for)?|look up)\s+(.+)$/i,
    );
    const isGeneralQuestion =
      Boolean(webMatch) ||
      /\?$/.test(trimmed) ||
      /^(?:who|what|when|where|why|how|which|is|are|can|do|does|tell|explain|define|show)\b/i.test(trimmed);

    const isExplicitSearch = /^(?:show me|search(?:\s+for)?|look up)\b/i.test(trimmed);
    const isAddressedToNeptune = /\b(?:you|your|yourself)\b/i.test(trimmed) && !isExplicitSearch;

    if (isGeneralQuestion && !isAddressedToNeptune) {
      const rawTopic = webMatch ? webMatch[1] : trimmed;
      const showOnTv = /\bon tv\b/i.test(rawTopic);
      const query = rawTopic.replace(/\s+on tv$/i, '').trim();
      const answer = await this.brain.searchWebAndImage(query);
      if (answer) {
        this.brain.pushDisplayCard({
          type: 'answer',
          title: answer.title,
          subtitle: answer.sourceUrl ? 'Wikipedia / Web' : 'Web Answer',
          speech: answer.summary,
          imageUrl: answer.imageUrl || undefined,
        }, 60000);
        if (showOnTv) {
          void this.webOSManager.showToast(`${answer.title}: ${answer.summary.slice(0, 90)}`).catch(() => undefined);
        }
        return {
          route: 'brain_web',
          speech: answer.summary,
          title: answer.title,
          image_url: answer.imageUrl,
        };
      }
    }

    return null;
  }

  public async synthesizeTextToWav(text: string): Promise<Buffer> {
    const clean = text.trim().slice(0, 500);
    if (!clean) throw new Error('Text is required');
    return synthesizeSpeechWyoming(clean);
  }

  public async handleCommand(body: {
    text?: unknown;
    caller_id?: unknown;
    caller_name?: unknown;
  }): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const startTime = Date.now();
    const rawText = body?.text;
    const callerId = typeof body?.caller_id === 'string' ? body.caller_id : undefined;
    let callerName = typeof body?.caller_name === 'string' ? body.caller_name : undefined;

    if ((!callerName || callerName === 'Caller') && callerId) {
      const contact = getContactByExtension(callerId);
      callerName = contact ? contact.name : `Extension ${callerId}`;
    }

    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { statusCode: 400, body: { error: 'Missing or invalid "text" in request body.' } };
    }

    if (rawText.length > MAX_COMMAND_TEXT_LENGTH) {
      return {
        statusCode: 400,
        body: { error: `Command text exceeds maximum length of ${MAX_COMMAND_TEXT_LENGTH} characters.` },
      };
    }

    const text = rawText.trim();

    // STAGE 1: Deterministic Fast-Path Evaluation (< 5 ms)
    const fpResult = this.fastPath.match(text);
    if (fpResult.matched && fpResult.domain && fpResult.entity_id && fpResult.service) {
      const perm = this.permissions.validate(fpResult.domain, fpResult.entity_id);
      if (!perm.allowed) {
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-rejected',
            latency_ms: Date.now() - startTime,
            speech: `I cannot execute that command: ${perm.reason}`,
            success: false,
          },
        };
      }

      if (perm.requires_confirmation || fpResult.requires_confirmation) {
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-confirmation-required',
            latency_ms: Date.now() - startTime,
            speech: `Are you sure you want to perform that action on ${fpResult.entity_id}?`,
            requires_confirmation: true,
            success: false,
            action: fpResult,
          },
        };
      }

      // 0B. Adhan & Prayer Times
      if (fpResult.intent === 'adhan_query') {
        const prayerArg = typeof fpResult.data?.prayer === 'string' ? fpResult.data.prayer : undefined;
        const speech = this.adhanManager.formatPrayerQuerySpeech(prayerArg);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-adhan-query',
            latency_ms: Date.now() - startTime,
            speech,
            success: true,
            adhan: this.adhanManager.getSchedule(),
          },
        };
      }

      if (fpResult.intent === 'adhan_play') {
        const nextKey = this.adhanManager.getSchedule().nextPrayer.key;
        const adhanRes = await this.adhanManager.triggerAdhan(nextKey);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-adhan-play',
            latency_ms: Date.now() - startTime,
            speech: adhanRes.speech,
            success: adhanRes.success,
            adhan_action: adhanRes,
          },
        };
      }

      if (fpResult.intent === 'adhan_stop') {
        const stopRes = await this.adhanManager.stopAdhan();
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-adhan-stop',
            latency_ms: Date.now() - startTime,
            speech: stopRes.speech,
            success: stopRes.success,
          },
        };
      }

      // 0C. Siri-Style Time, Weather, Speakers, Reminders, Vision & Help
      if (fpResult.intent === 'siri_time_date') {
        const tz = this.adhanManager.getConfig().timezone || 'Asia/Dubai';
        const now = new Date();
        const isDate = fpResult.data?.mode === 'date';
        const formatted = isDate
          ? new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(now)
          : new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(now);
        const speech = isDate ? `Today is ${formatted}.` : `The time is ${formatted}.`;
        return {
          statusCode: 200,
          body: { path: 'fast-path-siri-time', latency_ms: Date.now() - startTime, speech, success: true },
        };
      }

      if (fpResult.intent === 'siri_weather') {
        const w = await this.brain.getWeather();
        if (w) {
          const speech = `It's currently ${w.tempC} degrees and ${w.condition} in ${w.location}, with a high of ${w.highC} and a low of ${w.lowC}.`;
          this.brain.pushDisplayCard({
            type: 'weather',
            title: `${w.location} Weather`,
            subtitle: `${w.tempC}°C · ${w.condition}`,
            speech,
            facts: [
              { label: 'Feels Like', value: `${w.feelsLikeC}°C` },
              { label: 'High / Low', value: `${w.highC}° / ${w.lowC}°C` },
              { label: 'Humidity', value: `${w.humidity}%` },
              { label: 'Wind', value: `${w.windKmh} km/h` },
            ],
          }, 30000);
          return {
            statusCode: 200,
            body: { path: 'fast-path-siri-weather', latency_ms: Date.now() - startTime, speech, success: true, weather: w },
          };
        }
        const weatherState = await this.haClient.getState('weather.home');
        let speech = 'Weather information is currently unavailable right now.';
        if (weatherState.success && weatherState.state) {
          const attrs = weatherState.attributes || {};
          const temp = attrs.temperature !== undefined ? `${attrs.temperature}${attrs.temperature_unit || '°C'}` : '';
          const hum = attrs.humidity !== undefined ? ` with ${attrs.humidity}% humidity` : '';
          const cond = weatherState.state.replace(/-/g, ' ');
          speech = `It is currently ${cond}${temp ? ` and ${temp}` : ''}${hum}.`;
        }
        return {
          statusCode: 200,
          body: { path: 'fast-path-siri-weather', latency_ms: Date.now() - startTime, speech, success: weatherState.success },
        };
      }

      if (fpResult.intent === 'speaker_control') {
        const action = fpResult.data?.action;
        if (action === 'volume' && typeof fpResult.data?.level === 'number') {
          const volRes = await this.adhanManager.setSpeakerVolume(fpResult.data.level, 'default');
          return {
            statusCode: 200,
            body: { path: 'fast-path-speaker-volume', latency_ms: Date.now() - startTime, speech: volRes.speech, success: volRes.success },
          };
        }
        const stopRes = await this.adhanManager.stopAdhan();
        return {
          statusCode: 200,
          body: { path: 'fast-path-speaker-stop', latency_ms: Date.now() - startTime, speech: stopRes.speech, success: stopRes.success },
        };
      }

      if (fpResult.intent === 'reminder_list') {
        const active = this.reminderStore.listActive();
        let speech = 'You have no active reminders.';
        if (active.length > 0) {
          const items = active.slice(0, 5).map((r) => {
            const mins = Math.max(1, Math.round((r.due_at - Date.now()) / 60000));
            return `${r.title} in ${mins} minute${mins === 1 ? '' : 's'}`;
          });
          speech = `You have ${active.length} active reminder${active.length === 1 ? '' : 's'}: ${items.join(', ')}.`;
        }
        return {
          statusCode: 200,
          body: { path: 'fast-path-reminder-list', latency_ms: Date.now() - startTime, speech, success: true, active },
        };
      }

      if (fpResult.intent === 'reminder_clear') {
        const active = this.reminderStore.listActive();
        for (const rem of active) {
          this.reminderStore.delete(rem.id);
        }
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-reminder-clear',
            latency_ms: Date.now() - startTime,
            speech: active.length > 0 ? `Cleared ${active.length} active reminder${active.length === 1 ? '' : 's'}.` : 'You had no active reminders.',
            success: true,
          },
        };
      }

      if (fpResult.intent === 'vision_control') {
        const action = fpResult.data?.action;
        if (action === 'enable' || action === 'disable') {
          const upd = await this.updateVisionConfig({ enabled: action === 'enable' });
          const ok = upd.statusCode === 200;
          return {
            statusCode: 200,
            body: {
              path: 'fast-path-vision',
              latency_ms: Date.now() - startTime,
              speech: ok ? `Intercom hand-sign unlock ${action === 'enable' ? 'enabled' : 'disabled'}.` : 'Intercom vision service is currently unreachable.',
              success: ok,
            },
          };
        }
        const st = await this.getVisionStatus();
        const cfg = (st.body.config || {}) as Record<string, unknown>;
        const pc = Array.isArray(cfg.passcode) ? cfg.passcode.join(' ') : 'configured';
        const speech = st.statusCode === 200
          ? `Intercom hand-sign unlock is ${cfg.enabled ? 'armed' : 'disabled'} with ${Array.isArray(cfg.passcode) ? cfg.passcode.length : 6} digits.`
          : 'Intercom vision service is unreachable.';
        return {
          statusCode: 200,
          body: { path: 'fast-path-vision', latency_ms: Date.now() - startTime, speech, success: st.statusCode === 200, passcode_preview: pc },
        };
      }

      if (fpResult.intent === 'siri_help') {
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-siri-help',
            latency_ms: Date.now() - startTime,
            speech: 'You can ask me to open front door or garage, control the TV or Jellyfin, check prayer times or play Adhan, check the weather or time, set reminders, broadcast to speakers, or call family extensions.',
            success: true,
          },
        };
      }

      // 0A. Cancel Scheduled Delayed Door Unlock
      if (fpResult.intent === 'intercom_cancel_delayed_unlock') {
        if (this.delayedDoorTimer) {
          clearTimeout(this.delayedDoorTimer);
          this.delayedDoorTimer = null;
          const lbl = this.delayedDoorLabel || 'the door';
          this.delayedDoorLabel = '';
          return {
            statusCode: 200,
            body: {
              path: 'fast-path-door-cancel',
              latency_ms: Date.now() - startTime,
              speech: `Cancelled the scheduled unlock for ${lbl}.`,
              success: true,
            },
          };
        }
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-door-cancel',
            latency_ms: Date.now() - startTime,
            speech: 'There is no scheduled door unlock running.',
            success: true,
          },
        };
      }

      // 0B. Delayed Intercom Door Relay Unlock (Max 4 minutes)
      if (fpResult.intent === 'intercom_delayed_unlock') {
        const target = typeof fpResult.data?.target === 'string' ? fpResult.data.target : 'door1';
        const label = typeof fpResult.data?.label === 'string' ? fpResult.data.label : 'the front door';
        const delaySeconds = Math.max(5, Math.min(240, Number(fpResult.data?.delaySeconds) || 60));
        const capped = Boolean(fpResult.data?.capped);

        if (this.delayedDoorTimer) {
          clearTimeout(this.delayedDoorTimer);
          this.delayedDoorTimer = null;
        }
        this.delayedDoorLabel = label;
        this.delayedDoorTimer = setTimeout(() => {
          this.delayedDoorTimer = null;
          this.delayedDoorLabel = '';
          void this.intercomManager.unlockDoor(target).then((res) => {
            void this.webOSManager.showToast(`🔓 Scheduled unlock: ${label}`).catch(() => undefined);
            void this.homeMonitor
              .notifyDiscord('🔓 Scheduled Door Unlock Executed', res.speech, 0x10b981, [
                { name: 'Target', value: label, inline: true },
                { name: 'Delay', value: `${delaySeconds}s`, inline: true },
              ])
              .catch(() => undefined);
          });
        }, delaySeconds * 1000);
        if (this.delayedDoorTimer.unref) this.delayedDoorTimer.unref();

        const timeDesc =
          delaySeconds >= 60
            ? `${Math.floor(delaySeconds / 60)} minute${delaySeconds >= 120 ? 's' : ''}${delaySeconds % 60 ? ` and ${delaySeconds % 60} seconds` : ''}`
            : `${delaySeconds} seconds`;
        const speech = capped
          ? `Maximum delay is 4 minutes. Opening ${label} in 4 minutes.`
          : `Okay, opening ${label} in ${timeDesc}. Say cancel door unlock to stop it.`;

        this.brain.pushDisplayCard(
          {
            type: 'timer',
            title: `⏳ Scheduled Unlock: ${label}`,
            subtitle: `Opens in ${timeDesc}`,
            speech,
          },
          delaySeconds * 1000
        );

        return {
          statusCode: 200,
          body: {
            path: 'fast-path-door-delayed',
            latency_ms: Date.now() - startTime,
            speech,
            success: true,
            delay_seconds: delaySeconds,
          },
        };
      }

      // 0C. Check Who Is At The Front Door (Snapshot -> Display + Discord)
      if (fpResult.intent === 'check_front_door') {
        let snapshotUrl = '';
        try {
          const snapRes = await fetch(`${this.config.visionUrl.replace(/\/+$/, '')}/snapshot`, {
            signal: AbortSignal.timeout(5000),
          });
          if (snapRes.ok) {
            const buf = Buffer.from(await snapRes.arrayBuffer());
            if (buf.length > 500) {
              const evtDir = path.join(this.config.dataDir, 'vision_events');
              if (!fs.existsSync(evtDir)) fs.mkdirSync(evtDir, { recursive: true });
              const filename = `evt_${Date.now()}.jpg`;
              fs.writeFileSync(path.join(evtDir, filename), buf);
              snapshotUrl = `/api/vision/events/${filename}`;
            }
          }
        } catch {
          // Vision camera may be offline
        }

        const speech = snapshotUrl
          ? 'Front door snapshot captured and sent to your display.'
          : 'I could not grab a live photo from the front door camera right now.';

        this.brain.pushDisplayCard(
          {
            type: 'answer',
            title: '📷 Front Door Check',
            subtitle: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
            speech,
            imageUrl: snapshotUrl || undefined,
          },
          45000
        );

        void this.homeMonitor
          .notifyDiscord('📷 Front Door Check Requested', speech, 0x38bdf8, [
            { name: 'Requested By', value: callerName || 'Office Satellite', inline: true },
          ])
          .catch(() => undefined);

        return {
          statusCode: 200,
          body: {
            path: 'fast-path-door-check',
            latency_ms: Date.now() - startTime,
            speech,
            success: Boolean(snapshotUrl),
            snapshotUrl,
          },
        };
      }

      // 0. Intercom Door Relay Unlock
      if (fpResult.intent === 'intercom_unlock_door') {
        const target = typeof fpResult.data?.target === 'string' ? fpResult.data.target : 'door1';
        const unlockRes = await this.intercomManager.unlockDoor(target);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-door-unlock',
            latency_ms: Date.now() - startTime,
            speech: unlockRes.speech,
            success: unlockRes.success,
            door_action: unlockRes,
          },
        };
      }

      // 1. Proactive Telephony Call & Message Delivery
      if (
        fpResult.intent === 'telephony_call_message' &&
        typeof fpResult.data?.recipient === 'string' &&
        typeof fpResult.data?.message === 'string'
      ) {
        const sender = callerName || this.config.primaryUserName;
        const callRes = await this.telephonyManager.dispatchCallMessage({
          recipientQuery: fpResult.data.recipient,
          message: fpResult.data.message,
          senderName: sender,
        });

        return {
          statusCode: 200,
          body: {
            path: 'fast-path-telephony-call',
            latency_ms: Date.now() - startTime,
            speech: callRes.speech,
            success: callRes.success,
            details: callRes,
          },
        };
      }

      // 2. TV State & "What's Playing on TV" Query
      if (fpResult.intent === 'tv_state_query') {
        const tvState = await this.webOSManager.getPlaybackState();
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-tv-state',
            latency_ms: Date.now() - startTime,
            speech: tvState.speech,
            success: tvState.success,
            tv_state: tvState,
          },
        };
      }

      // 3. Route TV Audio Output (Home Speakers vs TV Speakers)
      if (fpResult.intent === 'tv_sound_output' && typeof fpResult.data?.sound_output === 'string') {
        const soundRes = await this.webOSManager.selectSoundOutput(fpResult.data.sound_output);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-tv-sound',
            latency_ms: Date.now() - startTime,
            speech: soundRes.speech,
            success: soundRes.success,
          },
        };
      }

      // 4. Native Timer / Reminder
      if (
        fpResult.intent === 'set_reminder' &&
        typeof fpResult.data?.title === 'string' &&
        typeof fpResult.data?.duration_minutes === 'number'
      ) {
        const source = callerId ? 'phone_call' : 'web_cockpit';
        const createdBy = callerName ? `${callerName} (Ext ${callerId || 'unknown'})` : 'Web Cockpit';
        const targetPerson = callerName || this.config.primaryUserName;

        let reminder: Reminder;
        try {
          reminder = this.reminderStore.create(
            fpResult.data.title,
            fpResult.data.duration_minutes,
            ['tv', 'speaker', 'call', 'web'],
            source,
            createdBy,
            targetPerson
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : 'Unable to create reminder.';
          return {
            statusCode: 400,
            body: {
              path: 'fast-path-rejected',
              latency_ms: Date.now() - startTime,
              speech: message,
              success: false,
            },
          };
        }

        if (/\btimer\b/i.test(text)) {
          const sec = Math.max(1, Math.round(fpResult.data.duration_minutes * 60));
          const timer = this.brain.createTimer(fpResult.data.title || 'Timer', sec);
          this.brain.pushDisplayCard(
            { type: 'timer', title: `Timer: ${timer.label}`, speech: fpResult.confirmation_speech || `Timer set for ${timer.label}.` },
            15000
          );
        }

        try {
          await this.haClient.callService('timer', 'start', 'timer.neptune_timer', {
            duration: typeof fpResult.data.ha_duration === 'number' ? fpResult.data.ha_duration : 60,
          });
        } catch {
          // Soft fallback when HA native timer entity is not defined
        }

        return {
          statusCode: 200,
          body: {
            path: 'fast-path-reminder',
            latency_ms: Date.now() - startTime,
            speech: fpResult.confirmation_speech,
            success: true,
            reminder,
          },
        };
      }

      // 5. Whole-House Speaker Broadcast (uses natural Piper Ryan voice on House Speakers!)
      if (fpResult.intent === 'whole_house_broadcast' && typeof fpResult.data?.message === 'string') {
        const spokenOk = await this.speakOnHouseSpeakers(fpResult.data.message);
        const haRes = spokenOk
          ? { success: true }
          : await this.haClient.callService('tts', 'speak', 'tts.google_translate_en_com', {
              media_player_entity_id: this.config.speakerEntity,
              message: fpResult.data.message,
            });
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-broadcast',
            latency_ms: Date.now() - startTime,
            speech: haRes.success
              ? `Announced on house speakers: "${fpResult.data.message}".`
              : fpResult.confirmation_speech,
            success: haRes.success,
          },
        };
      }

      // 6. TV Entertainment Media Playback (Jellyfin -> TV)
      if (fpResult.intent === 'tv_media' && typeof fpResult.data?.media_title === 'string') {
        const tvRes = await this.webOSManager.playMediaOnTV(fpResult.data.media_title);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-entertainment',
            latency_ms: Date.now() - startTime,
            speech: tvRes.speech,
            success: tvRes.success,
            details: tvRes.details,
          },
        };
      }

      // 7. TV App Launching & Source Selection
      if (fpResult.intent === 'tv_app' && typeof fpResult.data?.source === 'string') {
        const tvRes = await this.webOSManager.launchAppOrSource(fpResult.data.source);
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-app',
            latency_ms: Date.now() - startTime,
            speech: tvRes.speech,
            success: tvRes.success,
          },
        };
      }

      // 8. TV Volume Up / Down Step
      if (fpResult.intent === 'media_volume_step') {
        const tvRes =
          fpResult.service === 'volume_up' ? await this.webOSManager.volumeUp() : await this.webOSManager.volumeDown();
        return {
          statusCode: 200,
          body: {
            path: 'fast-path-volume',
            latency_ms: Date.now() - startTime,
            speech: tvRes.speech,
            success: tvRes.success,
          },
        };
      }

      // Execute directly to Home Assistant
      const haRes = await this.haClient.callService(
        fpResult.domain,
        fpResult.service,
        fpResult.entity_id,
        (fpResult.data as Record<string, unknown>) || {}
      );
      return {
        statusCode: 200,
        body: {
          path: 'fast-path',
          latency_ms: Date.now() - startTime,
          speech: fpResult.confirmation_speech,
          success: haRes.success,
          details: haRes.message,
        },
      };
    }

    // STAGE 1.5: NeptuneBrain (Memory, Lists, Timers, Routines, Weather, Live Web + Image Search)
    const brainResult = await this.handleBrainIntent(text);
    if (brainResult) {
      return {
        statusCode: 200,
        body: {
          ...brainResult,
          latency_ms: Date.now() - startTime,
        },
      };
    }

    // STAGE 2: Optional LLM Fallback (only when explicitly enabled or mocked in tests)
    if (process.env.ENABLE_OLLAMA === 'true' || this.hasInjectedOllama) {
      const llmRes = await this.ollamaAgent.evaluate(text, TOOL_SCHEMAS);
      if (llmRes.type === 'tool' && llmRes.tool_calls) {
        const executedTools: Array<Record<string, unknown>> = [];
        let requiresConfirmation = false;

        for (const call of llmRes.tool_calls) {
          const fnName = call.function?.name;
          const args = (call.function?.arguments || {}) as Record<string, unknown>;

          if (fnName === 'broadcast_announcement' && typeof args.message === 'string') {
            const perm = this.permissions.validate('tts', 'tts.google_translate_en_com');
            if (!perm.allowed) {
              executedTools.push({ tool: fnName, success: false, reason: perm.reason });
              continue;
            }
            const haRes = await this.haClient.callService('tts', 'speak', 'tts.google_translate_en_com', {
              media_player_entity_id: this.config.speakerEntity,
              message: args.message,
            });
            executedTools.push({
              tool: fnName,
              success: haRes.success,
              speech: `Broadcasting to whole house: "${args.message}".`,
            });
            continue;
          }

          if (fnName === 'telephony_call' && typeof args.recipient === 'string' && typeof args.message === 'string') {
            const perm = this.permissions.validate('asterisk', 'asterisk.pbx');
            if (!perm.allowed) {
              executedTools.push({ tool: fnName, success: false, reason: perm.reason });
              continue;
            }
            const callRes = await this.telephonyManager.dispatchCallMessage({
              recipientQuery: args.recipient,
              message: args.message,
              senderName: callerName || this.config.primaryUserName,
            });
            executedTools.push({ tool: fnName, success: callRes.success, speech: callRes.speech });
            continue;
          }

          if (fnName === 'unlock_door') {
            const target = typeof args.target === 'string' ? args.target : 'door1';
            const unlockRes = await this.intercomManager.unlockDoor(target);
            executedTools.push({ tool: fnName, success: unlockRes.success, speech: unlockRes.speech });
            continue;
          }

          let domain = 'light';
          let service = 'turn_on';
          let entity_id = typeof args.entity_id === 'string' ? args.entity_id : 'unknown';
          let serviceData: Record<string, unknown> = {};

          if (fnName === 'ha_set_state') {
            domain = typeof args.domain === 'string' ? args.domain : 'light';
            service = args.state === 'on' ? 'turn_on' : args.state === 'off' ? 'turn_off' : 'toggle';
          } else if (fnName === 'ha_set_climate') {
            domain = 'climate';
            service = args.temperature !== undefined ? 'set_temperature' : 'set_hvac_mode';
            if (typeof args.temperature === 'number' && Number.isFinite(args.temperature)) {
              serviceData.temperature = args.temperature;
            }
            if (typeof args.hvac_mode === 'string') {
              serviceData.hvac_mode = args.hvac_mode;
            }
          } else if (fnName === 'media_control') {
            domain = 'media_player';
            const rawTarget = typeof args.target_player === 'string' ? args.target_player.trim() : '';
            const targetLower = rawTarget.toLowerCase();
            if (!rawTarget || targetLower === 'tv' || targetLower === 'living_room_tv') {
              entity_id = this.config.tvEntity;
            } else if (targetLower === 'speaker' || targetLower === 'living_room_speaker') {
              entity_id = this.config.speakerEntity;
            } else {
              entity_id = rawTarget;
            }
            const actionStr = typeof args.action === 'string' ? args.action : 'play';
            if (actionStr === 'volume_up' || actionStr === 'volume_down') {
              service = actionStr;
            } else if (actionStr === 'set_volume') {
              service = 'volume_set';
              if (typeof args.volume_level === 'number' && Number.isFinite(args.volume_level)) {
                const normalized = args.volume_level > 1 ? args.volume_level / 100 : args.volume_level;
                serviceData.volume_level = Math.max(0, Math.min(1, normalized));
              }
            } else if (actionStr === 'select_source' && typeof args.source === 'string') {
              service = 'select_source';
              serviceData.source = this.webOSManager.normalizeSourceName(args.source);
            } else if (actionStr === 'play') {
              service = 'media_play';
            } else if (actionStr === 'pause') {
              service = 'media_pause';
            } else if (actionStr === 'stop') {
              service = 'media_stop';
            } else if (actionStr === 'next') {
              service = 'media_next_track';
            } else if (actionStr === 'previous') {
              service = 'media_previous_track';
            } else {
              service = 'media_play_pause';
            }
          } else {
            executedTools.push({ tool: String(fnName), success: false, reason: 'Unknown tool name.' });
            continue;
          }

          const perm = this.permissions.validate(domain, entity_id);
          if (perm.requires_confirmation) {
            requiresConfirmation = true;
            executedTools.push({
              tool: fnName,
              entity_id,
              success: false,
              requires_confirmation: true,
              reason: perm.reason,
            });
          } else if (perm.allowed) {
            const haRes = await this.haClient.callService(domain, service, entity_id, serviceData);
            executedTools.push({ tool: fnName, entity_id, success: haRes.success });
          } else {
            executedTools.push({ tool: fnName, entity_id, success: false, reason: perm.reason });
          }
        }

        return {
          statusCode: 200,
          body: {
            path: 'llm-tool-call',
            latency_ms: Date.now() - startTime,
            speech: requiresConfirmation
              ? 'Confirmation is required before executing a sensitive device action.'
              : 'Command processed.',
            requires_confirmation: requiresConfirmation || undefined,
            executed_tools: executedTools,
          },
        };
      }

      const speech = llmRes.content || 'I processed your request.';
      this.brain.pushDisplayCard(
        {
          type: 'answer',
          title: text.length > 64 ? `${text.slice(0, 61)}...` : text,
          subtitle: `Neptune AI (${this.config.llmModel})`,
          speech,
        },
        30000
      );
      return {
        statusCode: 200,
        body: {
          path: 'llm-conversational',
          latency_ms: Date.now() - startTime,
          speech,
        },
      };
    }

    // STAGE 2 (Default): Instant Siri-Style Smart Fallback (< 5 ms, zero LLM memory)
    return this.handleSmartFallback(text, startTime);
  }

  private async handleSmartFallback(
    text: string,
    startTime: number
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const clean = text.toLowerCase().replace(/[.,!?;:]/g, '').trim();

    if (/\b(?:hello|hi|hey|salam|good\s+morning|good\s+evening|how\s+are\s+you)\b/.test(clean)) {
      return {
        statusCode: 200,
        body: {
          path: 'siri-fallback-greeting',
          latency_ms: Date.now() - startTime,
          speech: `Hello! Ready to help. Ask me to open doors, control your TV, check prayer times or weather, set reminders, or call an extension.`,
          success: true,
        },
      };
    }

    if (/\b(?:thank|thanks|thank\s+you)\b/.test(clean)) {
      return {
        statusCode: 200,
        body: { path: 'siri-fallback-thanks', latency_ms: Date.now() - startTime, speech: "You're welcome.", success: true },
      };
    }

    if (/\b(?:prayer|prayers|adhan|azan|salah|salat)\b/.test(clean)) {
      return {
        statusCode: 200,
        body: {
          path: 'siri-fallback-adhan',
          latency_ms: Date.now() - startTime,
          speech: this.adhanManager.formatPrayerQuerySpeech(),
          success: true,
        },
      };
    }

    if (/\b(?:weather|temperature|hot|cold|forecast)\b/.test(clean)) {
      const ws = await this.haClient.getState('weather.home');
      const speech =
        ws.success && ws.state
          ? `It is ${ws.state.replace(/-/g, ' ')}${ws.attributes?.temperature !== undefined ? ` at ${ws.attributes.temperature}${ws.attributes.temperature_unit || '°C'}` : ''}.`
          : 'I could not reach Home Assistant weather right now.';
      return {
        statusCode: 200,
        body: { path: 'siri-fallback-weather', latency_ms: Date.now() - startTime, speech, success: ws.success },
      };
    }

    if (/\b(?:time|clock)\b/.test(clean)) {
      const tz = this.adhanManager.getConfig().timezone || 'Asia/Dubai';
      const nowStr = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date());
      return {
        statusCode: 200,
        body: { path: 'siri-fallback-time', latency_ms: Date.now() - startTime, speech: `It is ${nowStr}.`, success: true },
      };
    }

    if (/\b(?:garage)\b/.test(clean) && /\b(?:open|unlock)\b/.test(clean)) {
      const res = await this.intercomManager.unlockDoor('door2');
      return { statusCode: 200, body: { path: 'siri-fallback-door', latency_ms: Date.now() - startTime, speech: res.speech, success: res.success } };
    }

    if (/\b(?:front\s+door|door)\b/.test(clean) && /\b(?:open|unlock)\b/.test(clean)) {
      const res = await this.intercomManager.unlockDoor('door1');
      return { statusCode: 200, body: { path: 'siri-fallback-door', latency_ms: Date.now() - startTime, speech: res.speech, success: res.success } };
    }

    return {
      statusCode: 200,
      body: {
        path: 'siri-fallback-unknown',
        latency_ms: Date.now() - startTime,
        speech: `I heard "${text}", but I'm not sure how to do that yet. Try "open front door", "open garage", "turn on TV", "next prayer", "what's the weather", or "remind me in 10 minutes".`,
        success: false,
      },
    };
  }
}

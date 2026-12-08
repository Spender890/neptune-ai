import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';

export type SatelliteWakeMode = 'button' | 'clap' | 'vad';

export interface SatelliteConfig {
  id: string;
  name: string;
  room: string;
  volume: number; // 0.0 - 1.0
  muted: boolean;
  outputMode: 'house_speakers' | 'satellite';
  wakeMode: SatelliteWakeMode;
  followup: boolean;
  ledPin: 99 | 48 | 38 | 0; // 99 = Auto Both (48+38), 48 = v1.0, 38 = v1.1, 0 = Off
}

export interface SatelliteState extends SatelliteConfig {
  ip: string;
  rssi: number;
  firmware: string;
  uptimeSec: number;
  noiseFloor: number;
  micPeak: number;
  micChannel: string;
  lastSeen: string;
  online: boolean;
  liveCallActive: boolean;
  lastTranscript?: string;
  lastReply?: string;
  queuedCount: number;
}

export interface SatelliteAudioJob {
  id: string;
  kind: 'broadcast' | 'alert' | 'adhan' | 'timer' | 'chime' | 'intercom';
  text: string;
  wav: Buffer;
  createdAt: number;
  expiresAt: number;
}

export interface RoomIntercomReply {
  id: string;
  satId: string;
  room: string;
  createdAt: string;
  wav: Buffer;
}

const ONLINE_TIMEOUT_MS = 35_000;
const JOB_TTL_MS = 90_000;
const MAX_QUEUE_PER_SAT = 5;
const LIVE_CALL_VIEWER_TIMEOUT_MS = 12_000; // Auto-end live call if browser tab closes

export class SatelliteManager {
  private readonly dataFile: string;
  private readonly events = new EventEmitter();
  private configs: Map<string, SatelliteConfig> = new Map();
  private runtime: Map<
    string,
    {
      ip: string;
      rssi: number;
      firmware: string;
      uptimeSec: number;
      noiseFloor: number;
      micPeak: number;
      micChannel: string;
      lastSeenMs: number;
      lastTranscript?: string;
      lastReply?: string;
    }
  > = new Map();
  private queues: Map<string, SatelliteAudioJob[]> = new Map();
  private pendingActions: Map<string, 'listen' | 'wake_ai' | 'chime'> = new Map();
  private liveCallTargets: Map<string, number> = new Map(); // satId -> lastViewerActivityMs
  private liveChunks: Array<{ seq: number; satId: string; room: string; wav: Buffer; createdAt: number }> = [];
  private liveChunkSeq = 0;
  private intercomClips: Map<string, { wav: Buffer; createdAt: number }> = new Map();
  private latestRoomReply: RoomIntercomReply | null = null;

  constructor(dataDir: string = process.env.DATA_DIR || '/app/data') {
    this.dataFile = path.join(dataDir, 'satellites.json');
    this.events.setMaxListeners(100);
    this.loadConfigs();
  }

  private normalizeWakeMode(val: unknown): SatelliteWakeMode {
    if (val === 'clap' || val === 'vad') return val;
    return 'button';
  }

  private normalizeLedPin(val: unknown): 99 | 48 | 38 | 0 {
    if (val === 48 || val === '48') return 48;
    if (val === 38 || val === '38') return 38;
    if (val === 0 || val === '0') return 0;
    return 99;
  }

  private loadConfigs(): void {
    try {
      if (fs.existsSync(this.dataFile)) {
        const raw = JSON.parse(fs.readFileSync(this.dataFile, 'utf-8'));
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (item && typeof item.id === 'string' && item.id.trim()) {
              this.configs.set(item.id, {
                id: item.id,
                name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id,
                room: typeof item.room === 'string' && item.room.trim() ? item.room.trim() : 'Living Room',
                volume: typeof item.volume === 'number' ? Math.max(0, Math.min(1, item.volume)) : 0.75,
                muted: Boolean(item.muted),
                outputMode: item.outputMode === 'house_speakers' ? 'house_speakers' : 'satellite',
                wakeMode: this.normalizeWakeMode(item.wakeMode),
                followup: item.followup !== undefined ? Boolean(item.followup) : true,
                ledPin: this.normalizeLedPin(item.ledPin),
              });
            }
          }
        }
      }
    } catch {
      // Ignore corrupt file on boot
    }
  }

  private saveConfigs(): void {
    try {
      const dir = path.dirname(this.dataFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = `${this.dataFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Array.from(this.configs.values()), null, 2), 'utf-8');
      fs.renameSync(tmp, this.dataFile);
    } catch {
      // Ignore write error in read-only test env
    }
  }

  private notifySatellite(id: string): void {
    if (id === 'all') {
      for (const satId of this.configs.keys()) {
        this.events.emit(`sat:${satId}`);
      }
    } else {
      this.events.emit(`sat:${id}`);
    }
  }

  public waitForSatelliteWork(id: string, timeoutMs: number): Promise<void> {
    if (this.hasPendingWork(id) || timeoutMs <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const evt = `sat:${id}`;
      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.events.removeListener(evt, onWake);
        resolve();
      }, timeoutMs);
      this.events.once(evt, onWake);
    });
  }

  public waitForLiveChunk(afterSeq: number, timeoutMs: number): Promise<void> {
    if (this.liveChunks.some((c) => c.seq > afterSeq) || timeoutMs <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const onChunk = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.events.removeListener('live_chunk', onChunk);
        resolve();
      }, timeoutMs);
      this.events.once('live_chunk', onChunk);
    });
  }

  public hasPendingWork(id: string): boolean {
    this.pruneQueue(id);
    if (this.isLiveCallActive(id)) return true;
    if (this.pendingActions.has(id)) return true;
    const q = this.queues.get(id);
    return Boolean(q && q.length > 0);
  }

  public heartbeat(input: {
    id: string;
    name?: string;
    room?: string;
    ip?: string;
    rssi?: number;
    firmware?: string;
    uptimeSec?: number;
    noiseFloor?: number;
    micPeak?: number;
    micChannel?: string;
    muted?: boolean;
  }): SatelliteState {
    const cleanId = String(input.id || 'esp32-satellite').trim().slice(0, 64) || 'esp32-satellite';
    let cfg = this.configs.get(cleanId);
    if (!cfg) {
      cfg = {
        id: cleanId,
        name: (input.name || cleanId).trim().slice(0, 48),
        room: (input.room || 'Living Room').trim().slice(0, 48),
        volume: 0.75,
        muted: false,
        outputMode: 'satellite',
        wakeMode: 'button',
        followup: true,
        ledPin: 99,
      };
      this.configs.set(cleanId, cfg);
      this.saveConfigs();
    } else if (typeof input.muted === 'boolean' && input.muted !== cfg.muted) {
      // Allow local double-tap mute button on ESP32 to sync back to Cockpit
      cfg.muted = input.muted;
      this.saveConfigs();
    }

    const prev = this.runtime.get(cleanId);
    this.runtime.set(cleanId, {
      ip: input.ip || prev?.ip || 'unknown',
      rssi: typeof input.rssi === 'number' && Number.isFinite(input.rssi) ? input.rssi : prev?.rssi ?? 0,
      firmware: input.firmware || prev?.firmware || '1.0',
      uptimeSec: typeof input.uptimeSec === 'number' && Number.isFinite(input.uptimeSec) ? input.uptimeSec : prev?.uptimeSec ?? 0,
      noiseFloor: typeof input.noiseFloor === 'number' && Number.isFinite(input.noiseFloor) ? input.noiseFloor : prev?.noiseFloor ?? 0,
      micPeak: typeof input.micPeak === 'number' && Number.isFinite(input.micPeak) ? input.micPeak : prev?.micPeak ?? 0,
      micChannel: typeof input.micChannel === 'string' && input.micChannel.trim() ? input.micChannel.trim().slice(0, 8) : prev?.micChannel ?? 'auto',
      lastSeenMs: Date.now(),
      lastTranscript: prev?.lastTranscript,
      lastReply: prev?.lastReply,
    });

    return this.getSatellite(cleanId)!;
  }

  public recordInteraction(id: string, transcript: string, reply: string, ip?: string): void {
    const cleanId = String(id || 'esp32-satellite').trim().slice(0, 64) || 'esp32-satellite';
    this.heartbeat({ id: cleanId, ip });
    const rt = this.runtime.get(cleanId);
    if (rt) {
      rt.lastTranscript = transcript;
      rt.lastReply = reply;
    }
  }

  public updateConfig(
    id: string,
    patch: Partial<Pick<SatelliteConfig, 'name' | 'room' | 'volume' | 'muted' | 'outputMode' | 'wakeMode' | 'followup' | 'ledPin'>>
  ): SatelliteState | null {
    const cfg = this.configs.get(id);
    if (!cfg) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) {
      cfg.name = patch.name.trim().slice(0, 48);
    }
    if (typeof patch.room === 'string' && patch.room.trim()) {
      cfg.room = patch.room.trim().slice(0, 48);
    }
    if (typeof patch.volume === 'number' && Number.isFinite(patch.volume)) {
      cfg.volume = Math.max(0, Math.min(1, patch.volume));
    }
    if (typeof patch.muted === 'boolean') {
      cfg.muted = patch.muted;
    }
    if (patch.outputMode === 'house_speakers' || patch.outputMode === 'satellite') {
      cfg.outputMode = patch.outputMode;
    }
    if (patch.wakeMode !== undefined) {
      cfg.wakeMode = this.normalizeWakeMode(patch.wakeMode);
    }
    if (typeof patch.followup === 'boolean') {
      cfg.followup = patch.followup;
    }
    if (patch.ledPin !== undefined) {
      cfg.ledPin = this.normalizeLedPin(patch.ledPin);
    }
    this.saveConfigs();
    this.notifySatellite(id);
    return this.getSatellite(id);
  }

  public deleteSatellite(id: string): boolean {
    const existed = this.configs.delete(id);
    this.runtime.delete(id);
    this.queues.delete(id);
    this.pendingActions.delete(id);
    this.liveCallTargets.delete(id);
    if (existed) this.saveConfigs();
    return existed;
  }

  public getSatellite(id: string): SatelliteState | null {
    const cfg = this.configs.get(id);
    if (!cfg) return null;
    const rt = this.runtime.get(id);
    const now = Date.now();
    this.pruneQueue(id, now);
    const q = this.queues.get(id) || [];
    const lastSeenMs = rt?.lastSeenMs || 0;
    return {
      ...cfg,
      ip: rt?.ip || 'unknown',
      rssi: rt?.rssi ?? 0,
      firmware: rt?.firmware || '1.0',
      uptimeSec: rt?.uptimeSec ?? 0,
      noiseFloor: rt?.noiseFloor ?? 0,
      micPeak: rt?.micPeak ?? 0,
      micChannel: rt?.micChannel || 'auto',
      lastSeen: lastSeenMs ? new Date(lastSeenMs).toISOString() : '',
      online: lastSeenMs > 0 && now - lastSeenMs < ONLINE_TIMEOUT_MS,
      liveCallActive: this.isLiveCallActive(id),
      lastTranscript: rt?.lastTranscript,
      lastReply: rt?.lastReply,
      queuedCount: q.length,
    };
  }

  public listSatellites(): SatelliteState[] {
    const all: SatelliteState[] = [];
    for (const id of this.configs.keys()) {
      const s = this.getSatellite(id);
      if (s) all.push(s);
    }
    return all.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  private pruneQueue(id: string, now: number = Date.now()): void {
    const q = this.queues.get(id);
    if (!q || q.length === 0) return;
    const valid = q.filter((j) => j.expiresAt > now);
    if (valid.length === 0) {
      this.queues.delete(id);
    } else {
      this.queues.set(id, valid);
    }
  }

  public enqueueAudio(
    wav: Buffer,
    text: string,
    kind: SatelliteAudioJob['kind'] = 'broadcast',
    targetId: string = 'all'
  ): { queuedFor: string[]; skippedMuted: string[] } {
    const now = Date.now();
    const targets: string[] =
      targetId === 'all'
        ? Array.from(this.configs.keys())
        : this.configs.has(targetId)
          ? [targetId]
          : [];

    const queuedFor: string[] = [];
    const skippedMuted: string[] = [];

    for (const id of targets) {
      const cfg = this.configs.get(id);
      if (!cfg) continue;
      if (cfg.muted && kind !== 'alert' && kind !== 'intercom') {
        skippedMuted.push(id);
        continue;
      }
      this.pruneQueue(id, now);
      const q = this.queues.get(id) || [];
      if (q.length >= MAX_QUEUE_PER_SAT) {
        q.shift();
      }
      q.push({
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        kind,
        text,
        wav,
        createdAt: now,
        expiresAt: now + JOB_TTL_MS,
      });
      this.queues.set(id, q);
      queuedFor.push(id);
      this.notifySatellite(id);
    }

    return { queuedFor, skippedMuted };
  }

  public popNextJob(id: string): SatelliteAudioJob | null {
    this.pruneQueue(id);
    const q = this.queues.get(id);
    if (!q || q.length === 0) return null;
    const job = q.shift() || null;
    if (q.length === 0) this.queues.delete(id);
    return job;
  }

  // --- Remote Actions (Intercom Listen, Remote AI Wake, Locate Chime) ---
  public requestAction(id: string, action: 'listen' | 'wake_ai' | 'chime'): boolean {
    if (id === 'all') {
      for (const satId of this.configs.keys()) {
        this.pendingActions.set(satId, action);
        this.notifySatellite(satId);
      }
      return this.configs.size > 0;
    }
    if (!this.configs.has(id)) return false;
    this.pendingActions.set(id, action);
    this.notifySatellite(id);
    return true;
  }

  public requestListen(id: string): boolean {
    return this.requestAction(id, 'listen');
  }

  public consumeAction(id: string): 'listen' | 'wake_ai' | 'chime' | null {
    const act = this.pendingActions.get(id) || null;
    if (act) this.pendingActions.delete(id);
    return act;
  }

  // --- Live Real-Time Call Mode (with Viewer Watchdog Auto-Expiry) ---
  public setLiveCall(id: string, active: boolean): boolean {
    const now = Date.now();
    if (id === 'all') {
      if (active) {
        for (const satId of this.configs.keys()) {
          this.liveCallTargets.set(satId, now);
          this.notifySatellite(satId);
        }
      } else {
        this.liveCallTargets.clear();
      }
      return this.configs.size > 0 || !active;
    }
    if (active) {
      if (!this.configs.has(id)) return false;
      this.liveCallTargets.set(id, now);
      this.notifySatellite(id);
    } else {
      this.liveCallTargets.delete(id);
    }
    return true;
  }

  public touchLiveCallViewers(): void {
    const now = Date.now();
    for (const satId of Array.from(this.liveCallTargets.keys())) {
      this.liveCallTargets.set(satId, now);
    }
  }

  public isLiveCallActive(id: string): boolean {
    const lastViewerMs = this.liveCallTargets.get(id);
    if (!lastViewerMs) return false;
    if (Date.now() - lastViewerMs > LIVE_CALL_VIEWER_TIMEOUT_MS) {
      this.liveCallTargets.delete(id);
      return false;
    }
    return true;
  }

  public pushLiveChunk(satId: string, room: string, wav: Buffer): number {
    this.liveChunkSeq += 1;
    const resolvedRoom = this.configs.get(satId)?.room || room || 'Living Room';
    this.liveChunks.push({
      seq: this.liveChunkSeq,
      satId,
      room: resolvedRoom,
      wav,
      createdAt: Date.now(),
    });
    if (this.liveChunks.length > 16) {
      this.liveChunks.shift();
    }
    this.events.emit('live_chunk');
    return this.liveChunkSeq;
  }

  public getNextLiveChunk(afterSeq: number): { seq: number; satId: string; room: string; wav: Buffer } | null {
    this.touchLiveCallViewers();
    const found = this.liveChunks.find((c) => c.seq > afterSeq);
    return found || null;
  }

  public getLatestLiveSeq(): number {
    return this.liveChunkSeq;
  }

  public saveIntercomClip(wav: Buffer): string {
    const now = Date.now();
    for (const [k, v] of this.intercomClips.entries()) {
      if (now - v.createdAt > 300_000) this.intercomClips.delete(k);
    }
    const id = `clip-${now}-${Math.random().toString(36).slice(2, 7)}`;
    this.intercomClips.set(id, { wav, createdAt: now });
    return id;
  }

  public getIntercomClip(id: string): Buffer | null {
    return this.intercomClips.get(id)?.wav || null;
  }

  public storeRoomReply(satId: string, room: string, wav: Buffer): RoomIntercomReply {
    const resolvedRoom = this.configs.get(satId)?.room || room || 'Living Room';
    const reply: RoomIntercomReply = {
      id: `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      satId,
      room: resolvedRoom,
      createdAt: new Date().toISOString(),
      wav,
    };
    this.latestRoomReply = reply;
    return reply;
  }

  public getLatestRoomReplyMeta(): Omit<RoomIntercomReply, 'wav'> | null {
    if (!this.latestRoomReply) return null;
    const { id, satId, room, createdAt } = this.latestRoomReply;
    return { id, satId, room, createdAt };
  }

  public getRoomReplyWav(id: string): Buffer | null {
    if (!this.latestRoomReply || this.latestRoomReply.id !== id) return null;
    return this.latestRoomReply.wav;
  }
}

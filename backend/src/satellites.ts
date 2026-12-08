import * as fs from 'fs';
import * as path from 'path';

export interface SatelliteConfig {
  id: string;
  name: string;
  room: string;
  volume: number; // 0.0 - 1.0
  muted: boolean;
  outputMode: 'house_speakers' | 'satellite';
}

export interface SatelliteState extends SatelliteConfig {
  ip: string;
  rssi: number;
  firmware: string;
  uptimeSec: number;
  lastSeen: string;
  online: boolean;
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

const ONLINE_TIMEOUT_MS = 30_000;
const JOB_TTL_MS = 90_000;
const MAX_QUEUE_PER_SAT = 5;

export class SatelliteManager {
  private readonly dataFile: string;
  private configs: Map<string, SatelliteConfig> = new Map();
  private runtime: Map<
    string,
    {
      ip: string;
      rssi: number;
      firmware: string;
      uptimeSec: number;
      lastSeenMs: number;
      lastTranscript?: string;
      lastReply?: string;
    }
  > = new Map();
  private queues: Map<string, SatelliteAudioJob[]> = new Map();
  private pendingListen: Set<string> = new Set();
  private liveCallTargets: Set<string> = new Set();
  private liveChunks: Array<{ seq: number; satId: string; room: string; wav: Buffer; createdAt: number }> = [];
  private liveChunkSeq = 0;
  private intercomClips: Map<string, { wav: Buffer; createdAt: number }> = new Map();
  private latestRoomReply: RoomIntercomReply | null = null;

  constructor(dataDir: string = process.env.DATA_DIR || '/app/data') {
    this.dataFile = path.join(dataDir, 'satellites.json');
    this.loadConfigs();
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
      fs.writeFileSync(this.dataFile, JSON.stringify(Array.from(this.configs.values()), null, 2), 'utf-8');
    } catch {
      // Ignore write error in read-only test env
    }
  }

  public heartbeat(input: {
    id: string;
    name?: string;
    room?: string;
    ip?: string;
    rssi?: number;
    firmware?: string;
    uptimeSec?: number;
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
      };
      this.configs.set(cleanId, cfg);
      this.saveConfigs();
    }

    const prev = this.runtime.get(cleanId);
    this.runtime.set(cleanId, {
      ip: input.ip || prev?.ip || 'unknown',
      rssi: typeof input.rssi === 'number' && Number.isFinite(input.rssi) ? input.rssi : prev?.rssi ?? 0,
      firmware: input.firmware || prev?.firmware || '1.0',
      uptimeSec: typeof input.uptimeSec === 'number' && Number.isFinite(input.uptimeSec) ? input.uptimeSec : prev?.uptimeSec ?? 0,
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
    patch: Partial<Pick<SatelliteConfig, 'name' | 'room' | 'volume' | 'muted' | 'outputMode'>>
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
    this.saveConfigs();
    return this.getSatellite(id);
  }

  public deleteSatellite(id: string): boolean {
    const existed = this.configs.delete(id);
    this.runtime.delete(id);
    this.queues.delete(id);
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
      lastSeen: lastSeenMs ? new Date(lastSeenMs).toISOString() : '',
      online: lastSeenMs > 0 && now - lastSeenMs < ONLINE_TIMEOUT_MS,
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
      if (cfg.muted && kind !== 'alert') {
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

  // --- Two-Way Room Intercom ---
  public requestListen(id: string): boolean {
    if (id === 'all') {
      for (const satId of this.configs.keys()) this.pendingListen.add(satId);
      return this.configs.size > 0;
    }
    if (!this.configs.has(id)) return false;
    this.pendingListen.add(id);
    return true;
  }

  public consumeListen(id: string): boolean {
    if (!this.pendingListen.has(id)) return false;
    this.pendingListen.delete(id);
    return true;
  }

  // --- Live Real-Time Call Mode (Continuous Chunked Streaming) ---
  public setLiveCall(id: string, active: boolean): boolean {
    if (id === 'all') {
      if (active) {
        for (const satId of this.configs.keys()) this.liveCallTargets.add(satId);
      } else {
        this.liveCallTargets.clear();
      }
      return this.configs.size > 0 || !active;
    }
    if (active) {
      if (!this.configs.has(id)) return false;
      this.liveCallTargets.add(id);
    } else {
      this.liveCallTargets.delete(id);
    }
    return true;
  }

  public isLiveCallActive(id: string): boolean {
    return this.liveCallTargets.has(id);
  }

  public pushLiveChunk(satId: string, room: string, wav: Buffer): number {
    this.liveChunkSeq += 1;
    this.liveChunks.push({
      seq: this.liveChunkSeq,
      satId,
      room: room || this.configs.get(satId)?.room || 'Living Room',
      wav,
      createdAt: Date.now(),
    });
    if (this.liveChunks.length > 12) {
      this.liveChunks.shift();
    }
    return this.liveChunkSeq;
  }

  public getNextLiveChunk(afterSeq: number): { seq: number; satId: string; room: string; wav: Buffer } | null {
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
    const reply: RoomIntercomReply = {
      id: `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      satId,
      room: room || this.configs.get(satId)?.room || 'Living Room',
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

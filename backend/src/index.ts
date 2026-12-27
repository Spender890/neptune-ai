import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import type { FastifyError, FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { NeptuneEngine } from './engine';
import { DiscordConciergeBot } from './discordBot';
import { convertToWav16k } from './speech';
import type { AdhanConfig } from './adhan';
import type { NodeCategory, ProbeType } from './monitor';

export { NeptuneEngine, TOOL_SCHEMAS, loadConfigFromEnv } from './engine';

/**
 * Constant-time API key verification supporting `X-API-Key` and `Authorization: Bearer <key>`.
 * When `expectedKey` is empty, API requests rely on the local network perimeter (Caddy/LAN).
 */
export function verifyApiKey(
  headers: Record<string, string | string[] | undefined>,
  expectedKey: string
): boolean {
  if (!expectedKey) {
    return true;
  }

  const rawApiKey = headers['x-api-key'];
  const rawAuth = headers['authorization'];
  let candidate = '';

  if (typeof rawApiKey === 'string' && rawApiKey.trim()) {
    candidate = rawApiKey.trim();
  } else if (typeof rawAuth === 'string' && rawAuth.startsWith('Bearer ')) {
    candidate = rawAuth.slice('Bearer '.length).trim();
  }

  if (!candidate) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedKey, 'utf-8');
  const candidateBuf = Buffer.from(candidate, 'utf-8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Registers all HTTP REST routes and optional API key enforcement on a Fastify instance.
 */
export function registerRoutes(fastify: FastifyInstance, engine: NeptuneEngine): void {
  if (engine.config.apiKey) {
    fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
      const requestPath = request.url.split('?')[0];
      if (
        requestPath === '/api/health' ||
        requestPath === '/api/door/quick-unlock' ||
        requestPath === '/api/intercom/ring' ||
        requestPath.startsWith('/api/adhan/audio/') ||
        requestPath.startsWith('/api/satellites/intercom/clip/')
      ) {
        return;
      }
      if (!verifyApiKey(request.headers as Record<string, string | string[] | undefined>, engine.config.apiKey)) {
        return reply.status(401).send({ error: 'Unauthorized: invalid or missing API key.' });
      }
    });
  }

  fastify.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    request.log.error(error);
    return reply.status(500).send({ error: 'Internal server error.' });
  });

  fastify.get('/api/health', async () => engine.getHealth());
  fastify.get('/api/status', async () => engine.getStatus());
  fastify.get('/api/contacts', async () => engine.getContacts());

  fastify.post(
    '/api/contacts',
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          extension: string;
          role?: string;
          aliases?: string[];
        };
      }>,
      reply: FastifyReply
    ) => {
      const res = engine.addContact(request.body || ({} as any));
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.delete(
    '/api/contacts/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const res = engine.deleteContact(request.params.id);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.get('/api/tv/state', async () => engine.getTVState());

  fastify.post(
    '/api/tv/power',
    async (request: FastifyRequest<{ Body: { action?: 'on' | 'off' | 'toggle' } }>, reply: FastifyReply) => {
      const res = await engine.setTVPower(request.body?.action || 'toggle');
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/tv/source',
    async (request: FastifyRequest<{ Body: { source: string } }>, reply: FastifyReply) => {
      const res = await engine.setTVSource(request.body?.source);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/tv/volume',
    async (
      request: FastifyRequest<{ Body: { action: 'up' | 'down' | 'mute' | 'set'; level?: number } }>,
      reply: FastifyReply
    ) => {
      const { action, level } = request.body || ({} as any);
      const res = await engine.setTVVolume(action || 'set', level);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/tv/app',
    async (request: FastifyRequest<{ Body: { app: string } }>, reply: FastifyReply) => {
      const res = await engine.launchTVApp(request.body?.app);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/tv/sound-output',
    async (request: FastifyRequest<{ Body: { sound_output: string } }>, reply: FastifyReply) => {
      const res = await engine.setTVSoundOutput(request.body?.sound_output);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  // Hikvision Intercom & Front Door
  fastify.get('/api/intercom/status', async () => engine.getIntercomStatus());

  fastify.post(
    '/api/intercom/ring',
    async (request: FastifyRequest<{ Body: { door?: string; source?: string } }>, reply: FastifyReply) => {
      const { door, source } = request.body || {};
      const res = await engine.handleDoorbellRing(door || 'door1', source);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/door/unlock',
    async (request: FastifyRequest<{ Body: { door?: string } }>, reply: FastifyReply) => {
      const target = request.body?.door || 'door1';
      const res = await engine.unlockDoor(target);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  // Apple Watch / iOS Shortcuts 1-tap quick unlock (support ?door=1, ?door=2, or ?door=all)
  fastify.get(
    '/api/door/quick-unlock',
    async (request: FastifyRequest<{ Querystring: { token?: string; door?: string } }>, reply: FastifyReply) => {
      const queryToken = String(request.query?.token || '');
      const doorParam = request.query?.door || 'door1';
      const expectedToken = String(engine.intercomManager.config.quickDoorToken || '');
      const tokenMatches =
        expectedToken.length > 0 &&
        queryToken.length === expectedToken.length &&
        crypto.timingSafeEqual(Buffer.from(queryToken, 'utf-8'), Buffer.from(expectedToken, 'utf-8'));
      if (!tokenMatches) {
        return reply.status(403).send({ error: 'Forbidden: Invalid quick-unlock token.' });
      }
      const res = await engine.unlockDoor(doorParam);
      return reply.status(res.statusCode).send({
        status: res.statusCode === 200 ? 'success' : 'failed',
        message: 'Door unlock command dispatched!',
        details: res.body,
      });
    }
  );

  // Adhan & Prayer Times Scheduler
  fastify.get('/api/adhan/status', async () => engine.getAdhanStatus());

  fastify.post(
    '/api/adhan/config',
    async (request: FastifyRequest<{ Body: Partial<AdhanConfig> }>, reply: FastifyReply) => {
      const res = engine.updateAdhanConfig(request.body || {});
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/adhan/test',
    async (request: FastifyRequest<{ Body: { prayer?: string; volume?: number } }>, reply: FastifyReply) => {
      const prayer = request.body?.prayer || 'maghrib';
      const volume = typeof request.body?.volume === 'number' ? request.body.volume : undefined;
      const host = request.headers.host;
      const origin = host ? `http://${host.split(':')[0]}` : undefined;
      const res = await engine.triggerAdhan(prayer, origin, volume);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/adhan/volume',
    async (
      request: FastifyRequest<{ Body: { level?: number; volume?: number; kind?: 'default' | 'fajr' } }>,
      reply: FastifyReply
    ) => {
      const rawLevel = request.body?.level ?? request.body?.volume;
      const numLevel = typeof rawLevel === 'number' ? rawLevel : Number(rawLevel);
      if (!Number.isFinite(numLevel)) {
        return reply.status(400).send({ error: 'Numeric volume level is required.' });
      }
      const kind = request.body?.kind === 'fajr' ? 'fajr' : 'default';
      const res = await engine.setAdhanSpeakerVolume(numLevel, kind);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post('/api/adhan/stop', async (_request: FastifyRequest, reply: FastifyReply) => {
    const res = await engine.stopAdhan();
    return reply.status(res.statusCode).send(res.body);
  });

  fastify.post(
    '/api/adhan/audio',
    async (request: FastifyRequest<{ Body: { kind?: 'default' | 'fajr'; audio?: string } }>, reply: FastifyReply) => {
      const kind = request.body?.kind === 'fajr' ? 'fajr' : 'default';
      const res = engine.uploadAdhanAudio(kind, request.body?.audio || '');
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.get(
    '/api/adhan/audio/:filename',
    async (request: FastifyRequest<{ Params: { filename: string } }>, reply: FastifyReply) => {
      const filePath = engine.getAdhanAudioFile(request.params.filename);
      if (!filePath) {
        return reply.status(404).send({ error: 'Adhan audio file not found.' });
      }
      reply.header('Content-Type', 'audio/mpeg');
      return reply.send(fs.createReadStream(filePath));
    }
  );

  // Intercom Hand-Sign Vision Passcode Service
  fastify.get('/api/vision/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    const res = await engine.getVisionStatus();
    return reply.status(res.statusCode).send(res.body);
  });

  fastify.post(
    '/api/vision/config',
    async (request: FastifyRequest<{ Body: Record<string, unknown> }>, reply: FastifyReply) => {
      const res = await engine.updateVisionConfig(request.body || {});
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post('/api/vision/reset', async (_request: FastifyRequest, reply: FastifyReply) => {
    const res = await engine.resetVisionSequence();
    return reply.status(res.statusCode).send(res.body);
  });

  fastify.get('/api/vision/snapshot', async (_request: FastifyRequest, reply: FastifyReply) => {
    const res = await engine.getVisionSnapshot();
    if (!res.ok || !res.buffer) {
      return reply.status(res.statusCode).send({ error: res.error || 'Snapshot unavailable' });
    }
    reply.header('Content-Type', 'image/jpeg');
    reply.header('Cache-Control', 'no-store');
    return reply.send(res.buffer);
  });

  fastify.get('/api/vision/stream', (request: FastifyRequest, reply: FastifyReply) => {
    const base = engine.config.visionUrl.replace(/\/+$/, '');
    const streamUrl = new URL(`${base}/stream.mjpg`);
    const transport = streamUrl.protocol === 'https:' ? https : http;

    reply.hijack();
    const upstreamReq = transport.get(streamUrl, (upstreamRes) => {
      const contentType = upstreamRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=frame';
      reply.raw.writeHead(upstreamRes.statusCode || 200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      });
      upstreamRes.on('error', () => {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      });
      upstreamRes.pipe(reply.raw);
    });

    upstreamReq.on('error', () => {
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(503, { 'Content-Type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: 'Vision stream unavailable' }));
      } else {
        reply.raw.end();
      }
    });

    request.raw.on('close', () => {
      upstreamReq.destroy();
    });
  });

  fastify.post(
    '/api/vision/event',
    async (request: FastifyRequest<{ Body: Record<string, unknown> }>, reply: FastifyReply) => {
      const res = await engine.handleVisionEvent(request.body || {});
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.get('/api/vision/events', async () => engine.getVisionEvents());

  fastify.delete('/api/vision/events', async () => engine.clearVisionEvents());

  fastify.delete(
    '/api/vision/events/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>) => {
      return engine.deleteVisionEvent(request.params.id);
    }
  );

  fastify.post(
    '/api/vision/beep',
    async (request: FastifyRequest<{ Body: { pattern?: string } }>, reply: FastifyReply) => {
      const res = await engine.triggerVisionBeep(request.body?.pattern || 'wake');
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.get('/api/vision/guests', async () => engine.getGuestPasses());

  fastify.post(
    '/api/vision/guests',
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          door?: 'door1' | 'door2' | 'all';
          oneTime?: boolean;
          expiresHours?: number | null;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        return engine.createGuestPass(request.body || ({} as never));
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : 'Failed to create guest pass',
        });
      }
    }
  );

  fastify.delete(
    '/api/vision/guests/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>) => {
      return engine.deleteGuestPass(request.params.id);
    }
  );

  fastify.get(
    '/api/vision/guests/:id/qr.svg',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const svg = engine.getGuestPassQrSvg(request.params.id);
      if (!svg) {
        return reply.status(404).send({ error: 'Guest pass not found' });
      }
      reply.header('Content-Type', 'image/svg+xml');
      reply.header('Cache-Control', 'no-store');
      return reply.send(svg);
    }
  );

  fastify.post(
    '/api/vision/guest-scan',
    async (request: FastifyRequest<{ Body: { code?: string; snapshot?: string } }>) => {
      return engine.handleGuestScan(request.body || {});
    }
  );

  fastify.get(
    '/api/vision/events/:filename',
    async (request: FastifyRequest<{ Params: { filename: string } }>, reply: FastifyReply) => {
      const res = await engine.getVisionEventSnapshot(request.params.filename);
      if (!res.ok || !res.buffer) {
        return reply.status(res.statusCode).send({ error: res.error || 'Snapshot not found' });
      }
      reply.header('Content-Type', 'image/jpeg');
      reply.header('Cache-Control', 'public, max-age=3600');
      return reply.send(res.buffer);
    }
  );

  // Home Topology Mind-Map & Discord Outage Monitor
  fastify.get('/api/monitor/topology', async () => engine.getMonitorTopology());

  fastify.post('/api/monitor/refresh', async () => engine.refreshMonitor());

  fastify.post(
    '/api/monitor/config',
    async (
      request: FastifyRequest<{
        Body: {
          discordWebhookUrl?: string;
          alertsEnabled?: boolean;
          failureThreshold?: number;
          nodeAlertOverrides?: Record<string, boolean>;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        return engine.updateMonitorConfig(request.body || {});
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : 'Invalid monitor configuration',
        });
      }
    }
  );

  fastify.post(
    '/api/monitor/nodes',
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          category: NodeCategory;
          probeType: ProbeType;
          target: string;
          parentId?: string;
          icon?: string;
          webUrl?: string;
          alertEnabled?: boolean;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        return await engine.addMonitorNode(request.body || ({} as never));
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : 'Failed to add monitor node',
        });
      }
    }
  );

  fastify.delete(
    '/api/monitor/nodes/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const res = engine.deleteMonitorNode(request.params.id);
      if (!res.removed) {
        return reply.status(404).send({ error: 'Custom node not found' });
      }
      return res.topology;
    }
  );

  fastify.post(
    '/api/monitor/test-discord',
    async (
      request: FastifyRequest<{ Body: { message?: string } }>,
      reply: FastifyReply
    ) => {
      const res = await engine.testMonitorDiscord(request.body?.message);
      if (!res.ok) {
        return reply.status(400).send({ ok: false, error: res.error || 'Discord test failed' });
      }
      return { ok: true };
    }
  );

  // Echo-Show Wall Display & Ultimate Assistant Brain Endpoints
  fastify.get('/api/display/state', async () => engine.getDisplayState());

  fastify.post('/api/display/dismiss', async () => {
    engine.brain.dismissCard();
    return { success: true };
  });

  fastify.post(
    '/api/voice/speak',
    async (request: FastifyRequest<{ Body: { text?: string } }>, reply: FastifyReply) => {
      const text = typeof request.body?.text === 'string' ? request.body.text.trim() : '';
      if (!text) {
        return reply.status(400).send({ error: 'Missing text' });
      }
      try {
        const wav = await engine.synthesizeTextToWav(text);
        reply.header('Content-Type', 'audio/wav');
        reply.header('Cache-Control', 'no-store');
        return reply.send(wav);
      } catch (err) {
        return reply.status(503).send({
          error: err instanceof Error ? err.message : 'TTS synthesis failed',
        });
      }
    }
  );

  fastify.get('/api/assistant/lists', async () => ({
    shopping: engine.brain.getLists('shopping'),
    todo: engine.brain.getLists('todo'),
  }));

  fastify.post(
    '/api/assistant/lists',
    async (
      request: FastifyRequest<{ Body: { listType?: 'shopping' | 'todo'; text: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const listType = request.body?.listType === 'todo' ? 'todo' : 'shopping';
        return engine.brain.addListItem(listType, request.body?.text || '');
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid list item' });
      }
    }
  );

  fastify.patch(
    '/api/assistant/lists/:id',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { done?: boolean } }>,
      reply: FastifyReply
    ) => {
      const item = engine.brain.toggleListItem(request.params.id, request.body?.done);
      if (!item) return reply.status(404).send({ error: 'List item not found' });
      return item;
    }
  );

  fastify.delete(
    '/api/assistant/lists/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>) => ({
      removed: engine.brain.deleteListItem(request.params.id),
    })
  );

  fastify.get('/api/assistant/memory', async () => ({
    memories: engine.brain.getMemories(),
  }));

  fastify.delete(
    '/api/assistant/memory/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>) => ({
      removed: engine.brain.deleteMemory(request.params.id),
    })
  );

  fastify.post(
    '/api/assistant/timers',
    async (request: FastifyRequest<{ Body: { label?: string; durationSec?: number } }>) => {
      return engine.brain.createTimer(request.body?.label || 'Timer', Number(request.body?.durationSec || 60));
    }
  );

  fastify.delete(
    '/api/assistant/timers/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>) => ({
      removed: engine.brain.deleteTimer(request.params.id),
    })
  );

  // Raw binary WAV parser for zero-overhead ESP32-S3 Voice Satellite uploads
  fastify.addContentTypeParser(['audio/wav', 'application/octet-stream'], { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // Fast Binary Voice Endpoint for ESP32-S3 Satellites (raw WAV in -> raw WAV out)
  fastify.post(
    '/api/voice/satellite',
    async (
      request: FastifyRequest<{ Querystring: { id?: string; room?: string } }>,
      reply: FastifyReply
    ) => {
      const satId = String(request.headers['x-satellite-id'] || request.query?.id || 'esp32-satellite');
      const satRoom = String(request.headers['x-satellite-room'] || request.query?.room || 'Living Room');
      const clientIp = String(request.headers['x-forwarded-for'] || request.ip || 'unknown').split(',')[0].trim();
      const wavBuf = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);

      const res = await engine.handleSatelliteVoice(wavBuf, {
        id: satId,
        room: satRoom,
        ip: clientIp,
        host: String(request.headers.host || ''),
      });
      const safeHeader = (s: string) => s.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);

      reply.header('X-Neptune-Transcript', safeHeader(res.transcript));
      reply.header('X-Neptune-Reply', safeHeader(res.reply));
      reply.header('X-Neptune-Followup', res.followup ? '1' : '0');
      reply.header('X-Neptune-Latency', String(res.latencyMs));
      reply.header('X-Neptune-Played-On', res.playedOn);

      if (res.statusCode === 204 || !res.wav) {
        return reply.status(204).send();
      }
      reply.header('Content-Type', 'audio/wav');
      reply.header('Content-Length', String(res.wav.length));
      return reply.status(200).send(res.wav);
    }
  );

  // Satellite Hub: Heartbeat + Instant Long-Poll Push Queue
  fastify.get(
    '/api/satellites/poll',
    async (
      request: FastifyRequest<{
        Querystring: {
          id?: string;
          name?: string;
          room?: string;
          rssi?: string;
          fw?: string;
          uptime?: string;
          nf?: string;
          pk?: string;
          ch?: string;
          muted?: string;
          wait?: string;
        };
      }>,
      reply: FastifyReply
    ) => {
      const q = request.query || {};
      const satId = String(q.id || request.headers['x-satellite-id'] || 'esp32-satellite');
      const clientIp = String(request.headers['x-forwarded-for'] || request.ip || 'unknown').split(',')[0].trim();
      engine.satellites.heartbeat({
        id: satId,
        name: q.name,
        room: q.room,
        ip: clientIp,
        rssi: q.rssi !== undefined ? Number(q.rssi) : undefined,
        firmware: q.fw,
        uptimeSec: q.uptime !== undefined ? Number(q.uptime) : undefined,
        noiseFloor: q.nf !== undefined ? Number(q.nf) : undefined,
        micPeak: q.pk !== undefined ? Number(q.pk) : undefined,
        micChannel: q.ch,
        muted: q.muted === '1' ? true : q.muted === '0' ? false : undefined,
      });

      const waitMs = Math.max(0, Math.min(12000, parseInt(String(q.wait || '0'), 10) || 0));
      if (waitMs > 0) {
        await engine.satellites.waitForSatelliteWork(satId, waitMs);
      }

      const sat = engine.satellites.getSatellite(satId) || engine.satellites.heartbeat({ id: satId, ip: clientIp });

      reply.header('X-Satellite-Volume', sat.volume.toFixed(2));
      reply.header('X-Satellite-Muted', sat.muted ? '1' : '0');
      reply.header('X-Satellite-Room', sat.room.replace(/[^\x20-\x7E]/g, ' ').slice(0, 48));
      reply.header('X-Satellite-Wake', sat.wakeMode);
      reply.header('X-Satellite-Followup', sat.followup ? '1' : '0');
      reply.header('X-Satellite-Led', String(sat.ledPin));

      if (engine.satellites.isLiveCallActive(satId)) {
        reply.header('X-Satellite-Action', 'live_call');
        return reply.status(204).send();
      }

      const pendingAction = engine.satellites.consumeAction(satId);
      if (pendingAction) {
        reply.header('X-Satellite-Action', pendingAction);
        return reply.status(204).send();
      }

      const job = engine.satellites.popNextJob(satId);
      if (!job) {
        return reply.status(204).send();
      }

      reply.header('Content-Type', 'audio/wav');
      reply.header('Content-Length', String(job.wav.length));
      reply.header('X-Job-Kind', job.kind);
      reply.header('X-Job-Text', job.text.replace(/[^\x20-\x7E]/g, ' ').slice(0, 200));
      return reply.status(200).send(job.wav);
    }
  );

  fastify.get('/api/satellites', async () => ({
    satellites: engine.satellites.listSatellites(),
  }));

  fastify.post(
    '/api/satellites/:id/config',
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: {
          name?: string;
          room?: string;
          volume?: number;
          muted?: boolean;
          outputMode?: 'house_speakers' | 'satellite';
          wakeMode?: 'button' | 'clap' | 'vad';
          followup?: boolean;
          ledPin?: 99 | 48 | 38 | 0;
        };
      }>,
      reply: FastifyReply
    ) => {
      const updated = engine.satellites.updateConfig(request.params.id, request.body || {});
      if (!updated) {
        return reply.status(404).send({ error: 'Satellite not found.' });
      }
      return reply.status(200).send({ satellite: updated });
    }
  );

  fastify.post(
    '/api/satellites/:id/action',
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { action?: 'wake_ai' | 'chime' | 'listen' };
      }>,
      reply: FastifyReply
    ) => {
      const act = request.body?.action || 'chime';
      if (act !== 'wake_ai' && act !== 'chime' && act !== 'listen') {
        return reply.status(400).send({ error: 'Invalid action.' });
      }
      const ok = engine.satellites.requestAction(request.params.id, act);
      if (!ok) return reply.status(404).send({ error: 'Satellite not found.' });
      return reply.status(200).send({ success: true, action: act });
    }
  );

  fastify.delete(
    '/api/satellites/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const removed = engine.satellites.deleteSatellite(request.params.id);
      return reply.status(200).send({ removed });
    }
  );

  fastify.post(
    '/api/satellites/broadcast',
    async (
      request: FastifyRequest<{ Body: { text?: string; targetId?: string; kind?: 'broadcast' | 'alert' | 'adhan' | 'timer' | 'chime' } }>,
      reply: FastifyReply
    ) => {
      const { text, targetId, kind } = request.body || {};
      const res = await engine.broadcastToSatellites(text || '', targetId || 'all', kind || 'broadcast');
      return reply.status(res.statusCode).send(res.body);
    }
  );

  // Two-Way Room Intercom: Phone/Cockpit -> Satellite Speaker OR House Speakers (VLC)
  fastify.post(
    '/api/satellites/intercom/talk',
    async (
      request: FastifyRequest<{ Body: { audio?: string; output?: 'satellite' | 'house_speakers'; targetId?: string } }>,
      reply: FastifyReply
    ) => {
      const { audio, output = 'satellite', targetId = 'all' } = request.body || {};
      if (!audio || typeof audio !== 'string') {
        return reply.status(400).send({ error: 'Base64 audio is required.' });
      }
      const rawBuf = Buffer.from(audio, 'base64');
      const wav = await convertToWav16k(rawBuf);
      if (!wav || wav.length <= 44) {
        return reply.status(400).send({ error: 'Failed to decode recorded audio.' });
      }

      if (output === 'house_speakers') {
        const clipId = engine.satellites.saveIntercomClip(wav);
        const host = String(request.headers.host || '192.168.1.16').split(':')[0];
        const clipUrl = `http://${host}/api/satellites/intercom/clip/${clipId}.wav`;
        const haRes = await engine.haClient.callService('media_player', 'play_media', engine.config.speakerEntity, {
          media_content_id: clipUrl,
          media_content_type: 'music',
        });
        return reply.status(200).send({
          success: haRes.success,
          output: 'house_speakers',
          clipUrl,
          message: haRes.success ? 'Played your voice on House Speakers.' : (haRes.message || 'House speaker playback failed.'),
        });
      }

      const queued = engine.satellites.enqueueAudio(wav, 'Live Intercom Voice', 'intercom', targetId || 'all');
      return reply.status(200).send({
        success: queued.queuedFor.length > 0,
        output: 'satellite',
        queuedFor: queued.queuedFor,
        message:
          queued.queuedFor.length > 0
            ? `Sent your voice to ${queued.queuedFor.length} satellite(s).`
            : 'No matching online satellite found.',
      });
    }
  );

  fastify.get(
    '/api/satellites/intercom/clip/:filename',
    async (request: FastifyRequest<{ Params: { filename: string } }>, reply: FastifyReply) => {
      const id = String(request.params.filename || '').replace(/\.wav$/i, '');
      const wav = engine.satellites.getIntercomClip(id);
      if (!wav) return reply.status(404).send({ error: 'Intercom clip not found.' });
      reply.header('Content-Type', 'audio/wav');
      reply.header('Content-Length', String(wav.length));
      return reply.status(200).send(wav);
    }
  );

  // Trigger a satellite to open its mic and send a voice reply back to Phone/Cockpit
  fastify.post(
    '/api/satellites/:id/listen',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const ok = engine.satellites.requestListen(request.params.id);
      if (!ok) return reply.status(404).send({ error: 'Satellite not found.' });
      return reply.status(200).send({ success: true, message: 'Listening request sent to satellite.' });
    }
  );

  // Satellite uploads raw room mic WAV for Phone/Cockpit playback
  fastify.post(
    '/api/satellites/intercom/reply',
    async (request: FastifyRequest<{ Querystring: { id?: string; room?: string } }>, reply: FastifyReply) => {
      const satId = String(request.headers['x-satellite-id'] || request.query?.id || 'esp32-satellite');
      const satRoom = String(request.headers['x-satellite-room'] || request.query?.room || 'Living Room');
      const wavBuf = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (wavBuf.length <= 44) {
        return reply.status(400).send({ error: 'Empty WAV reply.' });
      }
      const saved = engine.satellites.storeRoomReply(satId, satRoom, wavBuf);
      return reply.status(200).send({ success: true, id: saved.id, room: saved.room });
    }
  );

  fastify.get('/api/satellites/intercom/latest', async () => ({
    reply: engine.satellites.getLatestRoomReplyMeta(),
  }));

  fastify.get(
    '/api/satellites/intercom/reply/:filename',
    async (request: FastifyRequest<{ Params: { filename: string } }>, reply: FastifyReply) => {
      const id = String(request.params.filename || '').replace(/\.wav$/i, '');
      const wav = engine.satellites.getRoomReplyWav(id);
      if (!wav) return reply.status(404).send({ error: 'Room reply not found.' });
      reply.header('Content-Type', 'audio/wav');
      reply.header('Content-Length', String(wav.length));
      return reply.status(200).send(wav);
    }
  );

  // Live Real-Time Call Mode (Continuous Chunked Streaming: Room -> Phone/Cockpit)
  fastify.post(
    '/api/satellites/:id/live-call',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { active?: boolean } }>,
      reply: FastifyReply
    ) => {
      const active = Boolean(request.body?.active);
      const ok = engine.satellites.setLiveCall(request.params.id, active);
      if (!ok && active) return reply.status(404).send({ error: 'Satellite not found.' });
      return reply.status(200).send({
        success: true,
        active,
        latestSeq: engine.satellites.getLatestLiveSeq(),
      });
    }
  );

  fastify.post(
    '/api/satellites/intercom/live-chunk',
    async (request: FastifyRequest<{ Querystring: { id?: string; room?: string } }>, reply: FastifyReply) => {
      const satId = String(request.headers['x-satellite-id'] || request.query?.id || 'esp32-satellite');
      const satRoom = String(request.headers['x-satellite-room'] || request.query?.room || 'Living Room');
      const wavBuf = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (wavBuf.length > 44) {
        engine.satellites.pushLiveChunk(satId, satRoom, wavBuf);
      }
      const keepGoing = engine.satellites.isLiveCallActive(satId);
      reply.header('X-Live-Call', keepGoing ? '1' : '0');

      // Duplex Talk-Back: if user sent voice to this satellite during the live call, deliver it inline!
      const talkback = keepGoing ? engine.satellites.popNextJob(satId) : null;
      if (talkback && talkback.wav.length > 44) {
        reply.header('Content-Type', 'audio/wav');
        reply.header('Content-Length', String(talkback.wav.length));
        return reply.status(200).send(talkback.wav);
      }
      return reply.status(204).send();
    }
  );

  fastify.get(
    '/api/satellites/intercom/live-chunk',
    async (request: FastifyRequest<{ Querystring: { after?: string; wait?: string } }>, reply: FastifyReply) => {
      const afterSeq = parseInt(String(request.query?.after || '0'), 10) || 0;
      const waitMs = Math.max(0, Math.min(3000, parseInt(String(request.query?.wait || '0'), 10) || 0));
      engine.satellites.touchLiveCallViewers();
      if (waitMs > 0) {
        await engine.satellites.waitForLiveChunk(afterSeq, waitMs);
      }
      const chunk = engine.satellites.getNextLiveChunk(afterSeq);
      if (!chunk) {
        return reply.status(204).send();
      }
      reply.header('Content-Type', 'audio/wav');
      reply.header('Content-Length', String(chunk.wav.length));
      reply.header('X-Chunk-Seq', String(chunk.seq));
      reply.header('X-Chunk-Room', chunk.room.replace(/[^\x20-\x7E]/g, ' ').slice(0, 48));
      return reply.status(200).send(chunk.wav);
    }
  );

  // In-Browser Voice Interaction (Whisper STT + Fast-Path/LLM + Piper TTS)
  fastify.post(
    '/api/voice/interact',
    async (
      request: FastifyRequest<{
        Body: {
          audio?: string;
          text?: string;
        };
      }>,
      reply: FastifyReply
    ) => {
      const { audio, text } = request.body || {};
      const res = await engine.handleVoiceInteract(audio, text);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.post(
    '/api/telephony/call',
    async (request: FastifyRequest<{ Body: { to: string; message: string; from?: string } }>, reply: FastifyReply) => {
      const { to, message, from } = request.body || {};
      const res = await engine.placeOutboundCall(to, message, from);
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.get('/api/reminders', async () => engine.listReminders());

  fastify.post(
    '/api/reminders',
    async (
      request: FastifyRequest<{
        Body: {
          title: string;
          duration_minutes: number;
          channels?: string[];
          source?: 'phone_call' | 'web_cockpit' | 'api' | 'voice_assistant';
          created_by?: string;
          target_person?: string;
        };
      }>,
      reply: FastifyReply
    ) => {
      const res = engine.createReminder(request.body || {});
      return reply.status(res.statusCode).send(res.body);
    }
  );

  fastify.delete('/api/reminders/:id', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const res = engine.deleteReminder(request.params.id);
    return reply.status(res.statusCode).send(res.body);
  });

  fastify.post(
    '/api/command',
    async (
      request: FastifyRequest<{
        Body: {
          text: string;
          caller_id?: string;
          caller_name?: string;
        };
      }>,
      reply: FastifyReply
    ) => {
      const res = await engine.handleCommand(request.body || {});
      return reply.status(res.statusCode).send(res.body);
    }
  );
}

/**
 * Instantiates the Fastify server and registers routes without binding a network port.
 */
export function createServer(engine: NeptuneEngine = new NeptuneEngine()): {
  fastify: FastifyInstance;
  engine: NeptuneEngine;
} {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Fastify = require('fastify') as (opts?: Record<string, unknown>) => FastifyInstance;
  const fastify: FastifyInstance = Fastify({
    bodyLimit: 10 * 1024 * 1024,
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
  });

  registerRoutes(fastify, engine);
  return { fastify, engine };
}

async function start(): Promise<void> {
  const { fastify, engine } = createServer();
  const discordBot = new DiscordConciergeBot(engine);
  const { port, host } = engine.config;

  const shutdown = async (signal: string) => {
    fastify.log.info(`Received ${signal}, closing gracefully...`);
    discordBot.stop();
    engine.agendaDaemon.stop();
    engine.adhanManager.stop();
    engine.homeMonitor.stop();
    engine.stopTimerWatcher();
    await fastify.close();
    process.exit(0);
  };

  (['SIGINT', 'SIGTERM'] as NodeJS.Signals[]).forEach((signal) => {
    process.on(signal, () => {
      void shutdown(signal);
    });
  });

  try {
    engine.agendaDaemon.start(3000);
    engine.adhanManager.start(15000);
    engine.homeMonitor.start(30000);
    engine.startTimerWatcher();
    void discordBot.start();
    await fastify.listen({ port, host });
    fastify.log.info(`Neptune-AI Core Backend listening on http://${host}:${port}`);
  } catch (err) {
    discordBot.stop();
    engine.agendaDaemon.stop();
    engine.adhanManager.stop();
    engine.homeMonitor.stop();
    engine.stopTimerWatcher();
    fastify.log.error(err);
    process.exit(1);
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  void start();
}

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { performHttpRequest } from './httpClient';

export interface MemoryItem {
  id: string;
  text: string;
  createdAt: string;
}

export interface ListItem {
  id: string;
  listType: 'shopping' | 'todo';
  text: string;
  done: boolean;
  createdAt: string;
}

export interface ActiveTimer {
  id: string;
  label: string;
  durationSec: number;
  endsAt: number;
  createdAt: number;
}

export interface WeatherSnapshot {
  location: string;
  tempC: number;
  feelsLikeC: number;
  humidity: number;
  windKmh: number;
  condition: string;
  highC: number;
  lowC: number;
  updatedAt: string;
}

export interface WebSearchAnswer {
  title: string;
  summary: string;
  imageUrl: string;
  sourceUrl: string;
}

export interface DisplayCard {
  id: string;
  type: 'answer' | 'weather' | 'briefing' | 'list' | 'routine' | 'timer';
  title: string;
  subtitle?: string;
  speech: string;
  imageUrl?: string;
  facts?: Array<{ label: string; value: string }>;
  createdAt: string;
  expiresAt: number;
}

const WMO_CONDITIONS: Record<number, string> = {
  0: 'Clear Sky',
  1: 'Mainly Clear',
  2: 'Partly Cloudy',
  3: 'Overcast',
  45: 'Foggy',
  48: 'Rime Fog',
  51: 'Light Drizzle',
  53: 'Drizzle',
  55: 'Heavy Drizzle',
  61: 'Light Rain',
  63: 'Rain',
  65: 'Heavy Rain',
  80: 'Rain Showers',
  95: 'Thunderstorm',
};

export class NeptuneBrain {
  private readonly memoryPath: string;
  private readonly listsPath: string;
  private memories: MemoryItem[] = [];
  private lists: ListItem[] = [];
  private timers: ActiveTimer[] = [];
  private currentCard: DisplayCard | null = null;
  private cachedWeather: { data: WeatherSnapshot; fetchedAt: number } | null = null;

  constructor(dataDir: string) {
    this.memoryPath = path.join(dataDir, 'memory.json');
    this.listsPath = path.join(dataDir, 'lists.json');
    this.memories = this.loadJsonArray<MemoryItem>(this.memoryPath);
    this.lists = this.loadJsonArray<ListItem>(this.listsPath);
  }

  private loadJsonArray<T>(filePath: string): T[] {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) return parsed as T[];
      }
    } catch {
      // ignore
    }
    return [];
  }

  private saveJsonArray<T>(filePath: string, items: T[]): void {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (err) {
      console.warn(`[NeptuneBrain] Failed to save ${path.basename(filePath)}:`, err);
    }
  }

  // --- Display Cards ---
  public pushDisplayCard(
    card: Omit<DisplayCard, 'id' | 'createdAt' | 'expiresAt'>,
    ttlMs = 45000,
  ): DisplayCard {
    const full: DisplayCard = {
      ...card,
      id: `card_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs,
    };
    this.currentCard = full;
    return full;
  }

  public getCurrentCard(): DisplayCard | null {
    if (this.currentCard && Date.now() > this.currentCard.expiresAt) {
      this.currentCard = null;
    }
    return this.currentCard;
  }

  public dismissCard(): void {
    this.currentCard = null;
  }

  // --- Persistent Family Memory ---
  public getMemories(): MemoryItem[] {
    return [...this.memories].reverse();
  }

  public addMemory(text: string): MemoryItem {
    const clean = text.trim().slice(0, 300);
    if (!clean) throw new Error('Memory text is required.');
    const item: MemoryItem = {
      id: `mem_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      text: clean,
      createdAt: new Date().toISOString(),
    };
    this.memories.push(item);
    if (this.memories.length > 100) this.memories = this.memories.slice(-100);
    this.saveJsonArray(this.memoryPath, this.memories);
    return item;
  }

  public deleteMemory(id: string): boolean {
    const before = this.memories.length;
    this.memories = this.memories.filter((m) => m.id !== id);
    if (this.memories.length < before) {
      this.saveJsonArray(this.memoryPath, this.memories);
      return true;
    }
    return false;
  }

  public searchMemories(query: string): MemoryItem[] {
    const tokens = query
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !['what', 'where', 'when', 'remember', 'about', 'did', 'put', 'the', 'my'].includes(t));
    if (tokens.length === 0) {
      return this.getMemories().slice(0, 5);
    }
    return this.getMemories().filter((m) => {
      const lower = m.text.toLowerCase();
      return tokens.some((tok) => lower.includes(tok));
    });
  }

  // --- Voice Shopping & To-Do Lists ---
  public getLists(listType?: 'shopping' | 'todo'): ListItem[] {
    const filtered = listType ? this.lists.filter((i) => i.listType === listType) : this.lists;
    return [...filtered].reverse();
  }

  public addListItem(listType: 'shopping' | 'todo', text: string): ListItem {
    const clean = text.trim().slice(0, 140);
    if (!clean) throw new Error('Item text is required.');
    const item: ListItem = {
      id: `lst_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      listType,
      text: clean,
      done: false,
      createdAt: new Date().toISOString(),
    };
    this.lists.push(item);
    this.saveJsonArray(this.listsPath, this.lists);
    return item;
  }

  public toggleListItem(id: string, done?: boolean): ListItem | null {
    const item = this.lists.find((i) => i.id === id);
    if (!item) return null;
    item.done = typeof done === 'boolean' ? done : !item.done;
    this.saveJsonArray(this.listsPath, this.lists);
    return item;
  }

  public removeListItemByText(listType: 'shopping' | 'todo', text: string): boolean {
    const q = text.trim().toLowerCase();
    const before = this.lists.length;
    this.lists = this.lists.filter((i) => !(i.listType === listType && i.text.toLowerCase().includes(q)));
    if (this.lists.length < before) {
      this.saveJsonArray(this.listsPath, this.lists);
      return true;
    }
    return false;
  }

  public deleteListItem(id: string): boolean {
    const before = this.lists.length;
    this.lists = this.lists.filter((i) => i.id !== id);
    if (this.lists.length < before) {
      this.saveJsonArray(this.listsPath, this.lists);
      return true;
    }
    return false;
  }

  public clearList(listType: 'shopping' | 'todo'): void {
    this.lists = this.lists.filter((i) => i.listType !== listType);
    this.saveJsonArray(this.listsPath, this.lists);
  }

  // --- Visual Countdown Timers ---
  public createTimer(label: string, durationSec: number): ActiveTimer {
    const clamped = Math.max(5, Math.min(86400, Math.round(durationSec)));
    const now = Date.now();
    const timer: ActiveTimer = {
      id: `tmr_${now}_${crypto.randomBytes(2).toString('hex')}`,
      label: label.trim() || 'Timer',
      durationSec: clamped,
      endsAt: now + clamped * 1000,
      createdAt: now,
    };
    this.timers.push(timer);
    return timer;
  }

  public deleteTimer(id: string): boolean {
    const before = this.timers.length;
    this.timers = this.timers.filter((t) => t.id !== id);
    return this.timers.length < before;
  }

  public getActiveTimers(): ActiveTimer[] {
    const now = Date.now();
    this.timers = this.timers.filter((t) => t.endsAt > now - 5000);
    return [...this.timers].sort((a, b) => a.endsAt - b.endsAt);
  }

  // --- Live Weather (Open-Meteo, no API key) ---
  public async getWeather(): Promise<WeatherSnapshot | null> {
    if (this.cachedWeather && Date.now() - this.cachedWeather.fetchedAt < 10 * 60 * 1000) {
      return this.cachedWeather.data;
    }
    const url =
      'https://api.open-meteo.com/v1/forecast?latitude=25.2048&longitude=55.2708&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min&timezone=Asia%2FDubai&forecast_days=1';
    const res = await performHttpRequest(url, { method: 'GET', timeoutMs: 5000 });
    if (!res.ok) {
      return this.cachedWeather?.data || null;
    }
    try {
      const parsed = JSON.parse(res.body) as {
        current?: {
          temperature_2m?: number;
          apparent_temperature?: number;
          relative_humidity_2m?: number;
          wind_speed_10m?: number;
          weather_code?: number;
        };
        daily?: {
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
        };
      };
      const cur = parsed.current || {};
      const snap: WeatherSnapshot = {
        location: 'Dubai, UAE',
        tempC: Math.round(cur.temperature_2m ?? 28),
        feelsLikeC: Math.round(cur.apparent_temperature ?? cur.temperature_2m ?? 28),
        humidity: Math.round(cur.relative_humidity_2m ?? 50),
        windKmh: Math.round(cur.wind_speed_10m ?? 10),
        condition: WMO_CONDITIONS[cur.weather_code ?? 0] || 'Clear',
        highC: Math.round(parsed.daily?.temperature_2m_max?.[0] ?? 32),
        lowC: Math.round(parsed.daily?.temperature_2m_min?.[0] ?? 22),
        updatedAt: new Date().toISOString(),
      };
      this.cachedWeather = { data: snap, fetchedAt: Date.now() };
      return snap;
    } catch {
      return this.cachedWeather?.data || null;
    }
  }

  // --- Safe Arithmetic Evaluator (no eval) ---
  public tryEvaluateMath(text: string): { expr: string; result: number } | null {
    let cleaned = text
      .toLowerCase()
      .replace(/^(?:what is|what's|calculate|compute|solve|evaluate)\s+/i, '')
      .replace(/\bplus\b/g, '+')
      .replace(/\bminus\b/g, '-')
      .replace(/\btimes\b|\bmultiplied by\b|\bx\b/g, '*')
      .replace(/\bdivided by\b|\bover\b/g, '/')
      .replace(/\bmodulo\b|\bmod\b/g, '%')
      .replace(/\bto the power of\b|\bpower\b/g, '^')
      .replace(/[?,]/g, '')
      .trim();

    if (!/^[0-9+\-*/%^().\s]+$/.test(cleaned) || !/[+\-*/%^]/.test(cleaned)) {
      return null;
    }

    const tokens = cleaned.match(/\d+(?:\.\d+)?|[+\-*/%^()]/g);
    if (!tokens || tokens.length < 3) return null;

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    const parseExpr = (): number => {
      let val = parseTerm();
      while (peek() === '+' || peek() === '-') {
        const op = consume();
        const rhs = parseTerm();
        val = op === '+' ? val + rhs : val - rhs;
      }
      return val;
    };

    const parseTerm = (): number => {
      let val = parsePower();
      while (peek() === '*' || peek() === '/' || peek() === '%') {
        const op = consume();
        const rhs = parsePower();
        if ((op === '/' || op === '%') && rhs === 0) throw new Error('Division by zero');
        val = op === '*' ? val * rhs : op === '/' ? val / rhs : val % rhs;
      }
      return val;
    };

    const parsePower = (): number => {
      const base = parseFactor();
      if (peek() === '^') {
        consume();
        return Math.pow(base, parsePower());
      }
      return base;
    };

    const parseFactor = (): number => {
      if (peek() === '+') {
        consume();
        return parseFactor();
      }
      if (peek() === '-') {
        consume();
        return -parseFactor();
      }
      if (peek() === '(') {
        consume();
        const v = parseExpr();
        if (consume() !== ')') throw new Error('Mismatched parens');
        return v;
      }
      const tok = consume();
      const num = Number(tok);
      if (!Number.isFinite(num)) throw new Error('Invalid number');
      return num;
    };

    try {
      const result = parseExpr();
      if (pos !== tokens.length || !Number.isFinite(result)) return null;
      return { expr: cleaned, result: Math.round(result * 10000) / 10000 };
    } catch {
      return null;
    }
  }

  // --- Live Web + Image Search (Wikipedia + DuckDuckGo, zero API keys) ---
  public async searchWebAndImage(query: string): Promise<WebSearchAnswer | null> {
    const stripped = query
      .trim()
      .replace(/\?+$/, '')
      .replace(
        /^(?:can you tell me|could you tell me|tell me about|tell me|explain|define|show me|who is|who was|who are|what is|what was|what are|where is|where are|when was|when did|why is|why does|why do|how tall is|how big is|how old is|how far is|how many|how much|search for|search|look up)\s+/i,
        '',
      )
      .replace(/^(?:a|an|the)\s+/i, '')
      .trim();

    const cleanQuery = stripped || query.trim();
    if (!cleanQuery) return null;

    // 1. Wikipedia Search (list=search handles full-sentence queries well) + REST Summary
    try {
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQuery)}&srlimit=1&format=json`;
      const sRes = await performHttpRequest(searchUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'NeptuneAI/1.0' },
        timeoutMs: 4500,
      });
      if (sRes.ok) {
        const parsed = JSON.parse(sRes.body) as { query?: { search?: Array<{ title?: string }> } };
        const title = parsed?.query?.search?.[0]?.title;
        if (title) {
          const sumUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
          const sumRes = await performHttpRequest(sumUrl, {
            method: 'GET',
            headers: { 'User-Agent': 'NeptuneAI/1.0' },
            timeoutMs: 4500,
          });
          if (sumRes.ok) {
            const data = JSON.parse(sumRes.body) as {
              title?: string;
              extract?: string;
              thumbnail?: { source?: string };
              originalimage?: { source?: string };
              content_urls?: { desktop?: { page?: string } };
            };
            const extract = (data.extract || '').trim();
            const imageUrl = data.thumbnail?.source || data.originalimage?.source || '';
            if (extract) {
              const shortSummary = extract.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
              return {
                title: data.title || title,
                summary: shortSummary,
                imageUrl,
                sourceUrl: data.content_urls?.desktop?.page || '',
              };
            }
          }
        }
      }
    } catch {
      // Fallback to DuckDuckGo below
    }

    // 2. DuckDuckGo Instant Answer API fallback
    try {
      const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`;
      const dRes = await performHttpRequest(ddgUrl, { method: 'GET', timeoutMs: 4500 });
      if (dRes.ok) {
        const d = JSON.parse(dRes.body) as {
          Heading?: string;
          AbstractText?: string;
          Answer?: string;
          Image?: string;
          AbstractURL?: string;
          RelatedTopics?: Array<{ Text?: string; Icon?: { URL?: string } }>;
        };
        const textAns = (d.AbstractText || d.Answer || d.RelatedTopics?.[0]?.Text || '').trim();
        if (textAns) {
          const rawImg = d.Image || d.RelatedTopics?.[0]?.Icon?.URL || '';
          const img = rawImg ? (rawImg.startsWith('http') ? rawImg : `https://duckduckgo.com${rawImg}`) : '';
          return {
            title: d.Heading || cleanQuery,
            summary: textAns.split(/(?<=[.!?])\s+/).slice(0, 2).join(' '),
            imageUrl: img,
            sourceUrl: d.AbstractURL || '',
          };
        }
      }
    } catch {
      // ignore
    }

    return null;
  }
}

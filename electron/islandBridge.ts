import net from "node:net";
import type {
  IslandCallStatePayload,
  IslandCommandAction,
  IslandMessagePayload,
} from "../src/types/cbshub";

const ISLAND_HOST = "127.0.0.1";
const ISLAND_PORT = 47821;
const MIN_BACKOFF_MS = 1500;
const MAX_BACKOFF_MS = 10000;

const ALLOWED_ACTIONS = new Set<IslandCommandAction>([
  "toggle_mute",
  "toggle_deafen",
  "leave_call",
  "focus_window",
  "toggle_screen_share",
]);

interface IslandBridgeCallbacks {
  onFocusWindow: () => void;
  onCommand: (action: IslandCommandAction) => void;
}

/**
 * Cliente TCP NDJSON leve para o Dynamic Island Win (127.0.0.1:47821).
 * Conecta em background com backoff exponencial e 0% de impacto na call se a Ilha estiver fechada.
 */
export class IslandBridge {
  private socket: net.Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = MIN_BACKOFF_MS;
  private stopped = false;
  private buffer = "";
  private lastStateLine: string | null = null;

  constructor(private readonly callbacks: IslandBridgeCallbacks) {}

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
  }

  public sendState(payload: IslandCallStatePayload): void {
    const line = JSON.stringify({
      type: "state",
      in_call: Boolean(payload.in_call),
      room_name: String(payload.room_name || "").slice(0, 80),
      muted: Boolean(payload.muted),
      deafened: Boolean(payload.deafened),
      screen_sharing: Boolean(payload.screen_sharing),
      participants: Array.isArray(payload.participants)
        ? payload.participants.slice(0, 12).map((p) => ({
            id: String(p.id || "").slice(0, 120),
            name: String(p.name || "").slice(0, 60),
            avatar: typeof p.avatar === "string" ? p.avatar : null,
            speaking: Boolean(p.speaking),
            muted: Boolean(p.muted),
            deafened: Boolean(p.deafened),
            screen_sharing: Boolean(p.screen_sharing),
          }))
        : [],
    });

    if (line === this.lastStateLine) return;
    this.lastStateLine = line;
    this.writeLine(line);
  }

  public sendMessage(payload: IslandMessagePayload): void {
    const line = JSON.stringify({
      type: "message",
      sender: String(payload.sender || "").slice(0, 60),
      text: String(payload.text || "").slice(0, 200),
      channel:
        typeof payload.channel === "string"
          ? payload.channel.slice(0, 80)
          : null,
      timestamp: Number.isFinite(payload.timestamp) ? payload.timestamp : 0,
    });
    this.writeLine(line);
  }

  private writeLine(line: string): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return;
    try {
      this.socket.write(`${line}\n`);
    } catch {
      // Ignora falha transitória; evento close agenda reconexão
    }
  }

  private connect(): void {
    if (this.stopped || this.socket) return;

    const sock = net.createConnection({
      host: ISLAND_HOST,
      port: ISLAND_PORT,
    });
    sock.setNoDelay(true);
    this.socket = sock;

    sock.on("connect", () => {
      this.backoffMs = MIN_BACKOFF_MS;
      this.buffer = "";
      if (this.lastStateLine) {
        this.writeLine(this.lastStateLine);
      }
    });

    sock.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const raw = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (raw) this.handleLine(raw);
        idx = this.buffer.indexOf("\n");
      }
      if (this.buffer.length > 65536) {
        this.buffer = "";
      }
    });

    const handleDisconnect = () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      sock.destroy();
      this.scheduleReconnect();
    };

    sock.on("error", handleDisconnect);
    sock.on("close", handleDisconnect);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(this.backoffMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private handleLine(raw: string): void {
    try {
      const parsed = JSON.parse(raw) as { type?: unknown; action?: unknown };
      if (parsed.type !== "command" || typeof parsed.action !== "string") return;
      const action = parsed.action as IslandCommandAction;
      if (!ALLOWED_ACTIONS.has(action)) return;

      if (action === "focus_window") {
        this.callbacks.onFocusWindow();
      } else {
        this.callbacks.onCommand(action);
      }
    } catch {
      // Ignora payload malformado
    }
  }
}

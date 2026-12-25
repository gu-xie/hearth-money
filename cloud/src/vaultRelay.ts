import { DurableObject } from "cloudflare:workers";
import { randomHex } from "./crypto";
import {
  base64ToBytes,
  bytesToBase64,
  type TunnelHttpRequestFrame,
  type TunnelHttpResponseFrame,
  type TunnelInboundFromVault,
  type TunnelSseEventFrame,
  type TunnelVaultCommandFrame,
  type TunnelVaultCommandResponseFrame,
} from "./tunnelProtocol";
import type { Env } from "./types";

const PROXY_TIMEOUT_MS = 25_000;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cookie",
  "content-length",
]);

export interface VaultRelayStatus {
  connected: boolean;
  vault_sockets: number;
  sse_clients: number;
  service: "VaultRelayDO";
  app_version: string | null;
  supports_remote_update: boolean;
}

interface VaultSocketAttachment {
  appVersion: string | null;
  supportsRemoteUpdate: boolean;
}

interface PendingRequest {
  resolve: (frame: TunnelHttpResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingCommand {
  resolve: (frame: TunnelVaultCommandResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Per-household Durable Object coordinating the persistent outbound WebSocket
 * tunnel from a household's paired Mac/Windows Privacy Vault (`hearth-vault`).
 *
 * Uses Cloudflare WebSocket Hibernation so idle vault tunnels cost near-$0
 * duration while waking immediately on browser requests.
 */
export class VaultRelayDO extends DurableObject<Env> {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive "ping" -> "pong" stays at Cloudflare's edge without waking the DO.
    if (typeof this.ctx.setWebSocketAutoResponse === "function") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  private activeVaultSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets("vault");
    for (let i = sockets.length - 1; i >= 0; i--) {
      if (sockets[i].readyState === WebSocket.OPEN) {
        return sockets[i];
      }
    }
    return sockets[sockets.length - 1] ?? null;
  }

  private readSocketAttachment(ws: WebSocket | null): VaultSocketAttachment {
    if (!ws) return { appVersion: null, supportsRemoteUpdate: false };
    try {
      const raw = (
        ws as WebSocket & { deserializeAttachment?: () => unknown }
      ).deserializeAttachment?.() as Partial<VaultSocketAttachment> | null | undefined;
      if (raw && typeof raw === "object") {
        return {
          appVersion: typeof raw.appVersion === "string" && raw.appVersion ? raw.appVersion : null,
          supportsRemoteUpdate: Boolean(raw.supportsRemoteUpdate),
        };
      }
    } catch {
      // Ignore attachment read errors.
    }
    return { appVersion: null, supportsRemoteUpdate: false };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/status") {
      const sockets = this.ctx.getWebSockets("vault");
      const active = this.activeVaultSocket();
      const meta = this.readSocketAttachment(active);
      const payload: VaultRelayStatus = {
        connected: sockets.length > 0,
        vault_sockets: sockets.length,
        sse_clients: this.sseControllers.size,
        service: "VaultRelayDO",
        app_version: meta.appVersion,
        supports_remote_update: meta.supportsRemoteUpdate,
      };
      return Response.json(payload);
    }

    if (url.pathname === "/disconnect") {
      for (const ws of this.ctx.getWebSockets("vault")) {
        try {
          ws.close(1000, "vault revoked");
        } catch {
          // Ignore close errors.
        }
      }
      this.failAllPending("vault disconnected");
      return Response.json({ ok: true });
    }

    if (url.pathname === "/tunnel/connect") {
      const upgrade = request.headers.get("upgrade");
      if (!upgrade || upgrade.toLowerCase() !== "websocket") {
        return Response.json({ error: "WebSocket upgrade required" }, { status: 426 });
      }
      // Close any superseded vault sockets so only 1 primary tunnel is active.
      for (const existing of this.ctx.getWebSockets("vault")) {
        try {
          existing.close(1012, "superseded by newer vault connection");
        } catch {
          // Ignore close errors.
        }
      }
      const appVersion =
        request.headers.get("x-hearth-vault-version")?.trim().slice(0, 32) || null;
      const capabilitiesRaw = request.headers.get("x-hearth-vault-capabilities") || "";
      const capabilities = new Set(
        capabilitiesRaw
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      const attachment: VaultSocketAttachment = {
        appVersion,
        supportsRemoteUpdate: capabilities.has("remote_update"),
      };

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, ["vault"]);
      try {
        (server as WebSocket & { serializeAttachment?: (v: unknown) => void }).serializeAttachment?.(
          attachment,
        );
      } catch {
        // Ignore if runtime does not support attachments.
      }
      this.broadcastSse({
        type: "sse_event",
        event: "relay_status",
        data: {
          connected: true,
          app_version: attachment.appVersion,
          supports_remote_update: attachment.supportsRemoteUpdate,
        },
        timestamp: new Date().toISOString(),
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/events") {
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controllerRef = controller;
          this.sseControllers.add(controller);
          const connected = this.ctx.getWebSockets("vault").length > 0;
          controller.enqueue(
            this.encoder.encode(
              `event: relay_status\ndata: ${JSON.stringify({ connected })}\n\n`,
            ),
          );
        },
        cancel: () => {
          if (controllerRef) {
            this.sseControllers.delete(controllerRef);
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    }

    if (url.pathname === "/proxy") {
      return this.handleProxy(request);
    }

    if (url.pathname === "/command") {
      return this.handleCommand(request);
    }

    return Response.json({ error: "unknown relay endpoint" }, { status: 404 });
  }

  private async handleProxy(request: Request): Promise<Response> {
    const vaultWs = this.activeVaultSocket();
    if (!vaultWs) {
      return Response.json(
        {
          error: "Your Privacy Vault is currently offline.",
          code: "vault_offline",
        },
        { status: 503 },
      );
    }

    const targetPath = request.headers.get("x-hearth-target-path") || "/";
    const targetQuery = request.headers.get("x-hearth-target-query") || "";
    const targetMethod = request.headers.get("x-hearth-target-method") || request.method;
    const userId = request.headers.get("x-hearth-user-id") || "";
    const userEmail = request.headers.get("x-hearth-user-email") || "";
    const userName = request.headers.get("x-hearth-user-name") || "";
    const userRole = request.headers.get("x-hearth-user-role") === "admin" ? "admin" : "member";

    if (!userId || !userEmail) {
      return Response.json({ error: "missing verified user headers" }, { status: 500 });
    }

    const forwardHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (!HOP_BY_HOP_HEADERS.has(lower) && !lower.startsWith("x-hearth-")) {
        forwardHeaders[lower] = value;
      }
    });

    const upperMethod = targetMethod.toUpperCase();
    const hasBody = upperMethod !== "GET" && upperMethod !== "HEAD" && request.body !== null;
    const bodyBuf = hasBody ? await request.arrayBuffer() : null;
    const requestId = `req-${randomHex(12)}`;
    const frame: TunnelHttpRequestFrame = {
      type: "http_request",
      request_id: requestId,
      method: targetMethod,
      path: targetPath,
      query: targetQuery,
      headers: forwardHeaders,
      body_base64:
        bodyBuf && bodyBuf.byteLength > 0 ? bytesToBase64(new Uint8Array(bodyBuf)) : "",
      verified_user: {
        id: userId,
        email: userEmail,
        display_name: userName || userEmail,
        role: userRole,
      },
    };

    const responsePromise = new Promise<TunnelHttpResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Privacy Vault timed out responding to request"));
      }, PROXY_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
    });

    try {
      vaultWs.send(JSON.stringify(frame));
      const respFrame = await responsePromise;
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(respFrame.headers)) {
        if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase()) && k.toLowerCase() !== "set-cookie") {
          respHeaders.set(k, v);
        }
      }
      const bytes = base64ToBytes(respFrame.body_base64);
      return new Response(bytes.byteLength > 0 ? bytes : null, {
        status: respFrame.status,
        headers: respHeaders,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "vault relay failed";
      const isTimeout = msg.includes("timed out");
      return Response.json(
        { error: msg, code: isTimeout ? "vault_timeout" : "vault_offline" },
        { status: isTimeout ? 504 : 503 },
      );
    }
  }

  private async handleCommand(request: Request): Promise<Response> {
    const vaultWs = this.activeVaultSocket();
    if (!vaultWs) {
      return Response.json(
        {
          error: "Your Privacy Vault is currently offline.",
          code: "vault_offline",
        },
        { status: 503 },
      );
    }

    let body: { command?: unknown };
    try {
      body = (await request.json()) as { command?: unknown };
    } catch {
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }

    if (body.command !== "trigger_update") {
      return Response.json({ error: "unsupported vault command" }, { status: 400 });
    }

    const requestId = `cmd-${randomHex(12)}`;
    const frame: TunnelVaultCommandFrame = {
      type: "vault_command",
      request_id: requestId,
      command: "trigger_update",
    };

    const responsePromise = new Promise<TunnelVaultCommandResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(requestId);
        reject(new Error("Privacy Vault timed out responding to command"));
      }, PROXY_TIMEOUT_MS);
      this.pendingCommands.set(requestId, { resolve, reject, timer });
    });

    try {
      vaultWs.send(JSON.stringify(frame));
      const respFrame = await responsePromise;
      return Response.json(respFrame, { status: respFrame.ok ? 200 : 409 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "vault command failed";
      const isTimeout = msg.includes("timed out");
      return Response.json(
        { error: msg, code: isTimeout ? "vault_timeout" : "vault_offline" },
        { status: isTimeout ? 504 : 503 },
      );
    }
  }

  private failAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
    for (const [id, entry] of this.pendingCommands.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pendingCommands.delete(id);
    }
  }

  private broadcastSse(frame: TunnelSseEventFrame): void {
    if (this.sseControllers.size === 0) return;
    const payload = this.encoder.encode(
      `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
    );
    for (const controller of this.sseControllers) {
      try {
        controller.enqueue(payload);
      } catch {
        this.sseControllers.delete(controller);
      }
    }
  }

  webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string") return;
    let parsed: TunnelInboundFromVault;
    try {
      parsed = JSON.parse(message) as TunnelInboundFromVault;
    } catch {
      return;
    }
    if (parsed.type === "http_response") {
      const entry = this.pending.get(parsed.request_id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(parsed.request_id);
        entry.resolve(parsed);
      }
    } else if (parsed.type === "vault_command_response") {
      const entry = this.pendingCommands.get(parsed.request_id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingCommands.delete(parsed.request_id);
        entry.resolve(parsed);
      }
    } else if (parsed.type === "sse_event") {
      this.broadcastSse(parsed);
    }
  }

  webSocketClose(_ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): void {
    if (this.ctx.getWebSockets("vault").length === 0) {
      this.failAllPending("Privacy Vault disconnected");
      this.broadcastSse({
        type: "sse_event",
        event: "relay_status",
        data: { connected: false },
        timestamp: new Date().toISOString(),
      });
    }
  }
}

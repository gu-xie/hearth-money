export interface TunnelVerifiedUser {
  id: string;
  email: string;
  display_name: string;
  role: "admin" | "member";
}

export interface TunnelHttpRequestFrame {
  type: "http_request";
  request_id: string;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  /** Base64-encoded request body (empty string when no body). */
  body_base64: string;
  verified_user: TunnelVerifiedUser;
}

export interface TunnelHttpResponseFrame {
  type: "http_response";
  request_id: string;
  status: number;
  headers: Record<string, string>;
  /** Base64-encoded response body (empty string when no body). */
  body_base64: string;
}

export interface TunnelSseEventFrame {
  type: "sse_event";
  event: string;
  data: unknown;
  timestamp: string;
}

export interface TunnelVaultCommandFrame {
  type: "vault_command";
  request_id: string;
  command: "trigger_update";
}

export interface TunnelVaultCommandResponseFrame {
  type: "vault_command_response";
  request_id: string;
  ok: boolean;
  status: string;
  current_version: string;
  target_version?: string;
  message?: string;
  error?: string;
}

export type TunnelInboundFromVault =
  | TunnelHttpResponseFrame
  | TunnelSseEventFrame
  | TunnelVaultCommandResponseFrame;
export type TunnelOutboundToVault = TunnelHttpRequestFrame | TunnelVaultCommandFrame;

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export const PAIRING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generatePairingCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normalizePairingCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

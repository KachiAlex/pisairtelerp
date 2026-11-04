import { createHmac, timingSafeEqual } from "crypto";

export interface SessionPayload {
	id: string;
	email: string;
	name?: string;
	tenantSlug?: string;
	roleId?: string;
	mcp?: boolean;
	iat?: number;
	exp?: number;
}

export function getSessionSecret(): string {
	const secret = process.env.SESSION_SECRET;
	if (secret) return secret;

	// Fail closed in production — a derived/default secret means forged sessions.
	if (process.env.NODE_ENV === "production") {
		throw new Error("SESSION_SECRET must be set in production — refusing to sign sessions with a derived secret");
	}

	// Dev-only fallback: derive a stable secret from DATABASE_URL so the app doesn't crash
	const fallback = process.env.DATABASE_URL || "fallback-dev-secret-change-me";
	console.warn("SESSION_SECRET not set — using derived fallback. Set SESSION_SECRET for proper security.");
	return createHmac("sha256", "pisairtel-session-key").update(fallback).digest("base64url");
}

function hmacSign(data: string): string {
	return createHmac("sha256", getSessionSecret()).update(data).digest("base64url");
}

function hmacVerify(data: string, signature: string): boolean {
	try {
		const expected = hmacSign(data);
		const a = Buffer.from(signature);
		const b = Buffer.from(expected);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

export function signSession(payload: SessionPayload): string {
	try {
		const str = JSON.stringify(payload);
		const encoded = typeof Buffer !== "undefined"
			? Buffer.from(str, "utf8").toString("base64url")
			: btoa(str);
		const signature = hmacSign(encoded);
		return `${encoded}.${signature}`;
	} catch (e) {
		console.error("signSession failed:", e);
		return "";
	}
}

export function verifySession(value: string): SessionPayload | null {
	try {
		if (!value) return null;

		// New format: <base64url-payload>.<hmac-signature>
		const dotIdx = value.lastIndexOf(".");
		if (dotIdx > 0) {
			const encoded = value.slice(0, dotIdx);
			const signature = value.slice(dotIdx + 1);
			if (!hmacVerify(encoded, signature)) return null;

			const json = typeof Buffer !== "undefined"
				? Buffer.from(encoded, "base64url").toString("utf8")
				: atob(encoded);
			const payload = JSON.parse(json) as SessionPayload;

			// Check expiry
			if (payload.exp && Date.now() > payload.exp) return null;
			return payload;
		}

		// Legacy fallback: unsigned base64 (for transition period, dev only)
		if (process.env.NODE_ENV !== "production") {
			let json = value;
			if (!json.trim().startsWith("{")) {
				if (typeof Buffer !== "undefined") {
					json = Buffer.from(value, "base64").toString("utf8");
				} else {
					json = atob(value);
				}
			}
			return JSON.parse(json) as SessionPayload;
		}

		return null;
	} catch (e) {
		return null;
	}
}

/**
 * Edge-runtime-safe session verification using WebCrypto (crypto.subtle).
 * Use this in middleware / edge contexts where node:crypto is unavailable.
 */
export function cookieOptions() {
	return {
		name: "pisairtel_session",
		options: {
			httpOnly: true,
			path: "/",
			sameSite: "lax",
			secure: process.env.NODE_ENV === "production",
		},
	} as const;
}

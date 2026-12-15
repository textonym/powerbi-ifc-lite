import crypto from "node:crypto";
import type { BimcollabAuthConfig } from "../types.js";

export function cleanBearerToken(raw: string): string {
    return raw.trim().replace(/^Bearer\s+/i, "").trim();
}

export function decodeJwtPayload(rawToken: string): Record<string, unknown> | null {
    try {
        const token = cleanBearerToken(rawToken);
        const parts = token.split(".");
        if (parts.length < 2) return null;
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const jsonStr = Buffer.from(padded, "base64").toString("utf8");
        return JSON.parse(jsonStr) as Record<string, unknown>;
    } catch {
        return null;
    }
}

/**
 * Best-effort decode of JWT payload to auto-extract `spaceGuid` when the user
 * pastes a BIMcollab Bearer token. Never throws on non-JWT strings.
 */
export function extractSpaceGuidFromJwt(rawToken: string): string | null {
    const payload = decodeJwtPayload(rawToken);
    if (!payload) return null;
    const candidate = payload.spaceGuid ?? payload.space_guid ?? payload.spaceId;
    return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

export function extractJwtExpiryMs(rawToken: string): number | null {
    const payload = decodeJwtPayload(rawToken);
    if (!payload || typeof payload.exp !== "number") return null;
    return payload.exp * 1000;
}

export interface PkceChallenge {
    codeVerifier: string;
    codeChallenge: string;
    state: string;
    authorizeUrl: string;
}

export function createPkceAuthorizeUrl(params: {
    spaceUrl: string;
    clientId: string;
    redirectUri: string;
    scopes?: string[];
}): PkceChallenge {
    const spaceBase = params.spaceUrl.trim().replace(/\/+$/, "");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto
        .createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
    const state = crypto.randomBytes(16).toString("hex");
    const scope = (params.scopes && params.scopes.length > 0
        ? params.scopes
        : ["openid", "profile", "offline_access", "documents_api"]
    ).join(" ");

    const url = new URL(`${spaceBase}/identity/connect/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", params.clientId.trim());
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");

    return {
        codeVerifier,
        codeChallenge,
        state,
        authorizeUrl: url.toString()
    };
}

export interface OAuthTokenResponse {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
}

export class BimcollabAuthManager {
    private config: BimcollabAuthConfig;

    constructor(config: BimcollabAuthConfig) {
        const normalized: BimcollabAuthConfig = {
            ...config,
            apiOrigin: (config.apiOrigin || "https://api.eu.bimcollab.com").trim().replace(/\/+$/, ""),
            spaceGuid: (config.spaceGuid || "").trim()
        };

        if (!normalized.spaceGuid && normalized.bearerToken) {
            normalized.spaceGuid = extractSpaceGuidFromJwt(normalized.bearerToken) ?? "";
        }
        if (!normalized.spaceGuid && normalized.accessToken) {
            normalized.spaceGuid = extractSpaceGuidFromJwt(normalized.accessToken) ?? "";
        }

        this.config = normalized;
    }

    getConfig(): BimcollabAuthConfig {
        return { ...this.config };
    }

    getApiOrigin(): string {
        return this.config.apiOrigin;
    }

    getSpaceGuid(): string {
        if (!this.config.spaceGuid) {
            throw new Error(
                "Missing BIMcollab Space GUID. Provide BIMCOLLAB_SPACE_GUID or a JWT Bearer token containing spaceGuid."
            );
        }
        return this.config.spaceGuid;
    }

    async getAccessToken(): Promise<string> {
        if (this.config.mode === "bearer") {
            const token = cleanBearerToken(this.config.bearerToken || "");
            if (!token) {
                throw new Error("BIMcollab Bearer token is empty.");
            }
            if (!this.config.spaceGuid) {
                const extracted = extractSpaceGuidFromJwt(token);
                if (extracted) this.config.spaceGuid = extracted;
            }
            return token;
        }

        // OAuth 2.0 mode: reuse cached access token if valid for > 60s
        const now = Date.now();
        if (
            this.config.accessToken &&
            this.config.expiresAt &&
            this.config.expiresAt - now > 60_000
        ) {
            return cleanBearerToken(this.config.accessToken);
        }

        if (!this.config.refreshToken) {
            if (this.config.accessToken) {
                return cleanBearerToken(this.config.accessToken);
            }
            throw new Error(
                "OAuth mode requires a refresh token (BIMCOLLAB_REFRESH_TOKEN) or an active access token."
            );
        }

        return this.refreshAccessToken();
    }

    async refreshAccessToken(): Promise<string> {
        const spaceBase = (this.config.spaceUrl || "").trim().replace(/\/+$/, "");
        if (!spaceBase) {
            throw new Error(
                "Missing BIMcollab Space URL (e.g. https://<your-space>.bimcollab.com) for OAuth token refresh."
            );
        }
        if (!this.config.clientId) {
            throw new Error("Missing BIMcollab OAuth Client ID (BIMCOLLAB_CLIENT_ID).");
        }
        if (!this.config.refreshToken) {
            throw new Error("Missing BIMcollab OAuth Refresh Token (BIMCOLLAB_REFRESH_TOKEN).");
        }

        const body = new URLSearchParams();
        body.set("grant_type", "refresh_token");
        body.set("client_id", this.config.clientId.trim());
        body.set("refresh_token", this.config.refreshToken.trim());
        if (this.config.clientSecret?.trim()) {
            body.set("client_secret", this.config.clientSecret.trim());
        }

        const tokenUrl = `${spaceBase}/identity/connect/token`;
        const resp = await fetch(tokenUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json"
            },
            body: body.toString()
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(
                `BIMcollab OAuth refresh failed (${resp.status} ${resp.statusText}): ${errText}`
            );
        }

        const json = (await resp.json()) as OAuthTokenResponse;
        if (!json.access_token) {
            throw new Error("BIMcollab OAuth token endpoint did not return access_token.");
        }

        this.config.accessToken = json.access_token;
        if (json.refresh_token) {
            this.config.refreshToken = json.refresh_token;
        }
        const expiresInSec = typeof json.expires_in === "number" ? json.expires_in : 3600;
        this.config.expiresAt = Date.now() + expiresInSec * 1000;

        if (!this.config.spaceGuid) {
            const extracted = extractSpaceGuidFromJwt(json.access_token);
            if (extracted) this.config.spaceGuid = extracted;
        }

        return json.access_token;
    }

    async exchangeAuthorizationCode(params: {
        code: string;
        redirectUri: string;
        codeVerifier?: string;
    }): Promise<OAuthTokenResponse> {
        const spaceBase = (this.config.spaceUrl || "").trim().replace(/\/+$/, "");
        if (!spaceBase || !this.config.clientId) {
            throw new Error("spaceUrl and clientId are required to exchange an authorization code.");
        }

        const body = new URLSearchParams();
        body.set("grant_type", "authorization_code");
        body.set("client_id", this.config.clientId.trim());
        body.set("code", params.code.trim());
        body.set("redirect_uri", params.redirectUri);
        if (params.codeVerifier) {
            body.set("code_verifier", params.codeVerifier);
        }
        if (this.config.clientSecret?.trim()) {
            body.set("client_secret", this.config.clientSecret.trim());
        }

        const tokenUrl = `${spaceBase}/identity/connect/token`;
        const resp = await fetch(tokenUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json"
            },
            body: body.toString()
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(
                `BIMcollab OAuth code exchange failed (${resp.status} ${resp.statusText}): ${errText}`
            );
        }

        const json = (await resp.json()) as OAuthTokenResponse;
        this.config.mode = "oauth";
        this.config.accessToken = json.access_token;
        if (json.refresh_token) {
            this.config.refreshToken = json.refresh_token;
        }
        const expiresInSec = typeof json.expires_in === "number" ? json.expires_in : 3600;
        this.config.expiresAt = Date.now() + expiresInSec * 1000;

        if (!this.config.spaceGuid && json.access_token) {
            const extracted = extractSpaceGuidFromJwt(json.access_token);
            if (extracted) this.config.spaceGuid = extracted;
        }

        return json;
    }
}

import {
    ConfidentialClientApplication,
    PublicClientApplication
} from "@azure/msal-node";
import type { SharePointAuthConfig } from "../types.js";

export interface DeviceCodePrompt {
    userCode: string;
    verificationUri: string;
    message: string;
    expiresIn: number;
}

const DELEGATED_SCOPES = ["Files.Read.All", "Sites.Read.All", "User.Read"];
const APP_ONLY_SCOPES = ["https://graph.microsoft.com/.default"];

export class SharePointAuthManager {
    private config: SharePointAuthConfig;
    private cachedToken?: string;
    private cachedExpiresAt?: number;
    private publicApp?: PublicClientApplication;
    private confidentialApp?: ConfidentialClientApplication;

    constructor(config: SharePointAuthConfig) {
        this.config = { ...config };
        if (config.accessToken) {
            this.cachedToken = config.accessToken.trim().replace(/^Bearer\s+/i, "");
            this.cachedExpiresAt = config.expiresAt;
        }
    }

    getConfig(): SharePointAuthConfig {
        return { ...this.config };
    }

    isAuthenticated(): boolean {
        if (!this.cachedToken) return false;
        if (this.cachedExpiresAt && Date.now() >= this.cachedExpiresAt - 60_000) {
            return false;
        }
        return true;
    }

    async getAccessToken(
        onDeviceCode?: (prompt: DeviceCodePrompt) => void
    ): Promise<string> {
        if (
            this.cachedToken &&
            (!this.cachedExpiresAt || this.cachedExpiresAt - Date.now() > 60_000)
        ) {
            return this.cachedToken;
        }

        if (this.config.mode === "access-token") {
            const raw = (this.config.accessToken || "").trim().replace(/^Bearer\s+/i, "");
            if (!raw) {
                throw new Error("Microsoft Graph access token is empty.");
            }
            this.cachedToken = raw;
            return raw;
        }

        const tenantId = (this.config.tenantId || "common").trim();
        const clientId = (this.config.clientId || "").trim();
        if (!clientId) {
            throw new Error(
                "Missing Entra ID Application (Client) ID (AZURE_CLIENT_ID) for SharePoint Graph auth."
            );
        }

        const authority = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}`;

        if (this.config.mode === "client-credentials") {
            const clientSecret = (this.config.clientSecret || "").trim();
            if (!clientSecret) {
                throw new Error(
                    "Missing Entra ID Client Secret (AZURE_CLIENT_SECRET) for client-credentials mode."
                );
            }
            if (!this.confidentialApp) {
                this.confidentialApp = new ConfidentialClientApplication({
                    auth: { clientId, authority, clientSecret }
                });
            }
            const result = await this.confidentialApp.acquireTokenByClientCredential({
                scopes: APP_ONLY_SCOPES
            });
            if (!result?.accessToken) {
                throw new Error("Failed to acquire Microsoft Graph token via client credentials.");
            }
            this.cachedToken = result.accessToken;
            this.cachedExpiresAt = result.expiresOn
                ? result.expiresOn.getTime()
                : Date.now() + 3600_000;
            return result.accessToken;
        }

        // Device Code Flow (delegated user sign-in)
        if (!this.publicApp) {
            this.publicApp = new PublicClientApplication({
                auth: { clientId, authority }
            });
        }

        // Try silent token acquisition from MSAL in-memory cache first
        const accounts = await this.publicApp.getTokenCache().getAllAccounts();
        if (accounts.length > 0) {
            try {
                const silent = await this.publicApp.acquireTokenSilent({
                    account: accounts[0],
                    scopes: DELEGATED_SCOPES
                });
                if (silent?.accessToken) {
                    this.cachedToken = silent.accessToken;
                    this.cachedExpiresAt = silent.expiresOn
                        ? silent.expiresOn.getTime()
                        : Date.now() + 3600_000;
                    return silent.accessToken;
                }
            } catch {
                // Fall back to interactive device code
            }
        }

        const result = await this.publicApp.acquireTokenByDeviceCode({
            scopes: DELEGATED_SCOPES,
            deviceCodeCallback: (resp) => {
                if (onDeviceCode) {
                    onDeviceCode({
                        userCode: resp.userCode,
                        verificationUri: resp.verificationUri,
                        message: resp.message,
                        expiresIn: resp.expiresIn
                    });
                } else {
                    console.log(`\n[SharePoint Sign-In] ${resp.message}\n`);
                }
            }
        });

        if (!result?.accessToken) {
            throw new Error("Microsoft Graph device code sign-in did not return an access token.");
        }
        this.cachedToken = result.accessToken;
        this.cachedExpiresAt = result.expiresOn
            ? result.expiresOn.getTime()
            : Date.now() + 3600_000;
        return result.accessToken;
    }
}

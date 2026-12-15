export type BimcollabAuthMode = "bearer" | "oauth";

export interface BimcollabAuthConfig {
    mode: BimcollabAuthMode;
    apiOrigin: string; // e.g. https://api.eu.bimcollab.com
    spaceGuid: string;
    // Bearer mode
    bearerToken?: string;
    // OAuth 2.0 mode
    spaceUrl?: string; // e.g. https://myspace.bimcollab.com
    clientId?: string;
    clientSecret?: string;
    refreshToken?: string;
    accessToken?: string;
    expiresAt?: number; // epoch ms
}

export interface BimcollabProject {
    projectId: string;
    name: string;
    locationId?: string;
    projectNumber?: string;
}

export interface BimcollabProjectPhase {
    projectPhaseId: string;
    name: string;
    projectId?: string;
}

export interface BimcollabCompany {
    companyId: string;
    name: string;
}

export interface BimcollabDiscipline {
    disciplineId: string;
    name: string;
    code?: string;
}

export interface BimcollabDocumentSummary {
    documentId: string;
    documentNumber: string;
    fileName: string;
    latestVersionNumber?: string;
    manufacturerId?: string;
    discipline?: string;
    modifiedDate?: string;
    archived?: boolean;
}

export interface UploadTokenResponse {
    preSignedUploadUrl: string;
    blobName: string;
}

export interface CommitDocumentPayload {
    blobName: string;
    documentNumber: string;
    fileName: string;
    versionNumber: string;
    documentDate: string; // YYYY-MM-DD
    versionDate: string; // YYYY-MM-DD
    manufacturerId?: string;
    disciplineId?: string;
    description?: string;
    status?: string;
    [key: string]: unknown;
}

export interface UploadTargetOptions {
    projectId: string;
    projectPhaseId?: string;
    manufacturerId?: string;
    disciplineId?: string;
    documentDate?: string;
    versionDate?: string;
    description?: string;
    /** Optional explicit documentNumber override (only recommended for single-file upload) */
    documentNumber?: string;
    /** Optional explicit versionNumber override; if omitted, smart upsert computes next version */
    versionNumber?: string;
    /** Smart upsert: match existing documents and increment versionNumber (default: true) */
    smartUpsert?: boolean;
    /** If true, simulates the upload without calling upload-tokens / blob PUT / commit */
    dryRun?: boolean;
    /** Extra custom metadata fields merged into the commit payload */
    extraMetadata?: Record<string, unknown>;
}

export interface UploadProgressEvent {
    fileName: string;
    source: "local" | "sharepoint";
    stage:
        | "queued"
        | "downloading"
        | "checking-existing"
        | "requesting-token"
        | "uploading-blob"
        | "committing"
        | "done"
        | "error";
    percent: number;
    message: string;
    action?: "create" | "new-version" | "dry-run";
    documentNumber?: string;
    versionNumber?: string;
    documentId?: string;
    error?: string;
}

export interface UploadResult {
    fileName: string;
    source: "local" | "sharepoint";
    success: boolean;
    action: "create" | "new-version" | "dry-run";
    documentNumber: string;
    versionNumber: string;
    blobName?: string;
    documentId?: string;
    sizeBytes: number;
    durationMs: number;
    error?: string;
}

export type SharePointAuthMode = "device-code" | "client-credentials" | "access-token";

export interface SharePointAuthConfig {
    mode: SharePointAuthMode;
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
    accessToken?: string;
    expiresAt?: number;
}

export interface SharePointSite {
    id: string;
    displayName: string;
    name: string;
    webUrl: string;
}

export interface SharePointDrive {
    id: string;
    name: string;
    driveType?: string;
    webUrl?: string;
}

export interface SharePointItem {
    id: string;
    name: string;
    isFolder: boolean;
    isIfc: boolean;
    size: number;
    lastModifiedDateTime?: string;
    webUrl?: string;
    driveId: string;
    parentPath?: string;
}

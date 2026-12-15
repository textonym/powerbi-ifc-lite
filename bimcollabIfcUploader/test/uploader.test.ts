import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
    BimcollabAuthManager,
    cleanBearerToken,
    extractSpaceGuidFromJwt
} from "../src/bimcollab/auth.js";
import {
    BimcollabClient,
    deriveDocumentNumber,
    findMatchingDocument,
    incrementVersionNumber
} from "../src/bimcollab/client.js";
import { decodeMulterFilename } from "../src/server.js";
import { SharePointAuthManager } from "../src/sharepoint/auth.js";
import { SharePointClient, encodeGraphSharingUrl } from "../src/sharepoint/client.js";
import { uploadFilesToBimcollab } from "../src/uploader.js";

function makeFakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${header}.${body}.sig`;
}

function startMockServer(
    handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string }> {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(Buffer.from(c)));
            req.on("end", () => handler(req, Buffer.concat(chunks), res));
        });
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

describe("BIMcollab Auth & Version Helpers", () => {
    it("cleans Bearer prefix and extracts spaceGuid from JWT", () => {
        const jwt = makeFakeJwt({ spaceGuid: "11111111-2222-3333-4444-555555555555" });
        assert.equal(cleanBearerToken(`  Bearer   ${jwt}  `), jwt);
        assert.equal(
            extractSpaceGuidFromJwt(`Bearer ${jwt}`),
            "11111111-2222-3333-4444-555555555555"
        );
    });

    it("increments common versionNumber formats", () => {
        assert.equal(incrementVersionNumber(undefined), "1");
        assert.equal(incrementVersionNumber("1"), "2");
        assert.equal(incrementVersionNumber("09"), "10");
        assert.equal(incrementVersionNumber("v2"), "v3");
        assert.equal(incrementVersionNumber("1.0"), "2.0");
        assert.equal(incrementVersionNumber("1.2"), "1.3");
        assert.equal(incrementVersionNumber("A"), "B");
    });

    it("derives clean document numbers from IFC filenames", () => {
        assert.equal(deriveDocumentNumber("ARC-Building-01.ifc"), "ARC-Building-01");
        assert.equal(deriveDocumentNumber("STR_Bridge.IFCZIP"), "STR_Bridge");
    });

    it("encodes SharePoint sharing URLs for Microsoft Graph /shares", () => {
        const encoded = encodeGraphSharingUrl("https://contoso.sharepoint.com/sites/bim/model.ifc");
        assert.ok(encoded.startsWith("u!"));
        assert.ok(!encoded.includes("="));
        assert.ok(!encoded.includes("/"));
        assert.ok(!encoded.includes("+"));
    });

    it("recovers UTF-8 German umlauts from Multer Latin-1 filenames and matches NFC/NFD docs", () => {
        const original = "STK_PA1_LS_LS_3D_3_P_Lärmschutzwand_Brücke_Öffnung_001.ifc";
        const mojibake = Buffer.from(original, "utf8").toString("latin1");
        assert.notEqual(mojibake, original);
        assert.equal(decodeMulterFilename(mojibake), original);
        assert.equal(decodeMulterFilename(original), original);

        const nfdExisting = original.normalize("NFD");
        const matched = findMatchingDocument(
            [
                {
                    documentId: "doc-umlaut",
                    documentNumber: deriveDocumentNumber(nfdExisting),
                    fileName: nfdExisting,
                    latestVersionNumber: "1"
                }
            ],
            original
        );
        assert.equal(matched?.documentId, "doc-umlaut");

        // Also match when existing documentNumber includes .ifc or differs from fileName
        const matchedByStem = findMatchingDocument(
            [
                {
                    documentId: "doc-stem",
                    documentNumber: "DOC-999",
                    fileName: "STK_PA1_LS_LS_3D_3_P_Lärmschutzwand_001.ifczip",
                    latestVersionNumber: undefined
                }
            ],
            "STK_PA1_LS_LS_3D_3_P_Lärmschutzwand_001.ifc"
        );
        assert.equal(matchedByStem?.documentId, "doc-stem");
    });
});

describe("End-to-End 3-Step Upload & Smart Upsert", () => {
    it("uploads local IFC via 3-step flow and increments version on smart upsert", async () => {
        const spaceGuid = "aaaa1111-bbbb-2222-cccc-333333333333";
        const projectId = "proj-99";
        const jwt = makeFakeJwt({ spaceGuid });

        let blobPutHeaders: http.IncomingHttpHeaders = {};
        let blobPutBody = Buffer.alloc(0);
        const committedPayloads: Array<Record<string, unknown>> = [];

        const { server: blobServer, baseUrl: blobBase } = await startMockServer(
            (req, body, res) => {
                if (req.method === "PUT" && req.url === "/container/blob-abc.ifc?sig=xyz") {
                    blobPutHeaders = req.headers;
                    blobPutBody = body;
                    res.writeHead(201);
                    res.end();
                    return;
                }
                res.writeHead(404);
                res.end();
            }
        );

        const { server: apiServer, baseUrl: apiBase } = await startMockServer(
            (req, body, res) => {
                const url = req.url || "";
                const authHeader = req.headers.authorization;
                if (authHeader !== `Bearer ${jwt}`) {
                    res.writeHead(401, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "unauthorized" }));
                    return;
                }

                if (
                    req.method === "GET" &&
                    url.startsWith(`/spaces/${spaceGuid}/documents/v1/projects/${projectId}/documents`)
                ) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify([
                            {
                                documentId: "doc-existing-1",
                                documentNumber: "ARC-Model",
                                manufacturerId: "comp-77",
                                latestVersion: {
                                    fileName: "ARC-Model.ifc",
                                    versionNumber: "2"
                                }
                            }
                        ])
                    );
                    return;
                }

                if (
                    req.method === "POST" &&
                    url ===
                        `/spaces/${spaceGuid}/documents/v1/projects/${projectId}/documents/upload-tokens`
                ) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify({
                            preSignedUploadUrl: `${blobBase}/container/blob-abc.ifc?sig=xyz`,
                            blobName: "blob-abc.ifc"
                        })
                    );
                    return;
                }

                if (
                    req.method === "PUT" &&
                    url === `/spaces/${spaceGuid}/documents/v1/projects/${projectId}/documents`
                ) {
                    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
                    committedPayloads.push(parsed);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ documentId: "doc-committed-1" }));
                    return;
                }

                res.writeHead(404);
                res.end();
            }
        );

        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bc-test-"));
        const existingMatchFile = path.join(tmpDir, "ARC-Model.ifc");
        const newFile = path.join(tmpDir, "MEP-Model.ifc");
        const ifcContent = Buffer.from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
        await fs.promises.writeFile(existingMatchFile, ifcContent);
        await fs.promises.writeFile(newFile, ifcContent);

        try {
            const auth = new BimcollabAuthManager({
                mode: "bearer",
                apiOrigin: apiBase,
                spaceGuid: "", // verify auto-extraction from JWT
                bearerToken: `Bearer ${jwt}`
            });
            const client = new BimcollabClient(auth);

            const results = await uploadFilesToBimcollab({
                bimcollab: client,
                inputs: [
                    { source: "local", filePath: existingMatchFile, fileName: "ARC-Model.ifc" },
                    { source: "local", filePath: newFile, fileName: "MEP-Model.ifc" }
                ],
                target: { projectId, smartUpsert: true }
            });

            assert.equal(results.length, 2);
            assert.equal(results[0].success, true);
            assert.equal(results[0].action, "new-version");
            assert.equal(results[0].versionNumber, "3");
            assert.equal(results[1].success, true);
            assert.equal(results[1].action, "create");
            assert.equal(results[1].versionNumber, "1");

            // Verify Step 2 blob PUT had NO Authorization header and proper Azure BlockBlob headers
            assert.equal(blobPutHeaders.authorization, undefined);
            assert.equal(blobPutHeaders["content-type"], "application/octet-stream");
            assert.equal(blobPutHeaders["x-ms-blob-type"], "BlockBlob");
            assert.deepEqual(blobPutBody, ifcContent);

            // Verify Step 3 commit payloads
            assert.equal(committedPayloads.length, 2);
            assert.equal(committedPayloads[0].documentNumber, "ARC-Model");
            assert.equal(committedPayloads[0].versionNumber, "3");
            assert.equal(committedPayloads[0].manufacturerId, "comp-77");
            assert.equal(committedPayloads[1].documentNumber, "MEP-Model");
            assert.equal(committedPayloads[1].versionNumber, "1");
        } finally {
            blobServer.close();
            apiServer.close();
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });

    it("streams SharePoint IFC via Microsoft Graph into BIMcollab 3-step upload", async () => {
        const spaceGuid = "dddd1111-eeee-2222-ffff-333333333333";
        const projectId = "proj-sp";
        const jwt = makeFakeJwt({ spaceGuid });
        const spIfcBytes = Buffer.from("ISO-10303-21;\n/* SharePoint IFC */\nEND-ISO-10303-21;\n");
        let uploadedBlob = Buffer.alloc(0);

        const { server: graphServer, baseUrl: graphBase } = await startMockServer(
            (req, _body, res) => {
                if (req.url === "/drives/drive-1/items/item-42/content") {
                    res.writeHead(200, {
                        "Content-Type": "application/octet-stream",
                        "Content-Length": String(spIfcBytes.byteLength)
                    });
                    res.end(spIfcBytes);
                    return;
                }
                res.writeHead(404);
                res.end();
            }
        );

        const { server: apiServer, baseUrl: apiBase } = await startMockServer(
            (req, body, res) => {
                const url = req.url || "";
                if (req.method === "GET" && url.includes("/documents")) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end("[]");
                    return;
                }
                if (req.method === "POST" && url.endsWith("/upload-tokens")) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(
                        JSON.stringify({
                            preSignedUploadUrl: `${apiBase}/blob-target`,
                            blobName: "sp-blob-42.ifc"
                        })
                    );
                    return;
                }
                if (req.method === "PUT" && url === "/blob-target") {
                    uploadedBlob = body;
                    res.writeHead(201);
                    res.end();
                    return;
                }
                if (req.method === "PUT" && url.endsWith("/documents")) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ documentId: "sp-doc-42" }));
                    return;
                }
                res.writeHead(404);
                res.end();
            }
        );

        try {
            const bcClient = new BimcollabClient(
                new BimcollabAuthManager({
                    mode: "bearer",
                    apiOrigin: apiBase,
                    spaceGuid,
                    bearerToken: jwt
                })
            );
            const spClient = new SharePointClient(
                new SharePointAuthManager({
                    mode: "access-token",
                    accessToken: "fake-graph-token"
                }),
                graphBase
            );

            const results = await uploadFilesToBimcollab({
                bimcollab: bcClient,
                sharepoint: spClient,
                inputs: [
                    {
                        source: "sharepoint",
                        driveId: "drive-1",
                        itemId: "item-42",
                        fileName: "Bridge-Deck.ifc"
                    }
                ],
                target: { projectId }
            });

            assert.equal(results.length, 1);
            assert.equal(results[0].success, true);
            assert.equal(results[0].documentId, "sp-doc-42");
            assert.deepEqual(uploadedBlob, spIfcBytes);
        } finally {
            graphServer.close();
            apiServer.close();
        }
    });
});

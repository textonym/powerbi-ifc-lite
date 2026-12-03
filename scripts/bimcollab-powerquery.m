// ============================================================================
// BIMcollab Nexus Documents API v1 -> Power BI IFC-Lite Visual (Power Query M)
// ============================================================================
// Paste this into Power BI Desktop:
//   Home -> Get Data -> Blank Query -> Advanced Editor
//
// Outputs 3 columns:
//   - ModelName  -> drag to visual's "Model Name (Power Query)" field well
//   - ChunkIndex -> drag to visual's "Chunk Index (Power Query)" field well
//   - ChunkData  -> drag to visual's "Model Data Chunk (Base64)" field well
// ============================================================================

let
    // 1. Configure your BIMcollab Nexus connection
    SpaceGuid   = "<YOUR_SPACE_GUID>",
    RawToken    = "<PASTE_FRESH_BEARER_TOKEN_HERE>",
    ProjectId   = "<YOUR_PROJECT_ID>",
    MaxModels   = 5,                                       // Start with 3-5 models, then increase
    ChunkSize   = 30000,                                   // Safe under Power BI's 32,766-char cell limit

    CleanToken  = if Text.StartsWith(Text.Trim(RawToken), "Bearer ")
                  then Text.Trim(Text.Range(Text.Trim(RawToken), 7))
                  else Text.Trim(RawToken),
    ApiOrigin   = "https://api.eu.bimcollab.com",
    SpacePath   = "spaces/" & SpaceGuid & "/documents/v1/",
    Headers     = [
        Authorization = "Bearer " & CleanToken,
        #"bimcollab-space-guid" = SpaceGuid
    ],

    // 2. Fetch document list from the selected project
    //    (Using full endpoint URL so Power BI's Anonymous credential test
    //     does not probe https://api.eu.bimcollab.com root, which returns 502)
    DocsJson = Json.Document(
        Web.Contents(
            ApiOrigin & "/" & SpacePath & "projects/" & ProjectId & "/documents",
            [
                Query   = [ limit = "200" ],
                Headers = Headers
            ]
        )
    ),
    DocsTable = Table.FromList(DocsJson, Splitter.SplitByNothing(), {"Doc"}),
    Expanded  = Table.ExpandRecordColumn(DocsTable, "Doc", {"documentId", "documentNumber", "latestVersion"}),
    WithFile  = Table.AddColumn(
        Expanded,
        "ModelName",
        each try Record.Field([latestVersion], "fileName") otherwise [documentNumber],
        type text
    ),

    // 3. Keep only .ifc and .ifczip files (limit to MaxModels for fast initial load)
    IfcOnly = Table.FirstN(
        Table.SelectRows(
            WithFile,
            each [ModelName] <> null
                and (Text.EndsWith(Text.Lower([ModelName]), ".ifc")
                     or Text.EndsWith(Text.Lower([ModelName]), ".ifczip"))
        ),
        MaxModels
    ),

    // 4. Download each file via 2-step pre-signed downloadUrl, gzip plain .ifc, and Base64-chunk
    DownloadAndChunk = (docId as text, fileName as text) as table =>
        let
            dlMeta    = Json.Document(
                            Web.Contents(
                                ApiOrigin & "/" & SpacePath & "documents/" & docId & "/download",
                                [
                                    Headers = Headers
                                ]
                            )
                        ),
            dlUrl     = Record.Field(dlMeta, "downloadUrl"),
            rawBytes  = Web.Contents(dlUrl),
            // .ifczip is already ZIP-compressed; gzip-compress plain .ifc to shrink ~5x
            payload   = if Text.EndsWith(Text.Lower(fileName), ".ifczip")
                        then rawBytes
                        else Binary.Compress(rawBytes, Compression.GZip),
            b64       = Binary.ToText(payload, BinaryEncoding.Base64),
            totalLen  = Text.Length(b64),
            numChunks = Number.RoundUp(totalLen / ChunkSize),
            indices   = if numChunks > 0 then {0 .. numChunks - 1} else {},
            chunksTbl = Table.FromList(
                            List.Transform(
                                indices,
                                (i) => [
                                    ChunkIndex = i,
                                    ChunkData  = Text.Range(b64, i * ChunkSize, List.Min({ChunkSize, totalLen - i * ChunkSize}))
                                ]
                            ),
                            Splitter.SplitByNothing(),
                            {"Rec"}
                        ),
            expandedChunks = Table.ExpandRecordColumn(chunksTbl, "Rec", {"ChunkIndex", "ChunkData"})
        in
            expandedChunks,

    WithChunks = Table.AddColumn(IfcOnly, "Chunks", each DownloadAndChunk([documentId], [ModelName])),
    FinalTable = Table.ExpandTableColumn(
        Table.SelectColumns(WithChunks, {"ModelName", "Chunks"}),
        "Chunks",
        {"ChunkIndex", "ChunkData"}
    ),
    Typed = Table.TransformColumnTypes(
        FinalTable,
        {{"ModelName", type text}, {"ChunkIndex", Int64.Type}, {"ChunkData", type text}}
    )
in
    Typed

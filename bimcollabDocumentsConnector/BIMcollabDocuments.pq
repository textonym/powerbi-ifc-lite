[Version = "1.0.1.0"]
section BIMcollabDocuments;

// ============================================================================
// BIMcollab Nexus Documents API v1 — Custom Connector for Power BI (.mez)
// ============================================================================
// Pulls project lists, document metadata, and Base64-chunked .ifc / .ifczip
// models directly from BIMcollab Nexus Documents API v1 with zero CORS or
// Anonymous root-URL probe errors (ManualCredentials = true).
//
// Outputs:
//   - "IFC Models (Chunked)" -> ModelName | ChunkIndex | ChunkData
//     Bind these 3 columns to the IFC-Lite 3D BIM Viewer custom visual!
//   - "Documents Metadata"   -> documentId | documentNumber | fileName | ...
// ============================================================================

ApiOriginDefault = "https://api.eu.bimcollab.com";
ChunkSizeDefault = 30000; // Safe under Power BI's 32,766-char cell limit

[DataSource.Kind = "BIMcollabDocuments", Publish = "BIMcollabDocuments.Publish"]
shared BIMcollabDocuments.Contents =
    let
        SpaceGuid.Type = Text.Type meta [
            Documentation.FieldCaption = "Space GUID",
            Documentation.FieldDescription = "Your BIMcollab Nexus Space GUID (UUID from your BIMcollab space)",
            Documentation.SampleValues = {"00000000-0000-0000-0000-000000000000"}
        ],
        MaxModels.Type = Number.Type meta [
            Documentation.FieldCaption = "Max IFC Models per Project",
            Documentation.FieldDescription = "Limit how many .ifc / .ifczip files are downloaded per project (default: 5)",
            Documentation.SampleValues = {5}
        ],
        ApiOrigin.Type = Text.Type meta [
            Documentation.FieldCaption = "API Origin (Optional)",
            Documentation.FieldDescription = "Regional BIMcollab API origin (default: https://api.eu.bimcollab.com)",
            Documentation.SampleValues = {"https://api.eu.bimcollab.com"}
        ],
        ContentsType = type function (
            spaceGuid as SpaceGuid.Type,
            optional maxModelsPerProject as MaxModels.Type,
            optional apiOrigin as ApiOrigin.Type
        ) as table meta [
            Documentation.Name = "BIMcollab Nexus Documents (IFC)",
            Documentation.LongDescription = "Connects to BIMcollab Nexus Documents API v1 and loads .ifc / .ifczip models as Base64 chunks for the IFC-Lite 3D Viewer."
        ]
    in
        Value.ReplaceType(BIMcollabDocuments.Impl, ContentsType);

// Data Source Kind definition
// Currently uses Key auth (paste your Bearer token). Once devsupport@bimcollab.com
// issues a production Documents API client_id, swap Authentication to OAuth PKCE.
BIMcollabDocuments = [
    TestConnection = (dataSourcePath) =>
        let
            json = Json.Document(dataSourcePath),
            spaceGuid = json[spaceGuid]
        in
            {"BIMcollabDocuments.Contents", spaceGuid},
    Authentication = [
        Key = [
            KeyLabel = "Bearer Token",
            Label = "BIMcollab Bearer Token"
        ]
    ],
    Label = "BIMcollab Nexus Documents"
];

BIMcollabDocuments.Publish = [
    Beta = true,
    Category = "Online Services",
    ButtonText = { "BIMcollab Nexus Documents", "Load IFC / IFCZIP models from BIMcollab Nexus Documents API v1" },
    LearnMoreUrl = "https://helpcenter.bimcollab.com/en/articles/870999-getting-started-with-the-documents-api",
    SourceImage = BIMcollabDocuments.Icons,
    SourceTypeImage = BIMcollabDocuments.Icons
];

BIMcollabDocuments.Icons = [
    Icon16 = { Extension.Contents("icon16.png"), Extension.Contents("icon20.png"), Extension.Contents("icon24.png"), Extension.Contents("icon32.png") },
    Icon32 = { Extension.Contents("icon32.png"), Extension.Contents("icon40.png"), Extension.Contents("icon48.png"), Extension.Contents("icon64.png") }
];

// ----------------------------------------------------------------------------
// Core Implementation & Navigation Table
// ----------------------------------------------------------------------------

GetAuthHeaders = (spaceGuid as text) as record =>
    let
        rawKey = Extension.CurrentCredential()[Key],
        trimmed = Text.Trim(rawKey),
        cleanToken = if Text.StartsWith(trimmed, "Bearer ") or Text.StartsWith(trimmed, "bearer ")
                     then Text.Trim(Text.Range(trimmed, 7))
                     else trimmed
    in
        [
            Authorization = "Bearer " & cleanToken,
            #"bimcollab-space-guid" = Text.Trim(spaceGuid),
            Accept = "application/json"
        ];

BIMcollabDocuments.Impl = (
    spaceGuid as text,
    optional maxModelsPerProject as number,
    optional apiOrigin as text
) as table =>
    let
        origin = if apiOrigin <> null and Text.Trim(apiOrigin) <> ""
                 then Text.TrimEnd(Text.Trim(apiOrigin), "/")
                 else ApiOriginDefault,
        cap = if maxModelsPerProject <> null and maxModelsPerProject > 0
              then maxModelsPerProject
              else 5,
        headers = GetAuthHeaders(spaceGuid),
        projectsUrl = origin & "/spaces/" & Text.Trim(spaceGuid) & "/documents/v1/projects?limit=200",
        projectsJson = Json.Document(
            Web.Contents(
                projectsUrl,
                [
                    Headers = headers,
                    ManualCredentials = true
                ]
            )
        ),
        projectsTbl = Table.FromList(projectsJson, Splitter.SplitByNothing(), {"Project"}),
        expanded = Table.ExpandRecordColumn(projectsTbl, "Project", {"projectId", "name", "locationId"}),
        navRows = Table.AddColumn(
            expanded,
            "Data",
            each BuildProjectNav(origin, Text.Trim(spaceGuid), [projectId], [name], cap, headers),
            type table
        ),
        withMeta = Table.AddColumn(
            Table.AddColumn(
                Table.AddColumn(navRows, "ItemKind", each "Folder", type text),
                "ItemName", each "Folder", type text
            ),
            "IsLeaf", each false, type logical
        ),
        renamed = Table.RenameColumns(
            Table.SelectColumns(withMeta, {"projectId", "name", "Data", "ItemKind", "ItemName", "IsLeaf"}),
            {{"projectId", "Key"}, {"name", "Name"}}
        )
    in
        ToNavigationTable(renamed);

BuildProjectNav = (
    origin as text,
    spaceGuid as text,
    projectId as text,
    projectName as text,
    maxModels as number,
    headers as record
) as table =>
    let
        nav = #table(
            {"Key", "Name", "Data", "ItemKind", "ItemName", "IsLeaf"},
            {
                {
                    "ifc_models",
                    "IFC Models (Chunked for 3D Visual)",
                    LoadProjectIfcChunks(origin, spaceGuid, projectId, projectName, maxModels, headers),
                    "Table",
                    "Table",
                    true
                },
                {
                    "documents_metadata",
                    "Documents Metadata",
                    LoadProjectDocumentsMetadata(origin, spaceGuid, projectId, projectName, headers),
                    "Table",
                    "Table",
                    true
                }
            }
        )
    in
        ToNavigationTable(nav);

FetchProjectDocs = (origin as text, spaceGuid as text, projectId as text, headers as record) as table =>
    let
        url = origin & "/spaces/" & spaceGuid & "/documents/v1/projects/" & projectId & "/documents?limit=200",
        docsJson = Json.Document(
            Web.Contents(
                url,
                [
                    Headers = headers,
                    ManualCredentials = true
                ]
            )
        ),
        tbl = if List.Count(docsJson) > 0
              then Table.FromList(docsJson, Splitter.SplitByNothing(), {"Doc"})
              else #table({"Doc"}, {}),
        expanded = if Table.RowCount(tbl) > 0
                   then Table.ExpandRecordColumn(
                       tbl,
                       "Doc",
                       {"documentId", "documentNumber", "modifiedDate", "archived", "latestVersion"}
                   )
                   else #table({"documentId", "documentNumber", "modifiedDate", "archived", "latestVersion"}, {}),
        withFile = Table.AddColumn(
            expanded,
            "ModelName",
            each try Record.Field([latestVersion], "fileName") otherwise [documentNumber],
            type text
        )
    in
        withFile;

LoadProjectDocumentsMetadata = (
    origin as text,
    spaceGuid as text,
    projectId as text,
    projectName as text,
    headers as record
) as table =>
    let
        docs = FetchProjectDocs(origin, spaceGuid, projectId, headers),
        withProject = Table.AddColumn(docs, "ProjectName", each projectName, type text),
        selected = Table.SelectColumns(withProject, {"ProjectName", "documentId", "documentNumber", "ModelName", "modifiedDate", "archived"})
    in
        Table.TransformColumnTypes(
            selected,
            {
                {"ProjectName", type text},
                {"documentId", type text},
                {"documentNumber", type text},
                {"ModelName", type text},
                {"modifiedDate", type text},
                {"archived", type logical}
            }
        );

LoadProjectIfcChunks = (
    origin as text,
    spaceGuid as text,
    projectId as text,
    projectName as text,
    maxModels as number,
    headers as record
) as table =>
    let
        docs = FetchProjectDocs(origin, spaceGuid, projectId, headers),
        ifcOnly = Table.FirstN(
            Table.SelectRows(
                docs,
                each [ModelName] <> null
                    and (Text.EndsWith(Text.Lower([ModelName]), ".ifc")
                         or Text.EndsWith(Text.Lower([ModelName]), ".ifczip"))
            ),
            maxModels
        ),
        downloadAndChunk = (docId as text, fileName as text) as table =>
            let
                dlMetaUrl = origin & "/spaces/" & spaceGuid & "/documents/v1/documents/" & docId & "/download",
                dlMeta = Json.Document(
                    Web.Contents(
                        dlMetaUrl,
                        [
                            Headers = headers,
                            ManualCredentials = true
                        ]
                    )
                ),
                dlUrl = Record.Field(dlMeta, "downloadUrl"),
                rawBytes = Web.Contents(dlUrl, [ ManualCredentials = true ]),
                payload = if Text.EndsWith(Text.Lower(fileName), ".ifczip")
                          then rawBytes
                          else Binary.Compress(rawBytes, Compression.GZip),
                b64 = Binary.ToText(payload, BinaryEncoding.Base64),
                totalLen = Text.Length(b64),
                numChunks = Number.RoundUp(totalLen / ChunkSizeDefault),
                indices = if numChunks > 0 then {0 .. numChunks - 1} else {},
                chunksTbl = Table.FromList(
                    List.Transform(
                        indices,
                        (i) => [
                            ChunkIndex = i,
                            ChunkData = Text.Range(
                                b64,
                                i * ChunkSizeDefault,
                                List.Min({ChunkSizeDefault, totalLen - i * ChunkSizeDefault})
                            )
                        ]
                    ),
                    Splitter.SplitByNothing(),
                    {"Rec"}
                ),
                expanded = Table.ExpandRecordColumn(chunksTbl, "Rec", {"ChunkIndex", "ChunkData"})
            in
                expanded,
        withChunks = Table.AddColumn(ifcOnly, "Chunks", each downloadAndChunk([documentId], [ModelName])),
        withProject = Table.AddColumn(withChunks, "ProjectName", each projectName, type text),
        finalTbl = if Table.RowCount(withProject) > 0
                   then Table.ExpandTableColumn(
                       Table.SelectColumns(withProject, {"ProjectName", "ModelName", "Chunks"}),
                       "Chunks",
                       {"ChunkIndex", "ChunkData"}
                   )
                   else #table({"ProjectName", "ModelName", "ChunkIndex", "ChunkData"}, {})
    in
        Table.TransformColumnTypes(
            finalTbl,
            {
                {"ProjectName", type text},
                {"ModelName", type text},
                {"ChunkIndex", Int64.Type},
                {"ChunkData", type text}
            }
        );

ToNavigationTable = (tbl as table) as table =>
    let
        tableType = Value.Type(tbl),
        newTableType = Type.AddTableKey(tableType, {"Key"}, true) meta [
            NavigationTable.NameColumn = "Name",
            NavigationTable.DataColumn = "Data",
            NavigationTable.ItemKindColumn = "ItemKind",
            Preview.DelayColumn = "ItemName",
            NavigationTable.IsLeafColumn = "IsLeaf"
        ]
    in
        Value.ReplaceType(tbl, newTableType);

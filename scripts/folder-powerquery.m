// ============================================================================
// Local Folder (.ifc / .ifczip) -> Power BI IFC-Lite Visual (Power Query M)
// ============================================================================
// Zero HTTP auth prompts, zero CORS, persists models right inside your .pbix!
// Pair with sync-bimcollab.ps1 to pull fresh models from BIMcollab Nexus.
// ============================================================================

let
    FolderPath = "C:\BIMcollabModels",
    ChunkSize  = 30000,

    Source = Folder.Files(FolderPath),
    IfcOnly = Table.SelectRows(
        Source,
        each Text.Lower([Extension]) = ".ifc" or Text.Lower([Extension]) = ".ifczip"
    ),

    ChunkFile = (rawBytes as binary, ext as text) as table =>
        let
            payload   = if Text.Lower(ext) = ".ifczip"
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
            expanded  = Table.ExpandRecordColumn(chunksTbl, "Rec", {"ChunkIndex", "ChunkData"})
        in
            expanded,

    WithChunks = Table.AddColumn(IfcOnly, "Chunks", each ChunkFile([Content], [Extension])),
    Renamed    = Table.RenameColumns(Table.SelectColumns(WithChunks, {"Name", "Chunks"}), {{"Name", "ModelName"}}),
    Expanded   = Table.ExpandTableColumn(Renamed, "Chunks", {"ChunkIndex", "ChunkData"}),
    Typed      = Table.TransformColumnTypes(
        Expanded,
        {{"ModelName", type text}, {"ChunkIndex", Int64.Type}, {"ChunkData", type text}}
    )
in
    Typed

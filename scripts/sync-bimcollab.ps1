<#
.SYNOPSIS
  Downloads all .ifc / .ifczip models from a BIMcollab Nexus project into a local folder
  so you can load them into Power BI either via our visual's "+ Folder" button or
  via Power Query Folder.Files() (with zero CORS or Power Query TestConnection issues).
#>
param(
    [Parameter(Mandatory=$true)]
    [string]$SpaceGuid,
    [Parameter(Mandatory=$true)]
    [string]$ProjectId,
    [Parameter(Mandatory=$true)]
    [string]$BearerToken,
    [string]$OutDir      = "C:\BIMcollabModels",
    [int]$MaxModels      = 10
)

$cleanToken = ($BearerToken.Trim() -replace '^(?i)Bearer\s+', '').Trim()
$baseUrl    = "https://api.eu.bimcollab.com/spaces/$SpaceGuid/documents/v1"
$headers    = @{
    "Authorization"        = "Bearer $cleanToken"
    "bimcollab-space-guid" = $SpaceGuid
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Write-Host "Listing documents in project $ProjectId ..."
$docs = Invoke-RestMethod -Uri "$baseUrl/projects/$ProjectId/documents?limit=200" -Headers $headers
$ifcDocs = $docs | Where-Object {
    $fn = if ($_.latestVersion.fileName) { $_.latestVersion.fileName } else { $_.documentNumber }
    $fn -match '\.(ifc|ifczip)$'
} | Select-Object -First $MaxModels

Write-Host "Found $($ifcDocs.Count) IFC/IFCZIP models (cap=$MaxModels). Downloading to $OutDir ..."
foreach ($doc in $ifcDocs) {
    $dl = Invoke-RestMethod -Uri "$baseUrl/documents/$($doc.documentId)/download" -Headers $headers
    $safeName = ($dl.fileName -replace '[\\/:*?"<>|]', '_')
    $outPath  = Join-Path $OutDir $safeName
    Write-Host "  Downloading $safeName ..."
    Invoke-WebRequest -Uri $dl.downloadUrl -OutFile $outPath -UseBasicParsing
}

Write-Host "Done! Open Power BI and either click '+ Folder' on the visual or refresh folder-powerquery.m."

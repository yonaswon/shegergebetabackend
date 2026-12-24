param(
    [string]$ReleaseId = (Get-Date -Format 'yyyyMMdd-HHmmss'),
    [string]$SshTarget = 'root@213.136.67.52',
    [string]$IdentityFile = (Join-Path $HOME '.ssh\hexa_vps'),
    [string]$BackendRepo = '',
    [int]$DrainSeconds = 10,
    [switch]$SkipTests,
    [switch]$AllowUnpushedBackend
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (!$BackendRepo) { $BackendRepo = Join-Path $repoRoot '.tools\deploy\backend' }
$BackendRepo = (Resolve-Path -LiteralPath $BackendRepo).Path
if ($ReleaseId -notmatch '^[A-Za-z0-9._-]+$') { throw 'ReleaseId may only contain letters, numbers, dot, dash and underscore.' }
if ($DrainSeconds -lt 0) { throw 'DrainSeconds cannot be negative.' }

function Invoke-Ssh([string]$RemoteCommand) {
    & ssh -i $IdentityFile -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 $SshTarget $RemoteCommand
    if ($LASTEXITCODE -ne 0) { throw 'SSH command failed' }
}
function Copy-ToRemote([string]$LocalPath, [string]$RemotePath) {
    & scp -i $IdentityFile -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 $LocalPath "${SshTarget}:${RemotePath}"
    if ($LASTEXITCODE -ne 0) { throw "Could not upload $LocalPath" }
}

Push-Location $repoRoot
try {
    $dirty = @(git -C $BackendRepo status --porcelain)
    if ($dirty.Count -gt 0) {
        throw "The backend export repository has uncommitted changes:`n$($dirty -join "`n")`nCommit the reviewed export before deploying."
    }
    $commit = (git -C $BackendRepo rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[0-9a-f]{7,64}$') { throw 'Could not read the backend commit.' }
    if (!$AllowUnpushedBackend) {
        $onRemote = @(git -C $BackendRepo branch -r --contains $commit)
        if ($LASTEXITCODE -ne 0 -or $onRemote.Count -eq 0) {
            throw "Backend commit $commit is not on origin. Push it first or pass -AllowUnpushedBackend explicitly."
        }
    }
    if (!$SkipTests) {
        Write-Host 'Running Node tests before packaging the backend release...'
        & npm.cmd test
        if ($LASTEXITCODE -ne 0) { throw 'Tests failed. Nothing was deployed.' }
    }

    & ssh -i $IdentityFile -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 $SshTarget 'test -f /opt/shegergebeta/bluegreen/active && test -f /etc/systemd/system/shegergebeta@.service' 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Blue/green is not configured on the VPS. Run deploy/bluegreen-setup.sh first.' }

    $archive = Join-Path $repoRoot ".tools\deploy\backend-$ReleaseId.tar.gz"
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    & git -C $BackendRepo archive --format=tar.gz -o $archive HEAD
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $archive)) { throw 'Could not archive the backend release.' }
    $digest = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $remoteArchive = "/opt/shegergebeta/downloads/$ReleaseId.tar.gz"
    Write-Host "Uploading backend $ReleaseId ($commit)..."
    Copy-ToRemote $archive $remoteArchive
    Copy-ToRemote (Join-Path $PSScriptRoot 'bluegreen-deploy.sh') '/root/sheger-bluegreen-deploy.sh'
    Invoke-Ssh "DRAIN_SECONDS=$DrainSeconds bash /root/sheger-bluegreen-deploy.sh '$ReleaseId' '$digest'"
    Write-Host ''
    Write-Host "Backend release deployed without downtime: $ReleaseId"
    Write-Host "Commit: $commit"
    Write-Host "Archive SHA-256: $digest"
    Write-Host "Remote archive: $remoteArchive"
} finally {
    Pop-Location
}

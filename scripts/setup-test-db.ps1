$ErrorActionPreference = 'Stop'

$configPath = Join-Path (Get-Location) '.env.test.local'
$clusterPath = Join-Path $env:LOCALAPPDATA 'TwiggyGenie\pg-test-cluster'
$port = 55439

if (Test-Path -LiteralPath $configPath) {
  throw '.env.test.local already exists; refusing to overwrite it.'
}
if (Test-Path -LiteralPath $clusterPath) {
  throw "The dedicated test cluster already exists at $clusterPath; refusing to initialize over it."
}
if (Test-NetConnection 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue) {
  throw "Port $port is already in use; refusing to connect to or alter that service."
}

$postgresRoot = Join-Path $env:ProgramFiles 'PostgreSQL'
$initdb = Get-ChildItem -Path $postgresRoot -Filter initdb.exe -Recurse -ErrorAction SilentlyContinue |
  Sort-Object FullName -Descending |
  Select-Object -First 1
if (-not $initdb) {
  throw "PostgreSQL initdb.exe was not found under $postgresRoot. Install PostgreSQL 16 or newer first."
}

$bin = Split-Path $initdb.FullName
$pgCtl = Join-Path $bin 'pg_ctl.exe'
$createdb = Join-Path $bin 'createdb.exe'
foreach ($tool in @($pgCtl, $createdb)) {
  if (-not (Test-Path -LiteralPath $tool)) { throw "Required PostgreSQL tool is missing: $tool" }
}

$parent = Split-Path $clusterPath
[void][IO.Directory]::CreateDirectory($parent)
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$password = -join ($bytes | ForEach-Object { $_.ToString('x2') })
$rng.Dispose()

$dataPath = Join-Path $clusterPath 'data'
$passwordFile = Join-Path $parent ('twiggy-pg-password-' + [guid]::NewGuid().ToString('N') + '.txt')
$logPath = Join-Path $clusterPath 'postgres.log'
[IO.File]::WriteAllText($passwordFile, $password, [Text.Encoding]::ASCII)
$started = $false

try {
  & $initdb.FullName -D $dataPath -U twiggy --pwfile $passwordFile --auth=scram-sha-256 --encoding=UTF8 --no-locale
  if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE" }

  & $pgCtl -D $dataPath -l $logPath -o "-h 127.0.0.1 -p $port" -w start
  if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed with exit code $LASTEXITCODE" }
  $started = $true

  $env:PGPASSWORD = $password
  foreach ($database in @('twiggy_test', 'twiggy_eval')) {
    & $createdb -h 127.0.0.1 -p $port -U twiggy $database
    if ($LASTEXITCODE -ne 0) { throw "Could not create dedicated database $database" }
  }

  $connectionPassword = [uri]::EscapeDataString($password)
  $contents = @(
    "TEST_DATABASE_URL=postgresql://twiggy:$connectionPassword@127.0.0.1:$port/twiggy_test"
    "EVAL_DATABASE_URL=postgresql://twiggy:$connectionPassword@127.0.0.1:$port/twiggy_eval"
  ) -join "`n"
  [IO.File]::WriteAllText($configPath, "$contents`n", [Text.Encoding]::ASCII)
  Write-Output "Dedicated test/eval databases are ready. Configuration saved to $configPath."
  Write-Output "Cluster data is stored under $clusterPath; stop it with pg_ctl when finished."
} catch {
  if ($started) {
    & $pgCtl -D $dataPath -m fast -w stop | Out-Null
  }
  throw
} finally {
  Remove-Item -LiteralPath $passwordFile -Force -ErrorAction SilentlyContinue
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

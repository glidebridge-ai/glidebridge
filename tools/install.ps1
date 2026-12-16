# One-line install (Windows PowerShell 5.1 or PowerShell 7):
#   irm https://raw.githubusercontent.com/glidebridge-ai/glidebridge/main/tools/install.ps1 | iex
# Downloads the newest published (non-draft) Glidebridge release, checks the
# installer against that release's SHA256SUMS.txt, then runs the per-user setup.
# No administrator rights. The installer is unsigned; the checksum proves the
# file is the one the release lists, not who published it.
& {
  $ErrorActionPreference = 'Stop'
  $repo = 'glidebridge-ai/glidebridge'
  $headers = @{ 'User-Agent' = 'glidebridge-install'; 'Accept' = 'application/vnd.github+json' }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $release = Invoke-RestMethod -Headers $headers -Uri "https://api.github.com/repos/$repo/releases?per_page=10" |
    Where-Object { -not $_.draft } | Select-Object -First 1
  if (-not $release) { throw 'No published Glidebridge release was found.' }
  $setup = $release.assets | Where-Object { $_.name -match '^Glidebridge-[0-9]+\.[0-9]+\.[0-9]+-Setup-x64\.exe$' } | Select-Object -First 1
  $sums = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
  if (-not $setup -or -not $sums) { throw "Release $($release.tag_name) has no installer or SHA256SUMS.txt." }

  $dir = Join-Path ([IO.Path]::GetTempPath()) ('glidebridge-' + [guid]::NewGuid())
  New-Item -ItemType Directory -Path $dir | Out-Null
  try {
    $exe = Join-Path $dir $setup.name
    $sumFile = Join-Path $dir 'SHA256SUMS.txt'
    Write-Host "Downloading Glidebridge $($release.tag_name)..."
    Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri $setup.browser_download_url -OutFile $exe
    Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri $sums.browser_download_url -OutFile $sumFile

    $line = Get-Content -LiteralPath $sumFile | Where-Object { $_ -match ('^[0-9a-f]{64}\s+\*?' + [regex]::Escape($setup.name) + '$') } | Select-Object -First 1
    if (-not $line) { throw "$($setup.name) is not listed in SHA256SUMS.txt." }
    $expected = ($line -split '\s+')[0]
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { throw "Checksum mismatch for $($setup.name): expected $expected, got $actual. Nothing was installed." }

    Write-Host "Verified $($setup.name) ($actual). Installing for this user..."
    $process = Start-Process -FilePath $exe -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Setup exited with code $($process.ExitCode)." }
    Write-Host 'Done. Open "Glidebridge Offline Demo" from Start before trying the live app.'
  } finally {
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

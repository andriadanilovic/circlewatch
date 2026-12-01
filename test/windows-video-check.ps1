# Plays a test video in CircleWatch on Windows in several ways and screenshots each,
# to check the movie's picture actually shows. Run by .github/workflows/windows-video-check.yml.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
New-Item -ItemType Directory -Force out | Out-Null

vendor/ffmpeg/ffmpeg.exe -hide_banner -loglevel error -y -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=60" `
  -f lavfi -i "sine=frequency=440:duration=60" -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest out/test.mkv
$movie = (Resolve-Path out/test.mkv).Path

function Shot($name) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("out/$name.png")
}

$variants = @(
  @{ name = 'a-old-hidden-window'; env = @{ CIRCLEWATCH_MPV_HIDE = '1' } },
  @{ name = 'b-fixed'; env = @{} },
  @{ name = 'c-separate-window'; env = @{ CIRCLEWATCH_PLAYER = 'window' } },
  @{ name = 'd-fixed-no-dcomp'; env = @{ CIRCLEWATCH_DCOMP = 'off' } }
)
foreach ($v in $variants) {
  $env:CIRCLEWATCH_TEST_PLAY = $movie
  $env:CIRCLEWATCH_SERVER = 'ws://127.0.0.1:9'
  $env:CIRCLEWATCH_MPV_LOG = (Join-Path (Resolve-Path out) "$($v.name)-mpv.log")
  foreach ($k in @('CIRCLEWATCH_MPV_HIDE', 'CIRCLEWATCH_PLAYER', 'CIRCLEWATCH_DCOMP')) { Remove-Item "env:$k" -ErrorAction SilentlyContinue }
  foreach ($k in $v.env.Keys) { Set-Item "env:$k" $v.env[$k] }
  $p = Start-Process -FilePath node_modules/electron/dist/electron.exe -ArgumentList '.', "--user-data-dir=$(Join-Path $env:RUNNER_TEMP $v.name)" -PassThru
  Start-Sleep -Seconds 14
  Shot $v.name
  Write-Host "$($v.name): screenshot taken"
  Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  Get-Process mpv -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 2
}

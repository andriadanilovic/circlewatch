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
  # A small copy printed into the log (the log is readable even where downloads aren't).
  $small = New-Object System.Drawing.Bitmap $bmp, 480, 270
  $ms = New-Object System.IO.MemoryStream
  $small.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Host "IMAGE-BEGIN $name"
  Write-Host ([Convert]::ToBase64String($ms.ToArray()))
  Write-Host "IMAGE-END $name"
  # How colourful is the screen? The test video is bright colour bars; a black picture isn't.
  $colourful = 0; $samples = 0
  for ($x = 0; $x -lt $small.Width; $x += 6) {
    for ($y = 0; $y -lt $small.Height; $y += 6) {
      $c = $small.GetPixel($x, $y); $samples++
      $max = [Math]::Max($c.R, [Math]::Max($c.G, $c.B)); $min = [Math]::Min($c.R, [Math]::Min($c.G, $c.B))
      if ($max - $min -gt 80) { $colourful++ }
    }
  }
  Write-Host ("RESULT {0}: {1:N0}% of the screen is strongly coloured" -f $name, (100 * $colourful / $samples))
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

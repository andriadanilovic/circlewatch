# CircleWatch

Watch movies together, each on your own PC, in full quality. One person hosts a movie file, friends join with a room code, the file copies to them, and playback stays in sync.

## Status

- [x] Step 1: Start → Host → Lobby screens, room codes, joining
- [x] Step 2: BitTorrent-style sharing: 1 MB pieces, everyone passes on what they have (rarest
  first), every piece checked against the host's SHA-256 fingerprint, resumes after interruptions.
  Copies are saved in `Videos/CircleWatch`.
- [x] Streaming: **Original** (play while the pieces arrive) or **1080p** (the host's PC converts
  to 1080p in 4-second chunks with ffmpeg, using the graphics card when it can). The room pauses
  automatically if someone's stream needs to catch up.
- [x] Step 3: synced playback with mpv: 3-second countdown, anyone can play/pause/seek for everyone,
  automatic drift correction (small drifts: slight speed change; over 0.6 s: jump). Guests of a
  live stream (PCs and phones) get a full timeline too: their jumps move the host's player, so
  everyone sees them live. The host's player shares the movie's length with the room for this.
- [x] Step 5: Windows installer (with mpv) built automatically on GitHub; tag `v*` to publish a release
- [x] Chat and people sidebar in the player (T or the chat button)
- [x] Phones: a web app at the room server's address (`/join/ROOM-CODE`). Phones can join and
  host. They watch the 1080p version (the host's PC makes one automatically when a phone joins an
  Original room), or the original file when the phone can play it (MP4/MOV/WebM). Phones only
  download, never share on. iPhones need iOS 17.1+.
- [x] **Stream = live screen share** (like Discord's Go Live): the host plays the movie in their
  own player; CircleWatch shares that window and the PC's sound with everyone (PCs and phones) in
  **Original** quality or **1080p**. Nobody copies the file. **Download first** is still there.
  (The older file-streaming modes still work for rooms that phones host.)
- [x] The host can start a movie alone; friends who join later come straight in.
- [x] Stream sound is only the movie player's (Windows process capture, `native/movie-audio.cpp`), so voice chat on the host's PC isn't sent back to friends.
- [x] The player is always mpv's own window (drawing into an Electron window stayed black on some
  graphics cards). By default it takes the app window's place and size, and the app window steps
  aside until the movie closes; **Play in a separate window** in the lobby keeps both open.
- [x] The player uses CircleWatch's own controls (`app/mpv-ui/circlewatch-ui.lua`, replacing
  mpv's stock bar): room status, LIVE badge, chat bubbles, typing a chat message (T or the chat
  button) and the start countdown. Set `CIRCLEWATCH_MPV_STOCK_UI=1` for mpv's original controls.
- [x] In-app updates: the **Check for updates** button at the top downloads a new release and
  restarts into it (installed app only).

## Install

Download `CircleWatch-Setup-x.y.z.exe` from the [Releases page](https://github.com/andriadanilovic/circlewatch/releases).
Windows will warn that the app is from an unknown publisher (it isn't code-signed): click
**More info → Run anyway**.

## Releasing an update

1. Raise `version` in `package.json` (e.g. `0.4.1`) and commit.
2. Push a matching tag: `git tag v0.4.1 && git push origin main v0.4.1`.
3. GitHub builds the installer and attaches it, `latest.yml` and the `.blockmap` to the release.
4. Installed apps (0.4.0 and newer) see it within a couple of hours, or straight away with
   **Check for updates**: one click downloads it, **Restart to update** installs it.

Server or phone-app changes only need a push to `main` (Render redeploys the room server).

## Room server

Runs free on Render (`render.yaml`). It sleeps after 15 minutes without anyone in a room,
so the first launch after a while can take up to a minute to connect.

## Run it locally

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
```

The app connects to the online room server (`app/config.json`). To use a local server instead,
start it in one terminal and set `CIRCLEWATCH_SERVER=ws://localhost:8080` before `npm start`:

```bash
npm run server
```

For playback you also need [mpv](https://mpv.io/installation/): either installed on your PC,
or `mpv.exe` (Windows) placed in `vendor/mpv/`. The installer (step 5) will bundle it.

Start the app in another (run it twice to try hosting and joining on one PC):

```bash
npm start
```

Run the server tests:

```bash
npm test
```

## Player shortcuts

Space: play/pause for everyone · ← →: jump 10 s for everyone · T: chat · F or double-click: full
screen · Esc: leave full screen · M: mute · ↑ ↓: volume (player window)

## Phones

Open `https://<room server>/join/ROOM-CODE`, or open the room server's address and type the room
code. Nothing to install; it can also be added to the home screen.

## Layout

- `app/`: the Electron desktop app (`main.js` = window and file access, `renderer/` = the screens)
- `server/`: the small room server (room codes, members, chat, message relay; never carries the movie). It also serves the phone app.
- `web/`: the phone web app
- `test/`: tests

## Safety

- Nothing received from another PC is ever run. Friends' apps only save the one movie file, and only if it's a video (`.mkv`, `.mp4`, …); anything else is refused.
- The host's app only reads the one file the host picked. Nobody can browse anyone's PC.
- The direct PC-to-PC connection is always encrypted (WebRTC).
- The room server limits wrong room-code guesses (10 per 10 minutes per address).
- The host can remove someone from the room; they can't rejoin that room.

## Third-party software

The Windows installer bundles [ffmpeg](https://ffmpeg.org) (a GPL build from
[BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds); source at https://ffmpeg.org/download.html)
and [mpv](https://mpv.io) (a build from
[shinchiro/mpv-winbuild-cmake](https://github.com/shinchiro/mpv-winbuild-cmake)), licensed under
the GPL-2.0-or-later. Its source code is available at https://github.com/mpv-player/mpv.

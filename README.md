# CircleWatch

Watch movies together, each on your own PC, in full quality. One person hosts a movie file, friends join with a room code, the file copies to them, and playback stays in sync.

## Status

- [x] Step 1: Start → Host → Lobby screens, room codes, joining
- [x] Step 2: copy the movie from the host to friends (direct PC-to-PC), with progress rings.
  Friends' copies are saved in `Videos/CircleWatch` and resume if interrupted.
- [x] Step 3: synced playback with mpv: 3-second countdown, anyone can play/pause/seek for everyone,
  automatic drift correction (small drifts: slight speed change; over 0.6 s: jump)
- [ ] Step 4: sidebar with chat and sync status
- [ ] Step 5: Windows/Mac installers built automatically on GitHub

## Run it locally

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
```

Start the room server in one terminal:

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

Space or K: play/pause for everyone · ← →: jump 10 s · F or double-click: full screen ·
Esc: leave full screen · M: mute · ↑ ↓: volume · C: subtitles

## Layout

- `app/`: the Electron desktop app (`main.js` = window and file access, `renderer/` = the screens)
- `server/`: the small room server (room codes, members, message relay; never carries the movie)
- `test/`: tests

## Safety

- Nothing received from another PC is ever run. Friends' apps only save the one movie file, and only if it's a video (`.mkv`, `.mp4`, …); anything else is refused.
- The host's app only reads the one file the host picked. Nobody can browse anyone's PC.
- The direct PC-to-PC connection is always encrypted (WebRTC).
- The room server limits wrong room-code guesses (10 per 10 minutes per address).
- The host can remove someone from the room; they can't rejoin that room.

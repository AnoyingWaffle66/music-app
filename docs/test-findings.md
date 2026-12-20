# Test findings

Problems the frontend tests turned up in the app itself (not in the tests).
Each one has a test marked `it.fails` (Vitest, desktop) or `it.failing`
(Jest, mobile): it passes while the bug is there and fails once it's fixed.
When that happens, change it to a plain `it` and delete the entry here.

## Desktop

### Moving to a server hides the "deleted songs didn't reach the server" warning

`apps/desktop/src/peer/move-to-server.ts`: when sending the deleted songs list
to the server fails, `moveToServer` shows a toast saying so and then goes on.
A moment later it shows "Moved to the server…". The toast store holds only
one toast (`notify` replaces it), so the warning is gone before it's drawn.
The person never learns that the songs deleted on their other devices weren't
copied to the server.

Test: `peer/move-to-server.test.ts` › "leaves the deleted-list warning on screen".

Possible fixes: put the warning into the final toast ("Moved to the server,
but the deleted songs list didn't arrive…"), or let the toast store queue
messages.

### "More options" doesn't close its menu on rows that can be dragged

`apps/desktop/src/components/queue/queue.tsx` and
`apps/desktop/src/components/track-list/TrackList.tsx`: the "More options"
button is supposed to toggle its menu ("The 'More options' button toggles"),
and on fixed rows it does. On rows that can be dragged (queued and upcoming
songs in the queue, and songs in a list you can reorder, like a playlist),
pressing the button first runs the row's `onPointerDown` drag start, which
closes the menu (`setOpenMenu(null)`). The click that follows finds no menu
open and opens it again. Clicking the button a second time therefore leaves
the menu open. Escape or clicking elsewhere still closes it.

Tests: `components/queue/queue.test.tsx` › "closes a draggable row's menu with
its More options button", and `components/track-list/TrackList.test.tsx` ›
"closes a reorderable row's menu with its More options button".

Possible fix: in `handleDragStart`, skip `setOpenMenu(null)` when the press
lands on a button (the same check `useRowDrag` makes before starting a drag),
or close the menu only once the drag actually starts.

## Mobile

### The player still shows "playing" for a moment after its last song is deleted

`apps/mobile/src/playback/controller.ts`: when the song that's playing is
removed (deleted) and nothing comes after it, `removeTrack` clears the
native playlist and sets `wantsPlaying = false`, but leaves `pendingPlaying`
(the "playing" shown right after a tap, until the native player confirms it)
as it was. The snapshot then says `playing: true` with no song, so the play
button shows Pause for up to 1.5 s, until the pending timer clears it.
`reset()` clears `pendingPlaying` and `pendingPosition`; this branch doesn't.

Test: `src/playback/controller.test.ts` › "stops showing it as playing at
once when the last song goes".

Possible fix: in that branch of `removeTrack`, also set `pendingPlaying` and
`pendingPosition` to null (as `reset()` does).

### A failed fetch ahead leaves an unhandled promise rejection

`apps/mobile/src/playback/song-cache.ts`: `fetchSong` returns two promises
for each download, `file` and `playable` (`Promise.race([streaming, file])`,
what the player can start from). `ensureSong(track, { ahead: true })` hands
back only `file`, so when a fetch ahead fails (the next or previous song
while offline, or a song for an offline playlist), `playable` rejects with
nothing handling it. React Native reports that as an unhandled promise
rejection (a warning in development builds) every time a prefetch fails.

Test: `src/playback/song-cache.test.ts` › "handles every promise a failed
fetch ahead leaves behind".

Possible fix: mark `playable` as handled where it's made, e.g.
`pending.playable.catch(() => {})` before storing it in `inFlight` (callers
that await it still see the error).

### Closing the pairing screen quickly leaves device discovery on

`apps/mobile/src/peer/peer-session.ts`: `watchPairableDevices` polls for
devices showing a code. Its returned stop function turns discovery off
(outside peer mode), but a poll already in flight carries on: once
`startPeerNode()` resolves, it calls `Core.setPeerDiscovery(true)` and asks
for the pairable list again. Closing the screen while the node is still
starting (the first poll) therefore leaves discovery on, which keeps
Android's multicast lock held and keeps looking for devices until the app
next goes to the background.

Test: `src/peer/peer-session.test.ts` › "stops looking for devices when
stopped while the first poll is still starting".

Possible fix: check `stopped` again after `await startPeerNode()` (and
before setting `pairable`).

### Stopping the app doesn't stop waiting to restore the queue

`apps/mobile/src/app-start.ts`: when the library is empty at start,
`restoreWhenLibraryLoads` subscribes to the library store and restores the
saved queue once songs appear. The function `startApp()` returns (the root
layout's effect cleanup) stops everything else but not this subscription.
If the effect runs again before the library loads (a remount, Fast Refresh
in development), each run leaves a listener, and the queue is restored
once per listener when the songs arrive.

Test: `src/app-start.test.ts` › "stops waiting to restore the queue when
stopped".

Possible fix: have `restoreWhenLibraryLoads` return its unsubscribe (a no-op
when it restored at once) and call it in `startApp`'s cleanup.

### "Waiting for Spotify…" never shows while connecting Spotify

`apps/mobile/src/app/spotify.tsx`: while the Spotify login is open, the
Connect button's title changes to "Waiting for Spotify…", but the button is
also `busy`, and `Button` (`src/ui/Button.tsx`) draws a spinner instead of
its title while busy. So the words never appear: the user sees a spinner
and a Cancel button, with nothing saying the app is waiting for the login
in the browser.

Test: `src/app-tests/spotify-screen.test.tsx` › "says it's waiting for
Spotify".

Possible fix: drop `busy` from that button (keep it disabled while
connecting) so its title shows, or have `Button` show a busy title next to
the spinner.

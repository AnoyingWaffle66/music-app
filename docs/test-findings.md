# Test findings

Problems the frontend tests turned up in the app itself (not in the tests).
Each one has a test marked `it.fails`: it passes while the bug is there and
fails once it's fixed. When that happens, change it to a plain `it` and
delete the entry here.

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

# Slither Observer

## Quick Summary

Run JavaScript snippets in your browser to inspect its WebSocket traffic for whatever you want 👀

**Quick links:** [Protocol reference](protocol.md) · [Reverse engineering notes](#reverse-engineering-notes) · [Installation](#installation-in-chrome)

> [!NOTE]
> The game client handles the WebSocket connection, the challenge, the movement rules and rendering.

| File | Purpose |
| --- | --- |
| [slither_browser.js](slither_browser.js) | WebSocket observer and manual controls for understanding message exchanges. |
| [protocol.md](protocol.md) | Message mappings and formats inferred from the supplied JavaScript. |

## Safety Disclaimer

- **Run only code you trust and have reviewed.** Browser snippets execute in the game page’s JavaScript context and can interact with its active session.
- **Check the game and server rules first.** Automated play or custom protocol messages may be prohibited. Use these tools only where permitted, as prohibited use may lead to account or access restrictions.
- **Treat raw sends as live actions.** `sendHex()` sends your bytes directly over the active game connection. Incorrect payloads may cause unintended actions or disconnect your session. Read [Raw Message Safety](#raw-message-safety) before using it.
- **Review captures before sharing them.** Check exported logs for connection details, identifiers or other sensitive information and redact anything that should remain private.

## Installation in Chrome

1. Open your usual Slither page.
2. Open Developer Tools with **F12**.
3. Under **Sources → Snippets**, create a **New snippet**. The panel may be hidden in the additional tabs menu.
4. Copy the entire contents of your chosen JavaScript file into the snippet.
5. Run it with **Ctrl + Enter**.

A snippet runs in the page’s JavaScript context. The procedure is described in the [official Chrome DevTools documentation](https://developer.chrome.com/docs/devtools/javascript/snippets).

## Observing and Sending Messages

The observer attaches to the current `/slither` connection and to future connections created by the game in the same tab. To capture startup traffic, install it **before clicking Play**. If installed during a game, it only observes subsequent exchanges.

```javascript
slitherWS.status();
slitherWS.last(20);
```

| Command | Effect |
| --- | --- |
| `slitherWS.status()` | Shows the URL, connection state, known version and message counts. |
| `slitherWS.direction(90)` | Requests a direction: 0° right, 90° down, 180° left, 270° up. |
| `slitherWS.boost(true)` / `slitherWS.boost(false)` | Requests that boost be enabled or disabled through the client. |
| `slitherWS.sendHex("FB")` | Sends exactly the binary byte `FB`; an application-level ping in protocol version ≥ 5. Read [Raw Message Safety](#raw-message-safety) before using it. |
| `slitherWS.last(20)` | Displays the latest messages and returns their records. |
| `slitherWS.watch(true)` / `slitherWS.watch(false)` | Enables or disables continuous console output without stopping capture. |
| `slitherWS.clear()` | Clears the stored messages. The total message count remains cumulative. |
| `slitherWS.export()` | Downloads the stored history as JSON. |
| `slitherWS.stop()` | Detaches the observer without closing the game’s connection. |

### Raw Message Safety

**Use `sendHex()` only with a payload whose meaning and format you have verified.** It sends the supplied bytes directly over the active game WebSocket.

A valid hexadecimal string can still encode an invalid or unintended game command. The meaning of the bytes depends on the protocol version. Unknown or malformed payloads may trigger unintended game actions, be rejected by the server or disconnect your session.

Check the known protocol version with `slitherWS.status()` and consult [protocol.md](protocol.md) before sending. If the version is unknown, verify it first. The `FB` example is documented as an application-level ping for protocol versions ≥ 5.

Use `direction()` and `boost()` for ordinary controls. Avoid sending arbitrary bytes or repeatedly sending raw messages.

### Capture Contents

- `C -> S`: client to server; `S -> C`: server to client.
- The history retains the **500 most recent messages**, with a maximum of **64 KiB per message**. A partial capture is marked `truncated: true`.
- The console shows a **64-byte** preview; the export contains the retained bytes and recognized command names.
- The raw data includes any application-level message batches. The script identifies commands after splitting those batches.
- Messages sent or received before installation, the HTTP handshake and WebSocket frame headers are not captured by this tool.

## Reverse Engineering Notes

The protocol mapping was derived from **static analysis of the supplied game client JavaScript**. Message identifiers and data formats were inferred from that source and documented in [protocol.md](protocol.md).

The browser tools use the client’s exposed state and controls, including `window.ws`, `slither`, `slithers`, `foods`, `xm`, `ym` and `setAcceleration()`. The existing client continues to handle the connection, the challenge and normal movement updates.

The optional WebSocket observer supports further investigation by recording incoming and outgoing application messages. Installing it before clicking **Play** allows startup exchanges to be captured. These captures can be used to compare actual traffic with the inferred protocol mapping.

**Live validation is still required.** The mapping comes from source analysis. This release has not been validated in an actual game on the server.

## Troubleshooting

| Message or symptom (messages translated into English) | What to do |
| --- | --- |
| `No /slither connection in window.ws. Start a game in this tab.` | Make sure the snippet is running in the game’s tab. Then start a game. |
| `The game connection is not open; no message was sent.` | Check `slitherWS.status()` and wait for an open connection before sending. |
| `This page does not expose the variables from the supplied client.` | The page or client version differs from the analyzed source; the script needs to be adapted. |
| The `.js` file will not download. | Use the supplied `.txt` copy and copy its contents or extract the file from the `.zip` archive. |

## Compatibility and Validation

The scripts target the variables exposed by the supplied JavaScript. A different page or client version may require changes to the scripts.

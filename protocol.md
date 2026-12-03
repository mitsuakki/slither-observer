# Reverse Engineering the slither.io WebSocket Protocol

A technical walkthrough of how I analyzed the slither.io JavaScript client, reconstructed its binary messages and built a browser-based WebSocket observer to inspect the protocol.

> **Status: reverse engineered from client-side JavaScript, not an official protocol specification.** The original analysis is dated **3 December 2026** and identifies client build **291** (`0x0123`) in the login packet. Packet layouts, lengths and version branches below are derived from that source. I have **not** verified this release against a successful live game session. Where I show hexadecimal traffic, it is illustrative rather than a recorded server capture unless explicitly stated otherwise.

**Project:** [README](README.md) · [Browser observer](slither_browser.js)

## Contents

1. [What I was trying to understand](#1-what-i-was-trying-to-understand)
2. [Reverse engineering approach](#2-reverse-engineering-approach)
3. [WebSocket transport and server discovery](#3-websocket-transport-and-server-discovery)
4. [How to split the binary messages](#4-how-to-split-the-binary-messages)
5. [Connection, challenge and login](#5-connection-challenge-and-login)
6. [Messages sent by the client](#6-messages-sent-by-the-client)
7. [The 44 server commands](#7-the-44-server-commands)
8. [Decoding world updates](#8-decoding-world-updates)
9. [Stateful decoding and pitfalls](#9-stateful-decoding-and-pitfalls)
10. [Inspecting the protocol in the browser](#10-inspecting-the-protocol-in-the-browser)
11. [Examples and troubleshooting](#11-examples-and-troubleshooting)
12. [Evidence, limitations and references](#12-evidence-limitations-and-references)

## 1. What I was trying to understand

slither.io runs its game in the browser, but its on-the-wire messages are compact binary packets rather than a human-readable JSON API. My goal was to understand **how the existing client discovers servers, establishes a game session and translates WebSocket bytes into visible changes** such as snake movement, food, scores and the minimap.

The central idea is simple: **the browser client must already know how to parse the protocol**. Instead of guessing packet formats from random traffic, I treated the provided JavaScript as the primary source of truth for what that *client* sends and expects. I then documented the inferred layouts and implemented a small observer that runs inside the existing game tab.

This is a protocol investigation, **not an autonomous player or standalone client**. The browser remains responsible for the game connection, challenge handling and rendering.

### Conventions

| Term | Meaning |
| --- | --- |
| `C -> S` / `S -> C` | Client to server / server to client |
| `u8`, `u16`, `u24` | Unsigned integers taking 1, 2 or 3 bytes |
| `BE` | Big-endian; most significant byte first |
| `L` | Application packet length, **including** its command byte |
| `dlen` | Payload length after the command: `L - 1` |
| `V` | Application protocol version received in server command `a` |
| `ID` | Usually a 2-byte entity identifier |
| `36`, `61`, `FB` | Hexadecimal bytes, not decimal values |
| `JS L7695` | Line reference into the analyzed JavaScript snapshot |

**Evidence labels:** **Source** means directly read or written by the supplied code. **Inferred** means a layout or numerical rule derived from that code. **Unverified** means actual server behavior was not established by the available evidence.

A WebSocket **message** can carry more than one game **packet**. WebSocket frame opcodes and game command bytes are separate layers.

## 2. Reverse engineering approach

This is the reconstruction workflow supported by the analyzed source and the observer design. It explains the methodology without claiming that every possible live experiment was performed.

### Step 1: Identify the network entry points

I searched the client for construction of `WebSocket` objects, URL paths and connection handlers. Three distinct services stood out:

| Endpoint used by the client | Purpose | Source |
| --- | --- | --- |
| `https://slither.io/i80124.txt` | HTTP server discovery | JS L11842 |
| `ws://IP:80/ptc` | Application-level latency probes | JS L10935 |
| `ws://IP:PORT/slither` | Actual game session | JS L7692 |

This matters because bytes have to be interpreted in the context of **which connection** they came from. A `70` byte on `/ptc` is a latency probe or response, not necessarily a game command.

### Step 2: Follow the send and receive paths

On the outgoing side, I traced the code that builds binary arrays and calls `ws.send()`. On the incoming side, I followed `ws.onmessage()` to its packet splitter and the central `gotPacket()` dispatch logic. Those two paths revealed the command bytes, byte ordering and how much state the decoder keeps between messages.

Key entry points in the source:

| Source location | What it reveals |
| --- | --- |
| JS L7695 | WebSocket receive handler and message splitting |
| JS L7739 | `gotPacket()` server command dispatch |
| JS L7503, L9510 | Login setup and connection opening |
| JS L5455, L8092 | Dynamic challenge response and challenge packet |
| JS L5012, L4994, L4820 | Direction, boost and ping sends |
| JS L8971, L8161 | Snake spawn and movement decoding |
| JS L9147, L9217, L9287 | Food updates and compact caches |
| JS L8605–L8854 | Minimap decompression |

### Step 3: Turn byte reads into packet layouts

For each branch I tracked the command byte, read offsets, field widths and version checks. For example, three successive bytes can be assembled as a 24-bit integer:

```javascript
const u24 = (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
```

Some bytes represent coordinates, but others are quantized angles, fractional lengths or values that depend on previously received packets. I recorded the conversion formulas instead of treating raw integers as screen coordinates.

### Step 4: Separate protocol versions

The login packet contains a **client build number**, while the server's `a` initialization packet may contain the **application protocol version**. They are not interchangeable. I used the client's version conditionals to document historical and modern packet layouts separately.

### Step 5: Observe without replacing the game client

The companion [`slither_browser.js`](slither_browser.js) attaches to the game's existing `/slither` WebSocket, records both directions and recognizes command names after splitting batched packets. It does not independently perform the challenge or reconstruct the game state. See [the README](README.md) for setup and commands.

**Important limitation:** the observer is intended to *support* traffic verification. The supplied analysis does not contain a successful live capture proving every inferred packet form.

## 3. WebSocket transport and server discovery

### WebSocket is only the transport

A conventional WebSocket connection begins with an HTTP upgrade handshake. In the relevant HTTP/1.1 path, a successful upgrade returns status `101`. The browser handles WebSocket framing and masking. The game protocol then travels **inside the binary message payload**.

- WebSocket binary frame opcode: `0x2`
- WebSocket Ping/Pong frame opcodes: `0x9` / `0xA`
- The game's `FB` ping: **an application payload byte**, not a WebSocket Ping frame

The client constructs `ws://` URLs even for numeric port 443. Do not silently rewrite those as `wss://` based on the port alone.

### `/ptc` latency probing

The client sends one binary byte `70` (ASCII `p`), expects the same byte back and repeats for up to three measurements before closing the probe connection. This is separate from `/slither` login. **Source: JS L10942.**

### Encoded server list

The downloaded discovery data is not a game WebSocket packet. The client decodes characters from `i80124.txt` using a position-dependent alphabet shift:

```text
value[i] = positive_mod(charCode[i] - 97 - 7*i, 26)
decoded[j] = 16*value[2*j] + value[2*j + 1]
```

The first character is skipped. In the supplied sample, records occupy **28 bytes**:

| Offset | Bytes | Meaning |
| ---: | ---: | --- |
| 0 | 1 | `active_raw`, considered active if `<= 26` |
| 1 | 4 | IPv4 address |
| 5 | 16 | IPv6 address, optional alias if not all zero |
| 21 | 2 | Port (`u16`) |
| 23 | 2 | `ac`, used for selection weighting (`ac + 5`) |
| 25 | 1 | Cluster |
| 26 | 2 | Discovery server ID (`sid`) |

The supplied data decoded to **141 records**, with **47 distinct IPv4 addresses**, **38 nonzero IPv6 addresses** and **25 records marked active**. Those are properties of a *static sample*, not a claim about currently reachable servers. **Source: JS L10780.** The meaning of `ac` beyond selection weighting is unverified.

## 4. How to split the binary messages

**Source: `ws.onmessage()`, JS L7695.** First strip any negotiated **two-byte message-level prefix**. In the normal `01` configuration there is no prefix; the `02` mode requests sequence handling. This is a prefix for the whole WebSocket message, **not for each contained packet**.

Then inspect the first remaining byte:

- **`>= 0x20`**: the remaining bytes form **one application packet**.
- **`< 0x20`**: the message contains **length-prefixed application packets**.

For each packet in a batch:

| Length marker | Actual packet length `L` | Marker size |
| --- | --- | --- |
| First byte `< 0x20` | `first * 256 + second` | 2 bytes |
| First byte `>= 0x20` | `first - 32` | 1 byte |

The length **includes the command byte**, not the marker. The first packet in a batched message needs a two-byte length marker so the receiver recognizes the batch. Short markers may appear later in the batch.

### Reference splitter

This example adds bounds checks that the original client does not consistently perform:

```javascript
function splitServerMessage(bytes, prefixBytes = 0) {
  if (prefixBytes !== 0 && prefixBytes !== 2) throw new Error("Invalid prefix");
  let offset = prefixBytes;
  if (offset >= bytes.length) throw new Error("Missing payload");
  if (bytes[offset] >= 0x20) return [bytes.subarray(offset)];

  const packets = [];
  while (offset < bytes.length) {
    const first = bytes[offset++];
    let length;
    if (first < 0x20) {
      if (offset >= bytes.length) throw new Error("Incomplete length");
      length = first * 256 + bytes[offset++];
    } else {
      length = first - 32;
    }
    if (length === 0 || offset + length > bytes.length) {
      throw new Error("Invalid or truncated packet");
    }
    packets.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return packets;
}
```

**Do not use this inbound splitter for outgoing direction commands.** With V >= 5 the client can send a single value from `00` through `FA` as the direction itself.

## 5. Connection, challenge and login

The source exposes this **nominal connection path**:

```text
Browser                         Game server
   | ---- WebSocket open ----------> |
   | ---- 01 ----------------------> |  no message sequence prefix
   | ---- 63 00 -------------------> |  request challenge/version
   | <--- 36 ... ------------------- |  encoded challenge
   | ---- dynamic challenge reply -> |  generated by client code
   | ---- 73 1E 01 23 ... --------> |  login / join packet
   | <--- 61 ... ------------------- |  game initialization (`a`)
   | <--- 73 ... ------------------- |  snake spawn (`s`)
```

**Source: JS L7503, L5455, L9510, L8092 and the `a` / `s` branches.** The actual challenge can change the observed path, and the protocol is asynchronous rather than a request-response API.

### The challenge is application logic

The incoming `36` (ASCII `6`) payload is converted to a string and passed to `gotServerVersion()`. The analyzed client contains obfuscated definitions and a dynamic execution path. Its decoder performs a position-dependent shift:

```text
code = charCode[i]
if code <= 96: code += 32
value[i] = positive_mod(code - 97 - (23 + 17*i), 26)
decoded[j] = String.fromCharCode(16*value[2*j] + value[2*j + 1])
```

The effective path starts with a **27-letter ASCII identifier**, decodes and executes a dynamically supplied fragment and transforms `idba` before sending it. The source also constructs `lgba`, the login packet. Because this depends on the actual challenge content, **the exact reply cannot be reconstructed from server discovery data alone**. This is not evidence that all subsequent game packets are encrypted.

### Login packet: `73` (`s`), client -> server

The nominal size is `28 + N + K` bytes:

| Offset | Size | Field |
| ---: | ---: | --- |
| 0 | 1 | `73` (`s`) |
| 1 | 1 | `1E` (constant 30; precise purpose not established) |
| 2 | 2 | Client version `01 23` = **291** |
| 4 | 20 | Client constant `cpw` |
| 24 | 1 | Skin index `cv` |
| 25 | 1 | Name length `N` |
| 26 | N | Normalized player name |
| `26 + N` | 1 | `00` |
| `27 + N` | 1 | `FF` |
| `28 + N` | K | Optional custom skin data |

```text
cpw = 36 CE CC A9 61 B2 4A 88 7C 75 0E D2 6A EC 08 D0 88 D5 8C 6F
```

`cpw` is a hard-coded client value; its name alone does not establish that it is an authentication secret. The client limits the normalized name to 24 characters. **Source: JS L9533.**

### Different things called “version”

| Value | Meaning |
| --- | --- |
| `13` | Standard WebSocket handshake version (`Sec-WebSocket-Version`) |
| `291` | Client version in the outgoing login packet |
| `30` (`1E`) | Fixed login byte; not proof that the protocol version is 30 |
| `V` | Application protocol version supplied by server initialization `a` |

`V` starts at 2 in the analyzed client and may be updated by `a` at offset 23. If that optional field is absent, its previous value remains in place.

## 6. Messages sent by the client

After login, command encodings change with the application version.

### Version `V >= 5`

| Bytes | Purpose | Client-side behavior |
| --- | --- | --- |
| `00`–`FA` | Absolute direction | Quantized angle; sent on change with >33 ms since last update |
| `FB` | Application ping | Sent after >250 ms when no ping reply is pending |
| `FC n` | Relative turn | Magnitude/direction encoded in `n`; >50 ms spacing |
| `FD` | Enable boost | Sent when acceleration state changes |
| `FE` | Disable boost | Sent when acceleration state changes |
| `FF 76 ...` | Victory message | Normalized text, client limit 140 characters |

```text
direction_byte = floor(251 * normalized_angle / (2*pi))
normalized_angle in [0, 2*pi)
```

| Screen direction | Angle | Encoded byte |
| --- | ---: | --- |
| Right | 0° | `00` |
| Down | 90° | `3E` |
| Left | 180° | `7D` |
| Up | 270° | `BC` |

This uses screen coordinates, where increasing Y points downward. A 90° target becomes `3E`, which corresponds to approximately 88.9° after quantization. **Source: JS L5012.**

For `FC`, `n <= 127` represents a left turn magnitude and `128 + n` represents a right turn magnitude in the original client's encoding.

### Older versions: `V < 5`

| Bytes | Purpose |
| --- | --- |
| `65` + `u24` (`e`) | Absolute direction encoded using `floor(16777215 * angle / (2*pi))` |
| `70` (`p`) | Application ping |
| `6C` + `u8` (`l`) | Left turn |
| `72` + `u8` (`r`) | Right turn |
| `6D 00` / `6D 01` (`m`) | Disable / enable boost |
| `76` + text (`v`) | Victory message |

**Be careful:** `70` means a game ping reply when received from the server, a direction byte for modern client-to-server gameplay and a probe in `/ptc`. **Endpoint + direction + phase + protocol version + length** are all necessary to interpret it.

## 7. The 44 server commands

All commands in this table are **server -> client** packets received on `/slither`. These are the **44 command branches recognized in the analyzed client**, not proof that the current server emits all 44.

| Hex | ASCII | Meaning | JS branch |
| --- | --- | --- | --- |
| `36` | `6` | Connection challenge | L8092 |
| `61` | `a` | Game initialization | L7755 |
| `65` | `e` | Snake orientation/speed | L7868 |
| `45` | `E` | Snake orientation/speed | L7868 |
| `33` | `3` | Snake orientation/speed | L7868 |
| `34` | `4` | Snake orientation/speed | L7868 |
| `35` | `5` | Snake orientation/speed | L7868 |
| `64` | `d` | Orientation/speed, local player in V >= 14 | L7868 |
| `37` | `7` | Orientation/speed, local player in V >= 14 | L7868 |
| `68` | `h` | Fractional snake length | L8099 |
| `72` | `r` | Tail-point removal | L8109 |
| `52` | `R` | Score adjustment | L8134 |
| `42` | `B` | Consistency check in testing mode | L8137 |
| `67` | `g` | Snake movement | L8161 |
| `6E` | `n` | Snake growth | L8161 |
| `47` | `G` | Snake movement | L8161 |
| `4E` | `N` | Snake growth | L8161 |
| `2B` | `+` | Growth, absolute position in V >= 15 | L8161 |
| `3D` | `=` | Movement, absolute position in V >= 15 | L8161 |
| `6C` | `l` | Leaderboard | L8417 |
| `76` | `v` | End of game | L8492 |
| `57` | `W` | Add world sector | L8502 |
| `77` | `w` | Remove sector / historical sector format | L8511 |
| `6D` | `m` | Daily best score/message | L8556 |
| `70` | `p` | Application ping response | L8597 |
| `55` | `U` | Full minimap | L8605 |
| `4C` | `L` | Team minimap | L8661 |
| `4D` | `M` | Full minimap and cache reset | L8731 |
| `56` | `V` | Minimap delta | L8793 |
| `75` | `u` | Legacy 80 x 80 minimap | L8854 |
| `69` | `i` | Entity metadata | L8893 |
| `6F` | `o` | Team scores | L8922 |
| `53` | `S` | Session ID | L8966 |
| `73` | `s` | Snake spawn/removal | L8971 |
| `46` | `F` | Batch of food | L9147 |
| `62` | `b` | Add food | L9217 |
| `66` | `f` | Add food | L9217 |
| `63` | `c` | Remove food, no eater in V >= 14 | L9287 |
| `43` | `C` | Consumed food, cached eater in V >= 14 | L9287 |
| `3C` | `<` | Consumed food, explicit eater in V >= 14 | L9287 |
| `6A` | `j` | Prey movement | L9350 |
| `79` | `y` | Prey spawn/removal | L9424 |
| `6B` | `k` | Kill count | L9469 |
| `7A` | `z` | Arena radius | L9475 |

## 8. Decoding world updates

These are the most useful representative structures. They demonstrate why decoding slither.io takes more than mapping one byte to one command name.

### `a`: initialize the world

The fixed portion contains **23 bytes including the command**. Later fields are optional:

| Offset | Size | Name / decoding |
| ---: | ---: | --- |
| 0 | 1 | `61` (`a`) |
| 1 | 3 | `grd`, arena center on both axes |
| 4 | 2 | `nmscps`, score-table parameter |
| 6 | 2 | `sector_size` |
| 8 | 2 | `sector_count_along_edge` |
| 10 | 1 | `spangdv = u8 / 10` |
| 11 | 2 | `nsp1 = u16 / 100` |
| 13 | 2 | `nsp2 = u16 / 100` |
| 15 | 2 | `nsp3 = u16 / 100` |
| 17 | 2 | `mamu = u16 / 1000` |
| 19 | 2 | `mamu2 = u16 / 1000` |
| 21 | 2 | `cst = u16 / 1000` |
| 23 | 1, optional | Application protocol version `V` |
| 24 | 1, optional | `default_msl` |
| 25 | 2, optional | `real_sid` |
| 27 | 3, optional | `flux_grd`, arena radius |
| 30 | 1, optional | Game mode (`2` enables teams) |
| 31 | 1, optional | Team value |

The client can parse up to 32 bytes including all options. A separate parser should check the **complete width** of each optional field before reading it. **Source: JS L7755.**

### `s`: snake spawn or removal

The client treats `dlen > 6` as a spawn branch. A spawn's initial fixed fields are:

| Offset | Size | Field / conversion |
| ---: | ---: | --- |
| 0 | 1 | `73` (`s`) |
| 1 | 2 | Snake ID |
| 3 | 3 | Real angle: `u24 * 2*pi / 16777215` |
| 6 | 1 | Rotation indicator: `u8 - 48` |
| 7 | 3 | Desired angle: `u24 * 2*pi / 16777215` |
| 10 | 2 | Speed: `u16 / 1000` |
| 12 | 3 | Length fraction `fam = u24 / 16777215` |
| 15 | 1 | Skin |
| 16 | 3 | Head X: `u24 / 5` |
| 19 | 3 | Head Y: `u24 / 5` |
| 22 | 1 | Name length `N` |
| 23 | N | Name bytes |

After the name, V >= 11 includes a custom-skin length and its bytes. V >= 12 additionally reads a cosmetic byte. Body points then start with **absolute 24-bit X/Y**, followed by relative byte pairs:

```text
delta_x = (byte_x - 127) / 2
delta_y = (byte_y - 127) / 2
```

The body points are ordered **tail to head**. In V >= 15 a terminal byte pair after the first point may instead represent a 16-bit angle; the final point is reconstructed from `default_msl`. The first snake spawned when the local `slither` variable is null becomes the player's snake in this client. There is no separate "this is me" field in this packet.

A nominal removal packet is:

```text
73 | ID:u16 | indicator:u8        L = 4
```

Indicator `1` preserves the entity temporarily for the death animation; other values remove it directly. **Source: JS L8971.**

### Snake movement: `g`, `G`, `n`, `N`, `=`, `+`

Modern formats (V >= 15) are highly compact. `g` / `G` advance the snake without growth; `n` / `N` grow it and update `fam`. `=` and `+` carry absolute position fields.

| Command | Fields after command | `L` | Target |
| --- | --- | ---: | --- |
| `G` | none | 1 | Local snake, reuse previous angle |
| `G` | angle:u16 | 3 | Local snake |
| `g` | ID:u16 | 3 | Explicit snake, previous angle |
| `g` | ID:u16, angle:u16 | 5 | Explicit snake |
| `N` | fam:u24 | 4 | Local snake, previous angle |
| `N` | angle:u16, fam:u24 | 6 | Local snake |
| `n` | ID:u16, fam:u24 | 6 | Explicit snake, previous angle |
| `n` | ID:u16, angle:u16, fam:u24 | 8 | Explicit snake |
| `=` | angle:u16, X:u16, Y:u16 | 7 | Local snake |
| `=` | ID:u16, angle:u16, X:u16, Y:u16 | 9 | Explicit snake |
| `+` | angle:u16, X:u16, Y:u16, fam:u24 | 10 | Local snake |
| `+` | ID:u16, angle:u16, X:u16, Y:u16, fam:u24 | 12 | Explicit snake |

Angle conversion and implicit movement:

```text
angle_radians = u16 * 2*pi / 65536
X_next = X_previous + cos(angle_radians) * snake.msl
Y_next = Y_previous + sin(angle_radians) * snake.msl
```

If no angle is sent, the client uses the preceding point's `iang`. A **single `47` byte (`G`) can be a complete packet**, but it cannot be converted into a new point without earlier snake state. **Source: JS L8161.**

For V = 3–14 the `g` / `n` formats generally carry absolute 16-bit coordinates, while `G` / `N` use relative deltas `u8 - 128`. For V < 3, historical paths read absolute positions using `u24 / 5`.

### Food packets and cached fields

Modern food coordinates (V >= 14) use a sector and two relative bytes:

```text
X = sectorX * sector_size + relX * sector_size / 256
Y = sectorY * sector_size + relY * sector_size / 256
foodID = (sectorX << 24) | (sectorY << 16) | (relX << 8) | relY
size = sizeByte / 5
```

| Command | Modern format / behavior |
| --- | --- |
| `F` | `46 sx sy (color rx ry size)*N`, batch of food |
| `b`, `f` | Add one food item; short forms omit cached sector/color |
| `c` | Remove food, without an eater |
| `C` | Remove eaten food using the last eater ID |
| `<` | Remove eaten food with an explicit eater ID |
| `W` | Add sector `sx sy` |
| `w` | Remove sector `sx sy` in V >= 8 |

The `b` and `f` branches use **one cache** (`lfsx`, `lfsy`, `lfcv`) while removals use **another** (`lfvsx`, `lfvsy`, `lfesid`). An `F` batch does **not** initialize those short-form caches. If a capture starts halfway through a game, short food packets might be impossible to decode correctly. **Sources: JS L9147, L9217, L9287.**

### Prey, scoring and metadata

| Command | Representative structure |
| --- | --- |
| `j` | `6A ID:u16 X:u16 Y:u16 ...` for prey movement, with `X=1+3*rawX`, `Y=1+3*rawY` |
| `y` | Prey removal (`L=3`), consumption (`L=5`) or spawn (`L=20`) |
| `l` | `6C local_position:u8 rank:u16 population:u16 entries...` |
| `p` | `70`, application ping reply |
| `v` | `76 code:u8`, game-over reason/effect |
| `k` | `6B ID:u16 kills:u24` |
| `z` | `7A radius:u24` |
| `i` | `69 mode:u8 ID:u16 data...`, entity metadata |
| `o` | `6F (team1:word32 team2:word32)*N` |
| `S` | `53 ID:u16 session:word32` |

Leaderboard entries contain `sct:u16`, `fam:u24`, a skin/color byte and a length-prefixed name. The display score is **computed**, not sent directly as `sct`:

```text
score = floor((fpsls[sct] + fam / fmlts[sct] - 1) * 15 - 5)
```

Here `fam` in the formula is the already normalized fractional value. **Sources: JS L8417, L9350, L9424.**

### Minimap compression: `U`, `L`, `M`, `V`, `u`

The minimap is not transmitted as ordinary pixels. It uses seven-pixel masks and runs of skipped positions:

| Byte | `U`, legacy `u` | `L`, `M`, `V` |
| --- | --- | --- |
| `00`–`7F` | Seven pixel flags, highest useful bit first | Same |
| `80`–`FE` | Skip `byte - 128` pixels | Same |
| `FF` | Skip 127 pixels | Read another byte `N`, skip `126 * N` pixels |

Modern minimaps are visited **from bottom right toward top left**. `M` builds the cached bitmap (`mmdata`); `V` **toggles** the selected cached pixels rather than drawing a complete replacement. `U`, `L` and legacy `u` do not populate the same cache in this implementation.

Example with a 2 x 2 minimap (**constructed**, not captured):

```text
4D 00 02 50    # M, size 2, four used bits of mask 0x50
56 60          # V, toggle first two visited positions
```

A delta captured without the prior `M` packet has an **unknown base**. Do not invent missing pixels. **Sources: JS L8605–L8854.**

## 9. Stateful decoding and pitfalls

This was the main lesson from reading the protocol: **a command byte alone is insufficient to decode the game**.

| State to maintain | Why it matters |
| --- | --- |
| Endpoint, direction and connection phase | Same bytes have different meanings in different contexts |
| Protocol version `V` | Controls layouts and field widths |
| Message prefix / sequence mode | Determines where the first command starts |
| Local snake ID and known entities | Resolves player-implicit updates |
| Previous snake point, angle and `msl` | Reconstructs compressed movement |
| Food addition/removal caches | Resolves omitted sector, color and eater fields |
| Minimap size and `mmdata` | Applies delta packets correctly |
| Score tables and fractional length | Computes displayed rankings |
| Session and connection state | Prevents mixing state across different games |

### Common decoding mistakes

1. **Treating a WebSocket frame as one game command.** The server can batch several commands into one binary message.
2. **Assuming the prefix is always a timestamp.** Prefix configuration depends on negotiated flags; the field named `etm_s` is not proven to use milliseconds.
3. **Ignoring protocol versions.** A modern short packet may have no equivalent in an older version.
4. **Using one angle scale everywhere.** The source uses divisors `251`, `256`, `65535`, `65536` and `16777215` in different contexts.
5. **Assuming an absent field is zero.** A missing ID, angle or sector may mean **reuse cached state**.
6. **Confusing transport pings with application pings.** WebSocket Ping frames and the game's `FB` / `70` messages are different layers.
7. **Inferring server permissions from a client handler.** A client branch that can display metadata does not prove that the server permits arbitrary clients to request it.

## 10. Inspecting the protocol in the browser

The browser observer lets me inspect the real game's traffic without installing dependencies or implementing the game's handshake myself.

1. Open slither.io in Chrome and press **F12**.
2. Open **Sources -> Snippets** and paste [`slither_browser.js`](slither_browser.js).
3. Run the snippet with **Ctrl + Enter**, preferably **before clicking Play**.
4. Inspect the active WebSocket in the **Console**:

```javascript
slitherWS.status();        // URL, connection state and counters
slitherWS.last(20);        // most recent captured messages
slitherWS.watch(true);     // continuous console output
slitherWS.watch(false);    // stop printing, keep capturing
slitherWS.export();        // save retained traffic as JSON
slitherWS.clear();         // clear history, not total counters
slitherWS.stop();          // detach without closing the game
```

The tool keeps the **last 500 WebSocket messages**, up to **64 KiB per message**, with **64-byte console previews**. Truncated records are marked `truncated: true`. It records the payload of the WebSocket messages, **not** the HTTP upgrade handshake or the underlying WebSocket frame headers. It recognizes the 44 listed server commands but is **not a complete field-level parser**.

For manual testing the observer exposes `slitherWS.direction(90)`, `slitherWS.boost(true/false)` and `slitherWS.sendHex("FB")`. The first two use existing client controls; the last sends **raw binary bytes over the active game connection**. An incorrect payload can cause unexpected actions or disconnect the session. Use only formats verified for the connected protocol version and only where permitted by the game's rules.

The next movement of the mouse resumes normal directional control after a manual direction command. Refreshing the page removes the injected snippet.

## 11. Examples and troubleshooting

### Constructed packets

These examples represent **separate application messages**, without WebSocket framing. They are not a recorded trace:

| Direction | Hex | Interpretation |
| --- | --- | --- |
| C -> S | `01` | No sequence/timing prefix requested |
| C -> S | `63 00` | Request challenge |
| S -> C | `36 ...` | Encoded challenge, variable payload |
| C -> S | `FB` | Application ping in V >= 5 |
| S -> C | `70` | Ping response |
| C -> S | `FD` | Enable boost in V >= 5 |
| C -> S | `3E` | Absolute direction around 88.9° in V >= 5 |
| C -> S | `FE` | Disable boost |
| S -> C | `47` | Move local snake with previous angle, V >= 15 |
| S -> C | `6B 00 2A 00 00 03` | Snake ID 42 has 3 kills |
| S -> C | `7A 00 10 00` | Arena radius 4096 |

### Example of application packet batching

```text
00 01 70 24 7A 00 10 00
|---| |  |  |---------|
 len1  p len2      z
```

- `00 01`: first packet length = 1 (two-byte marker)
- `70`: ping response
- `24`: second packet length = `0x24 - 0x20 = 4`
- `7A 00 10 00`: radius packet, value 4096

Any optional two-byte **message** prefix appears **before the whole sequence**.

### What an unsuccessful connection can and cannot tell us

The supplied `curl.exe` investigation reached TCP port 80 but received an empty HTTP reply rather than a `101 Switching Protocols`. That means **that attempt never reached the game's application challenge**. It does *not* establish why the server refused the upgrade, nor that a given port is available now. Discovery data can identify an advertised address, but cannot prove present reachability.

When a packet looks unknown, record the endpoint, direction, phase, application version and retained decoder state before trying to decode its first byte. If the capture began midway through a game, report fields as **unknown** rather than manufacturing missing cache values.

## 12. Evidence, limitations and references

### What is established vs. what remains uncertain

| Finding | Confidence |
| --- | --- |
| Client constructs discovery, latency and game endpoints | **Source** |
| Client sends and parses the documented command bytes | **Source** |
| Packet widths, numeric conversions and inferred layouts | **Inferred from source** |
| All 44 server branches are present in the analyzed client | **Source** |
| A given server currently accepts all of these forms | **Unverified** |
| Exact challenge response for a live connection | **Unverified, depends on dynamic challenge** |
| Whether discovery addresses are reachable today | **Unverified** |
| Whether raw custom commands are accepted or authorized | **Unverified** |

The original analysis used an **11,842-line client JavaScript snapshot** referred to as `upload/Pasted text.txt` in the source notes. Line references throughout this document correspond to that snapshot, not to an arbitrary current version served by slither.io.

```text
SHA-256 of analyzed client JavaScript:
79fbbae81dd9617535e907c32084bffa4af59d1e3084879ebd906ae8278a1bf2

SHA-256 of supplied discovery string (without trailing newline):
9f2a20f9721e8afd419c3c3ee089106cc0254536badec73965074847fd7c545e
```

### Standards and tools

- [RFC 6455: The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455), for WebSocket handshake, framing and masking
- [WHATWG WebSockets](https://websockets.spec.whatwg.org/), for browser API behavior
- [Chrome DevTools: Run snippets](https://developer.chrome.com/docs/devtools/javascript/snippets), for running the observer in the existing game tab

These public references explain **the WebSocket transport and browser tooling**. The slither.io-specific packet mappings above come from analysis of the supplied JavaScript and are **not official server documentation**.

---

**Scope:** protocol research and observation only. The repository does not ship a standalone game implementation, an automated bot or a validated server protocol specification.

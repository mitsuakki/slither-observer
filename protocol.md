# The slither.io game protocol

The browser opens a WebSocket to `/slither`. The client sends player inputs. The server sends the updates the client uses to draw the arena, move the snakes and keep score.

This description follows client build 291. The formats come from the client code and have yet to be verified against a live server capture. Byte values in code formatting are hexadecimal.

## 1. Starting a game

On the usual startup path, the browser opens the socket and exchanges these messages before the player starts moving.

```mermaid
sequenceDiagram
    participant C as Game client
    participant S as Game server
    C->>S: 01 · Select mode without a prefix
    C->>S: 63 00 · Request challenge
    S->>C: 36 · Challenge
    C->>S: Challenge reply
    C->>S: 73 · Login with build, name and skin
    S->>C: 61 · Initialize arena and movement parameters
    S->>C: 73 · Spawn snake
```

Follow the arrows on the two `73` messages. The client sends its login. The server later uses the same command byte to introduce a snake with its starting position and body. The client treats the first spawn as the player's snake.

The build number identifies the client software. The game protocol version determines how the client reads and writes gameplay packets. The initialization packet carries that version at byte offset 23 when the packet is at least 24 bytes long.

## 2. Reading a server message

A WebSocket message can carry one game packet or a batch. If the connection uses a two-byte sequence or timing prefix, skip it once per message. Then inspect the first remaining byte.

```mermaid
flowchart TD
    A{"First byte below 0x20?"}
    A -->|No| B["Read one packet starting at the first byte"]
    A -->|Yes| C{"Length marker below 0x20?"}
    C -->|Yes| D["Read marker and next byte as a big-endian length"]
    C -->|No| E["Subtract 0x20 from marker to get length"]
    D --> F["Read that many bytes as one packet"]
    E --> F
    F --> G{"More bytes in this message?"}
    G -->|Yes| C
    G -->|No| H["End of batch"]
```

In a batch, the first byte doubles as the first length marker. Each length counts the command and its payload. The next unread byte after a packet starts the next marker.

For example, the constructed message `00 01 70 22 76 00` splits into two packets.

| Length marker | Packet bytes | Interpretation |
| --- | --- | --- |
| `00 01` → 1 byte | `70` | Ping reply |
| `22` − `20` → 2 bytes | `76 00` | End of game with code zero |

## 3. What the player sends

| Input | Protocol version 5 and later | Before version 5 |
| --- | --- | --- |
| Aim | One angle byte from `00` to `FA` | `65` followed by a three-byte angle |
| Turn relative to the current heading | `FC` followed by a turn byte | `6C` (left) or `72` (right) followed by the amount |
| Start boost | `FD` | `6D 01` |
| Stop boost | `FE` | `6D 00` |
| Ping | `FB` | `70` |

For version 5 and later, aim increases clockwise on the screen. Right is `00`, down is `3E`, left is `7D` and up is `BC`. The sender matters when reading a trace. A single `70` from the client during play represents an angle on these versions. A single `70` from the server is a ping reply.

## 4. How the server updates the world

The client keeps a local copy of the visible world. Each server packet changes part of it. The table uses the ASCII spelling of each command byte. Uppercase and lowercase letters identify different commands.

| Part of the game | Main commands | What changes |
| --- | --- | --- |
| Snakes | `s`, `g`, `G`, `n`, `N`, `=`, `+` | A snake appears or disappears. Movement and growth packets update its body. Some layouts reuse its previous heading. |
| Heading and speed | `e`, `E`, `3`, `4`, `5`, `d`, `7` | A snake changes heading or speed. The protocol version and packet length determine which fields are present. |
| Sectors and food | `W`, `w`, `F`, `b`, `f`, `c`, `C`, `<` | Sectors enter or leave view. Food appears individually or in batches and disappears when eaten or cleared. |
| Prey | `y`, `j` | Prey appears or disappears with `y` and moves with `j`. |
| Minimap | `U`, `L`, `M`, `V`, `u` | The client receives a map or an update. An `M` packet establishes the bitmap that later `V` packets modify. |
| Scores and game end | `l`, `k`, `o`, `v` | The leaderboard, kill count or team scores change. A `v` packet signals the end of the game. |

For example, a minimap update (`V`) tells the client which pixels to toggle. If a pixel was lit, it goes dark. If it was dark, it lights up. A trace that starts with this update can identify the changed pixels, but reconstructing the map requires the earlier bitmap.

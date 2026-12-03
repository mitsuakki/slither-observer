/*
  Slither, directement dans l'onglet du jeu.
  À exécuter dans DevTools > Sources > Snippets, ou dans la Console.

  slitherWS.status()       : connexion et version du protocole
  slitherWS.direction(90)  : demander une direction vers le bas
  slitherWS.boost(true)    : demander le boost
  slitherWS.boost(false)   : arrêter le boost
  slitherWS.sendHex("FB")  : envoyer un message binaire manuellement
  slitherWS.last(20)       : afficher les derniers messages
  slitherWS.watch(true)    : afficher aussi les prochains messages
  slitherWS.clear()        : vider l'historique
  slitherWS.export()       : télécharger l'historique en JSON
  slitherWS.stop()         : retirer l'outil ; la partie continue

  Adapté au JavaScript fourni : window.ws, xm, ym et setAcceleration.
  Le jeu garde la responsabilité de la connexion et du challenge.
*/
(() => {
  "use strict";

  const TOOL_ID = "slither-browser-observer-v1";
  const MAX_MESSAGES = 500;
  const MAX_BYTES_PER_MESSAGE = 65536;
  const SOCKET_STATES = ["connexion en cours", "ouverte", "fermeture en cours", "fermée"];

  // Réexécuter le fichier remplace proprement la précédente instance.
  if (window.slitherWS) {
    if (window.slitherWS.toolId !== TOOL_ID) {
      throw new Error("Le nom window.slitherWS est déjà utilisé par un autre outil.");
    }
    window.slitherWS.stop();
  }

  const OriginalWebSocket = window.WebSocket;
  const connections = new Map();
  const history = [];
  let messageNumber = 0;
  let liveLogging = false;
  let stopped = false;

  // Commandes S -> C reconnues dans le client fourni.
  // Les champs détaillés peuvent varier avec la version et la longueur.
  const SERVER_COMMANDS = {
    "6": "Challenge de connexion",
    a: "Initialisation",
    p: "Réponse au ping",
    s: "Apparition ou retrait d'un serpent",
    h: "Longueur fractionnaire",
    r: "Retrait d'un point de queue",
    R: "Ajustement du score",
    B: "Contrôle de cohérence",
    g: "Déplacement",
    G: "Déplacement",
    n: "Croissance",
    N: "Croissance",
    "=": "Position absolue",
    "+": "Croissance avec position absolue",
    e: "Orientation",
    E: "Orientation",
    "3": "Vitesse ou orientation",
    "4": "Orientation",
    "5": "Orientation",
    d: "Orientation et vitesse",
    "7": "Orientation et vitesse",
    l: "Classement",
    v: "Fin de partie",
    W: "Ajout de secteur",
    w: "Retrait de secteur",
    m: "Meilleur score du jour",
    U: "Minimap complète",
    L: "Minimap par équipe",
    M: "Minimap complète avec cache",
    V: "Modification de minimap",
    u: "Ancienne minimap",
    i: "Métadonnées d'entité",
    o: "Scores d'équipes",
    S: "Identifiant de session",
    F: "Lot de nourriture",
    b: "Création de nourriture",
    f: "Création de nourriture",
    c: "Retrait de nourriture",
    C: "Nourriture consommée, mangeur implicite",
    "<": "Nourriture consommée, mangeur explicite",
    j: "Mouvement de proie",
    y: "Apparition ou retrait de proie",
    k: "Compteur de kills",
    z: "Rayon de l'arène",
  };

  // Messages C -> S des anciennes versions du protocole (< 5).
  const LEGACY_OUTGOING = {
    101: "Direction",
    112: "Ping",
    108: "Virage gauche",
    114: "Virage droite",
    109: "Boost",
    118: "Message de victoire",
  };

  // Messages à un octet envoyés pendant la connexion.
  const HANDSHAKE_OPTIONS = {
    1: "Mode sans préfixe temporel",
    2: "Mode séquence",
    4: "Demande de session",
  };

  function isGameSocket(socket) {
    return socket instanceof OriginalWebSocket
      && new URL(socket.url).pathname === "/slither";
  }

  function toHex(bytes) {
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join(" ");
  }

  // Découpage applicatif du client original, après le préfixe optionnel.
  // Les messages WebSocket bruts restent disponibles dans l'historique.
  function splitIncoming(bytes) {
    let offset = window.want_seq || window.want_etm_s ? 2 : 0;
    if (offset >= bytes.length) throw new Error("Message vide ou préfixe incomplet.");
    if (bytes[offset] >= 32) return [bytes.subarray(offset)];

    const packets = [];
    while (offset < bytes.length) {
      const first = bytes[offset++];
      let length;
      if (first < 32) {
        if (offset >= bytes.length) throw new Error("Longueur de paquet incomplète.");
        length = first * 256 + bytes[offset++];
      } else {
        length = first - 32;
      }
      if (length === 0 || offset + length > bytes.length) {
        throw new Error("La longueur annoncée dépasse les données reçues.");
      }
      packets.push(bytes.subarray(offset, offset + length));
      offset += length;
    }
    return packets;
  }

  function describeGameMessage(bytes, version) {
    const first = bytes[0];
    if (version < 5) return LEGACY_OUTGOING[first] || "Message de jeu non identifié";

    if (bytes.length === 1 && first <= 250) return "Direction : " + first;
    if (bytes.length === 1 && first === 251) return "Ping applicatif";
    if (bytes.length === 2 && first === 252) return "Virage relatif";
    if (bytes.length === 1 && first === 253) return "Début du boost";
    if (bytes.length === 1 && first === 254) return "Fin du boost";
    if (first === 255 && bytes[1] === 118) return "Message de victoire";
    return "Message de jeu non identifié";
  }

  function describeHandshakeMessage(bytes) {
    const first = bytes[0];
    if (bytes.length === 1 && HANDSHAKE_OPTIONS[first]) return HANDSHAKE_OPTIONS[first];
    if (bytes.length === 2 && first === 99 && bytes[1] === 0) return "Demande de challenge";
    if (first === 115 && bytes[1] === 30 && bytes.length >= 28) return "Rejoindre la partie";
    if (first === 111 && bytes.length === 7) return "Vérification d'un code";
    return "Identification / autre donnée de connexion";
  }

  function describeOutgoing(bytes, connection) {
    return connection.phase === "jeu"
      ? describeGameMessage(bytes, connection.version)
      : describeHandshakeMessage(bytes);
  }

  function decodeIncoming(bytes, connection) {
    return splitIncoming(bytes).map(packet => {
      const code = String.fromCharCode(packet[0]);
      if (code === "a") {
        connection.phase = "jeu";
        connection.version = packet.length > 23 ? packet[23] : 2;
      }
      return {code, length: packet.length, name: SERVER_COMMANDS[code] || "Commande inconnue"};
    });
  }

  function preview(entry) {
    return {
      n: entry.number,
      sens: entry.direction,
      octets: entry.length,
      contenu: entry.description,
      hex: entry.hex.slice(0, 192) + (entry.length > 64 ? " ..." : ""),
    };
  }

  function fillEntry(entry, bytes, isText, connection) {
    try {
      entry.length = bytes.length;
      entry.truncated = bytes.length > MAX_BYTES_PER_MESSAGE;
      entry.hex = toHex(bytes.subarray(0, MAX_BYTES_PER_MESSAGE));

      if (isText) {
        entry.description = "Message texte";
      } else if (entry.truncated) {
        entry.description = "Message trop grand : capture partielle";
      } else if (entry.direction === "C -> S") {
        entry.description = describeOutgoing(bytes, connection);
      } else {
        entry.commands = decodeIncoming(bytes, connection);
        entry.description = entry.commands.map(item => item.code + " : " + item.name).join(" | ");
      }
    } catch (error) {
      entry.description = "Décodage indisponible : " + error.message;
    }
    if (liveLogging && !stopped) console.log("[Slither]", preview(entry));
  }

  // Observer ne doit jamais interrompre les gestionnaires du jeu.
  // On garde 500 messages, jusqu'à 64 Kio chacun ; les coupes sont signalées.
  function observe(direction, data, connection) {
    if (stopped) return;

    const entry = {
      number: ++messageNumber,
      time: new Date().toISOString(),
      connection: connection.id,
      url: connection.socket.url,
      direction,
      length: 0,
      hex: "",
      description: "Lecture en cours",
      truncated: false,
    };
    history.push(entry);
    if (history.length > MAX_MESSAGES) history.shift();

    try {
      if (data instanceof ArrayBuffer) {
        fillEntry(entry, new Uint8Array(data), false, connection);
      } else if (ArrayBuffer.isView(data)) {
        fillEntry(entry, new Uint8Array(data.buffer, data.byteOffset, data.byteLength), false, connection);
      } else if (typeof data === "string") {
        fillEntry(entry, new TextEncoder().encode(data), true, connection);
      } else if (data instanceof Blob) {
        data.arrayBuffer()
          .then(buffer => fillEntry(entry, new Uint8Array(buffer), false, connection))
          .catch(error => { entry.description = "Lecture du Blob impossible : " + error.message; });
      } else {
        entry.description = "Type de message non pris en charge";
      }
    } catch (error) {
      entry.description = "Observation indisponible : " + error.message;
    }
  }

  function attach(socket) {
    if (stopped || !isGameSocket(socket) || connections.has(socket)) return;

    const originalDescriptor = Object.getOwnPropertyDescriptor(socket, "send");
    const originalSend = socket.send;
    const alreadyPlaying = socket === window.ws && Boolean(window.connected && window.playing);
    const connection = {
      socket,
      id: connections.size + 1,
      phase: alreadyPlaying ? "jeu" : "connexion",
      version: alreadyPlaying ? Number(window.protocol_version) : null,
    };

    function observedSend(data) {
      const result = Reflect.apply(originalSend, this, arguments);
      if (this === socket) {
        try { observe("C -> S", data, connection); }
        catch (error) { console.warn("[Slither] Observation de l'envoi impossible.", error); }
      }
      return result;
    }

    function onMessage(event) {
      try { observe("S -> C", event.data, connection); }
      catch (error) { console.warn("[Slither] Observation de la réception impossible.", error); }
    }

    function onClose(event) {
      console.info("[Slither] Connexion fermée.", {code: event.code, reason: event.reason});
    }

    Object.defineProperty(socket, "send", {value: observedSend, writable: true, configurable: true});
    // Le gestionnaire onmessage original reste en place.
    socket.addEventListener("message", onMessage, true);
    socket.addEventListener("close", onClose);

    connection.restore = () => {
      socket.removeEventListener("message", onMessage, true);
      socket.removeEventListener("close", onClose);
      if (socket.send === observedSend) {
        if (originalDescriptor) Object.defineProperty(socket, "send", originalDescriptor);
        else delete socket.send;
      }
    };

    connections.set(socket, connection);
    console.info("[Slither] Connexion observée :", socket.url);
  }

  // Le jeu appelle toujours son constructeur habituel. Le proxy ajoute
  // seulement l'observateur aux connexions /slither qu'il crée lui-même.
  const ObservedWebSocket = new Proxy(OriginalWebSocket, {
    construct(target, argumentsList, newTarget) {
      const socket = Reflect.construct(target, argumentsList, newTarget);
      try { attach(socket); }
      catch (error) { console.warn("[Slither] Impossible d'observer cette connexion.", error); }
      return socket;
    },
  });

  // ------------------------------------------------------------- Garde-fous

  function currentSocket() {
    if (stopped) throw new Error("Outil arrêté. Réexécute le fichier JavaScript.");
    if (!isGameSocket(window.ws)) {
      throw new Error("Aucune connexion /slither dans window.ws. Lance une partie dans cet onglet.");
    }
    if (window.ws.readyState !== OriginalWebSocket.OPEN) {
      throw new Error("La connexion du jeu n'est pas ouverte ; aucun message n'a été envoyé.");
    }
    attach(window.ws);
    return window.ws;
  }

  function requirePlayer() {
    currentSocket();
    if (!window.playing || !window.slither) {
      throw new Error("Attends l'apparition de ton serpent dans la partie.");
    }
  }

  function requireBoolean(value) {
    if (typeof value !== "boolean") throw new Error("Utilise true ou false.");
  }

  window.slitherWS = {
    toolId: TOOL_ID,

    status() {
      const socket = isGameSocket(window.ws) ? window.ws : null;
      return {
        installed: !stopped,
        url: socket?.url || null,
        connection: socket ? SOCKET_STATES[socket.readyState] : "absente",
        playing: Boolean(window.playing && window.slither),
        protocolVersion: connections.get(socket)?.version ?? null,
        messagesRetained: history.length,
        messagesObserved: messageNumber,
      };
    },

    direction(degrees) {
      requirePlayer();
      if (!Number.isFinite(degrees)) throw new Error("L'angle doit être un nombre fini.");
      if (!("xm" in window) || !("ym" in window)) {
        throw new Error("Cette page n'expose pas xm/ym comme le client fourni.");
      }
      const angle = ((degrees % 360 + 360) % 360) * Math.PI / 180;
      window.xm = Math.cos(angle) * 100;
      window.ym = Math.sin(angle) * 100;
      window.want_e = true;
      // La boucle du jeu transmet la direction à sa cadence habituelle.
      // Le prochain mouvement réel de souris reprend le contrôle.
    },

    boost(enabled) {
      requirePlayer();
      requireBoolean(enabled);
      if (typeof window.setAcceleration !== "function") {
        throw new Error("Cette page n'expose pas setAcceleration comme le client fourni.");
      }
      window.setAcceleration(enabled ? 1 : 0);
    },

    sendHex(text) {
      const socket = currentSocket();
      if (typeof text !== "string") throw new Error("Donne une chaîne hexadécimale, par exemple 'FB'.");
      const compact = text.replace(/\s+/g, "");
      if (!compact || compact.length % 2 !== 0 || /[^0-9a-f]/i.test(compact)) {
        throw new Error("Octets hexadécimaux complets attendus, par exemple 'FC 05'.");
      }
      const bytes = Uint8Array.from(compact.match(/../g), pair => parseInt(pair, 16));
      socket.send(bytes);
      return {queuedBytes: bytes.length, hex: toHex(bytes)};
    },

    last(count = 20) {
      if (!Number.isInteger(count) || count < 1 || count > MAX_MESSAGES) {
        throw new Error("Choisis un nombre de messages entre 1 et " + MAX_MESSAGES + ".");
      }
      const entries = history.slice(-count);
      console.table(entries.map(preview));
      return JSON.parse(JSON.stringify(entries));
    },

    watch(enabled = true) {
      requireBoolean(enabled);
      liveLogging = enabled;
      return enabled;
    },

    clear() {
      history.length = 0;
    },

    export() {
      const capture = {
        format: "slither-browser-capture-v1",
        createdAt: new Date().toISOString(),
        maxMessages: MAX_MESSAGES,
        maxBytesPerMessage: MAX_BYTES_PER_MESSAGE,
        messagesObserved: messageNumber,
        messages: history,
      };
      const blob = new Blob([JSON.stringify(capture, null, 2)], {type: "application/json"});
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "slither_capture_" + Date.now() + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    stop() {
      if (stopped) return;
      stopped = true;
      for (const connection of connections.values()) connection.restore();
      if (window.WebSocket === ObservedWebSocket) window.WebSocket = OriginalWebSocket;
      console.info("[Slither] Observation arrêtée. La connexion du jeu reste ouverte.");
    },
  };

  window.WebSocket = ObservedWebSocket;
  try { attach(window.ws); }
  catch (error) { console.warn("[Slither] Connexion actuelle non observée.", error); }

  console.info("[Slither] Outil installé. Lance une partie, puis utilise slitherWS.status() et slitherWS.last().");
  console.info("[Slither] Commandes : direction(degrés), boost(true/false), sendHex(hex), watch(true/false), export(), stop().");
})();

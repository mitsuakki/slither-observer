import json
import sys
import urllib.request

URL = "https://slither.io/i80124.txt"


def fetch_data(url: str = URL) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.read().decode("ascii").strip()


def to_int(bytes_list):
    r = 0
    for b in bytes_list:
        r = r * 256 + b
    return r


def load_sos(s: str) -> list[dict]:
    sos = []
    if not s:
        return sos

    cv = 0    # valeur courante (2 caractères = 1 octet)
    cav = 0   # décalage qui augmente de 7 à chaque caractère
    n = 0     # 0 = 1er caractère de la paire, 1 = 2e
    m = 0     # étape de la machine à états
    active = False
    ia, i6a, pa, aa, clu, sida = [], [], [], [], [], []

    for ch in s[1:]:  # le 1er caractère est ignoré
        v = (ord(ch) - 97 - cav) % 26
        cv = cv * 16 + v
        cav += 7

        if n == 0:
            n = 1
            continue

        if m == 0:
            active = cv <= 26
            m += 1
        elif m == 1:
            ia.append(cv)
            if len(ia) == 4:
                m += 1
        elif m == 2:
            i6a.append(cv)
            if len(i6a) == 16:
                m += 1
        elif m == 3:
            pa.append(cv)
            if len(pa) == 2:
                m += 1
        elif m == 4:
            aa.append(cv)
            if len(aa) == 2:
                m += 1
        elif m == 5:
            clu.append(cv)
            if len(clu) == 1:
                m += 1
        elif m == 6:
            sida.append(cv)
            if len(sida) == 2:
                po, ac, sid = to_int(pa), to_int(aa), to_int(sida)

                for z in (1, 2):
                    if z == 1:
                        ip = ".".join(map(str, ia))
                    else:
                        g = [i6a[k] * 256 + i6a[k + 1] for k in range(0, 16, 2)]
                        if not any(g):
                            break
                        ip = "[" + ":".join(f"{x:x}" for x in g) + "]"

                    sos.append({
                        "ip": ip,
                        "port": po,
                        "ac": ac,
                        "sid": sid,
                        "active": active,
                        "weight": ac + 5,
                        "cluster": clu[0] if z == 1 else clu[0] + 1000,
                    })

                ia, i6a, pa, aa, clu, sida = [], [], [], [], [], []
                m = 0

        cv = 0
        n = 0

    return sos


if __name__ == "__main__":
    # Usage : python sos.py [url] [sortie.json]
    url = sys.argv[1] if len(sys.argv) > 1 else URL
    out = sys.argv[2] if len(sys.argv) > 2 else "servers.json"

    servers = load_sos(fetch_data(url))

    with open(out, "w", encoding="utf-8") as f:
        json.dump(servers, f, indent=2, ensure_ascii=False)

    print(f"{len(servers)} serveurs exportés dans {out}")
# Echo-Link

Le projet est inspiré d'Aywen, un youtubeur qui m'inspire beaucoup par ses projets et par son parcours.

Echo-Link est une application web qui envoie un message texte d'un appareil à un autre **uniquement par le son**.
L'émetteur transforme le texte en bits, joués sous forme de fréquences ; le récepteur les capte au micro et reconstruit le message (décodage).

## Versions

| Version | Adresse | État |
|---------|---------|------|
| Version 1 : monoplexage | `/` | En ligne. Une seule paire de fréquences, bit après bit. |
| Version 2 : multiplexage | `/v2/` | En préparation. Plusieurs paires de fréquences jouées en même temps. |

Le tout premier prototype est conservé sur la branche [`v1`](https://github.com/Canihel-z/send-info-by-sound/tree/v1).

## Structure

```
index.html                 Version 1 et carnet de bord
v2/index.html              Version 2 (en préparation)
assets/css/echo-link.css   Styles communs à toutes les versions
assets/js/tape.js          Bande de bits, commune à toutes les versions
assets/js/v1-monoplex.js   Émission et réception de la version 1
assets/js/journal.js       Schéma du carnet de bord
```

## Utilisation (version 1)

1. Sur l'appareil récepteur : cliquer sur **Écouter** (autoriser le micro).
2. Sur l'appareil émetteur : écrire le message et cliquer sur **Envoyer** (ou `Ctrl + Entrée`).
3. Le texte s'affiche au fur et à mesure côté récepteur, avec un indicateur d'intégrité.

Deux modes sont disponibles, et le récepteur détecte automatiquement celui qui est utilisé :

| Mode | Préambule | Bit 0 | Bit 1 | Remarque |
|------|-----------|-------|-------|----------|
| Ultrason | 17 000 Hz | 17 800 Hz | 18 600 Hz | Quasi inaudible, dépend du matériel |
| Audible | 2 400 Hz | 3 200 Hz | 4 000 Hz | Fonctionne partout |

> Le micro nécessite HTTPS (ou `localhost`). Gardez la page du récepteur au premier plan pendant la réception.

## Protocole de la version 1

```
[préambule 400 ms] [longueur : 1 octet] [message UTF-8 : 1 à 120 octets] [CRC-8 : 1 octet]
```

- Modulation FSK, 100 ms par bit (environ 0,8 s par caractère simple).
- La fin du préambule sert de top de synchronisation : chaque bit est lu en son milieu.
- Le texte est encodé en UTF-8 : accents, symboles et emoji sont pris en charge.
- Le CRC-8 indique si le message reçu est intact.

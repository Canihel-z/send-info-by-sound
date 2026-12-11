# Echo-Link

Le projet est inspiré d'Aywen, un youtubeur qui m'inspire beaucoup par ses projets et par son parcours.

Echo-Link est une application web qui envoie un message texte d'un appareil à un autre **uniquement par le son**.
L'émetteur transforme le texte en bits, joués sous forme de fréquences ; le récepteur les capte au micro et reconstruit le message (décodage).

## Versions

| Version | Adresse | État |
|---------|---------|------|
| Version 1 : monoplexage | `/` | En ligne. Une seule paire de fréquences, bit après bit. |
| Version 2 : multiplexage | `/v2/` | En ligne. Plusieurs paires de fréquences jouées en même temps. |

Le tout premier prototype est conservé sur la branche [`v1`](https://github.com/Canihel-z/send-info-by-sound/tree/v1).

## Structure

```
index.html                 Version 1 et carnet de bord
v2/index.html              Version 2 et son fonctionnement
assets/css/echo-link.css   Styles communs à toutes les versions
assets/js/frame.js         Trame (taille, contrôle), commune à toutes les versions
assets/js/tape.js          Bande de bits, commune à toutes les versions
assets/js/inbox.js         Messages reçus et historique, communs
assets/js/v1-monoplex.js   Émission et réception de la version 1
assets/js/v2-multiplex.js  Émission et réception de la version 2
assets/js/journal.js       Schéma du carnet de bord
```

## Utilisation (version 1)

1. Sur l'appareil récepteur : cliquer sur **Écouter** (autoriser le micro).
2. Sur l'appareil émetteur : écrire le message et cliquer sur **Envoyer** (ou `Ctrl + Entrée`).
3. Le texte s'affiche au fur et à mesure côté récepteur, avec un indicateur d'intégrité. Il reste affiché après la réception.

Deux modes sont disponibles, et le récepteur détecte automatiquement celui qui est utilisé :

| Mode | Préambule | Bit 0 | Bit 1 | Remarque |
|------|-----------|-------|-------|----------|
| Ultrason | 17 000 Hz | 17 800 Hz | 18 600 Hz | Quasi inaudible, dépend du matériel |
| Audible | 2 400 Hz | 3 200 Hz | 4 000 Hz | Fonctionne partout |

> Le micro nécessite HTTPS (ou `localhost`). Gardez la page du récepteur au premier plan pendant la réception.

## Protocole de la version 1

```
[préambule 400 ms] [taille : 1 octet ou plus] [message UTF-8, sans limite] [CRC-16 : 2 octets]
```

- Modulation FSK, 100 ms par bit (environ 0,8 s par caractère simple).
- La taille s'écrit 7 bits par octet : 1 octet jusqu'à 127, 2 jusqu'à 16 383, etc. Pas de limite de longueur.
- Le récepteur cadence la lecture sur l'horloge du son.
- Le message reçu reste affiché ; les précédents sont gardés dans une liste.
- La fin du préambule sert de top de synchronisation : chaque bit est lu en son milieu.
- Le texte est encodé en UTF-8 : accents, symboles et emoji sont pris en charge.
- Le CRC-16 indique si le message reçu est intact.

## Protocole de la version 2

```
[annonce 300 ms] puis, sur chaque canal en même temps : [morceau n de la trame]
trame = [taille : 1 octet ou plus] [message UTF-8, sans limite] [CRC-16 : 2 octets]
```

| Mode | Canaux | Annonce | Canal 1 (bit 0 / bit 1) | Canal suivant |
|------|--------|---------|-------------------------|---------------|
| Ultrason | 4 | 16 600 Hz | 17 200 / 17 400 Hz | + 400 Hz |
| Audible | 8 | 2 000 Hz | 2 600 / 2 800 Hz | + 400 Hz |

- La trame est coupée en N morceaux à la suite (complétés par des zéros), un par canal.
- 50 ms par bit sur chaque canal. Le volume est partagé entre les canaux ; l'annonce, jouée seule, est à plein volume.
- Top de départ : l'instant où l'annonce a perdu la moitié de sa force (−6 dB).
- Chaque bit est lu en moyennant les mesures sur ± 10 ms autour de son milieu.
- Le début du canal 1 donne la taille, donc la longueur des morceaux.
- Un faux départ (bruit après une fausse annonce) est ignoré : sans écart net entre le 0 et le 1 des canaux, le récepteur n'y croit pas.
- Le récepteur cadence la lecture sur l'horloge audio, pas sur celle du navigateur.

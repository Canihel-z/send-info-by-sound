# Echo-Link

Le projet est inspiré d'Aywen, un youtubeur qui m'inspire beaucoup par ses projets et par son parcours.

Echo-Link est une application web qui envoie un message texte d'un appareil à un autre **uniquement par le son**.
L'émetteur transforme le texte en bits, joués sous forme de fréquences ; le récepteur les capte au micro et reconstruit le message (décodage).

## Utilisation

1. Sur l'appareil récepteur : cliquer sur **Écouter** (autoriser le micro).
2. Sur l'appareil émetteur : écrire le message et cliquer sur **Envoyer** (ou `Ctrl + Entrée`).
3. Le texte s'affiche au fur et à mesure côté récepteur, avec un indicateur d'intégrité.

Deux modes sont disponibles, et le récepteur détecte automatiquement celui qui est utilisé :

| Mode | Préambule | Bit 0 | Bit 1 | Remarque |
|------|-----------|-------|-------|----------|
| Ultrason | 17 000 Hz | 17 800 Hz | 18 600 Hz | Quasi inaudible, dépend du matériel |
| Audible | 2 400 Hz | 3 200 Hz | 4 000 Hz | Fonctionne partout |

> Le micro nécessite HTTPS (ou `localhost`). Gardez la page du récepteur au premier plan pendant la réception.

## Protocole

```
[préambule 400 ms] [longueur : 1 octet] [message UTF-8 : 1 à 120 octets] [CRC-8 : 1 octet]
```

- Modulation FSK, 100 ms par bit (environ 0,8 s par caractère simple).
- La fin du préambule sert de top de synchronisation : chaque bit est lu en son milieu.
- Le texte est encodé en UTF-8 : accents, symboles et emoji sont pris en charge.
- Le CRC-8 indique si le message reçu est intact.

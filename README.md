# minecraft-mcp

Un serveur MCP qui fait jouer un bot dans un serveur Minecraft Java 26.2 (mode hors ligne).
Ses outils : les touches et la souris du joueur, Observer, Aller à, Miner, Fabriquer, Parler, Stop,
la carte Obtenir (un objectif, le bot trouve seul le chemin), le Pilote (un tour de boucle autonome : objectif suivant, réalisation, vérification), et une commande « /… » par commande que le serveur autorise au bot. Le bot évite les incidents : arme en main quand un ennemi est en vue, combat s'il peut gagner, fuite sinon (toujours devant un creeper), repas avant d'avoir faim, chemins prudents (pas de lave, pas de grande chute) ; l'action reprend ensuite.

## Lancer

```sh
docker build -t minecraft-mcp .
docker run -p 8095:8095 -e MINECRAFT_MCP_KEY=$(openssl rand -hex 24) \
  -e MINECRAFT_HOST=mon-serveur -e MINECRAFT_PORT=25565 -e MINECRAFT_BOT=PlateauBot minecraft-mcp
```

Adresse MCP : `http://<hôte>:8095/mcp`, avec la clé en `Authorization: Bearer <clé>` ou `?key=<clé>`.

## Licence

MIT

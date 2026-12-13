# minecraft-mcp

Un serveur MCP qui fait jouer un bot dans un serveur Minecraft Java 26.2 (mode hors ligne).
Ses outils : les touches et la souris du joueur, Observer, Aller à, Miner, Fabriquer, Parler, Stop,
et une commande « /… » par commande que le serveur autorise au bot. Le bot s'arrête si un ennemi approche.

## Lancer

```sh
docker build -t minecraft-mcp .
docker run -p 8095:8095 -e MINECRAFT_MCP_KEY=$(openssl rand -hex 24) \
  -e MINECRAFT_HOST=mon-serveur -e MINECRAFT_PORT=25565 -e MINECRAFT_BOT=PlateauBot minecraft-mcp
```

Adresse MCP : `http://<hôte>:8095/mcp`, avec la clé en `Authorization: Bearer <clé>` ou `?key=<clé>`.

## Licence

MIT

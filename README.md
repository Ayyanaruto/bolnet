# Bolnet

Single-package project: React client (Vite) + Fastify server, one `package.json`.

## Structure

```
src/
├── client/   # React app (Vite root)
├── server/   # Fastify: routes, nlu, sources, answer, session, voice
└── shared/   # types used by both
```

## Development

```
npm install
npm run dev     # Vite dev server + Fastify, proxies /api to Fastify
```

## Build & run

```
npm run build   # vite build (client) + tsup (server)
npm start        # Fastify serves /api/* and dist/client
```

## Docker

```
cp .env.example .env
docker compose up --build
```

# Deployment notes

## Health checks

`GET /api/health` checks both Redis and MariaDB with short timeouts. It returns `200` only when both required dependencies are available and `503` otherwise. The response includes the deployment ID and simple per-dependency `ok` or `unavailable` states; it does not include credentials, connection strings, or internal exception messages.

The response stops waiting for either dependency after two seconds. This bounds the health request, but it does not cancel an underlying Redis or MariaDB operation that ignores or does not support cancellation; that operation may settle later in the background.

The container health check calls this endpoint, so an unavailable database or Redis instance makes the container unhealthy.

## Runtime directories

The runtime image creates these writable directories for the non-root `nextjs` user (UID/GID 1001):

- `/app/mapsets/audio`
- `/app/mapsets/backgrounds`
- `/app/mapsets/skins`
- `/app/tmp`

Imported media under `/app/mapsets` should normally be backed by persistent storage. A bind mount or named volume must be writable by UID/GID 1001. The `/app/tmp` directory can remain ephemeral unless an operator has a specific recovery requirement.

Media URLs carry a per-session token that resolves to the file through Redis with a seven-day TTL, so a recorded link never matches across sessions and stops resolving once its session expires. Files on disk keep opaque names, so neither the URL nor the path exposes mapset or skin ids. Deployments that imported media before opaque names existed keep their id-based names until the migration renames the files on disk and updates the database rows. The image ships the bun runtime and the migration script, so run it inside the container once after upgrading with `docker exec -it <container> bun scripts/anonymize-media.ts`; rows whose file is already missing keep their current name with a warning. It is safe to rerun.

Example volume layout:

```yaml
services:
    app:
        volumes:
            - ./mapsets:/app/mapsets
            - ./tmp:/app/tmp
```

Create host bind-mount directories with appropriate ownership and permissions before starting the container. Do not make them world-writable as a shortcut.

## Serving mapset media

Game media is served from `/mapsets/<category>/<token>` where the category is `audio`, `backgrounds`, or `skins`. The token is session-scoped and resolves to the file through Redis, so the app serves these paths through a route handler with cache headers, ETags, and HTTP range support, and no extra configuration is needed.

A static file server can no longer serve these paths from a mounted media directory, because the proxy has no way to turn a token into a file. Offload by proxying `/mapsets/` to the app instead. Caddy example, with the app listening on port 3000:

```caddyfile
handle /mapsets/* {
    reverse_proxy localhost:3000
}
```

Nginx example:

```nginx
location /mapsets/ {
    proxy_pass http://127.0.0.1:3000;
}
```

Both pass range requests and the app's cache headers through unchanged, so client behavior does not depend on where TLS terminates.

## Publishing checks

The Docker publishing workflow runs `bun run check`, `bun run test`, and `bun run build` before the Docker job. The check command generates Prisma Client before linting and type-checking, so it also works from a clean checkout. Image login, build, and push steps do not run when the quality job fails.

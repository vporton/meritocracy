import { existsSync } from 'node:fs';
import type { Express } from 'express';

// Register only fixed, build-generated pages on the configured frontend host.
// The generic static server disables directory indexes, so otherwise a direct
// visit can fall through to the prerendered homepage.
export function registerPrerenderedPage(
  app: Express, route: string, htmlPath: string, isFrontendHost: (host?: string) => boolean,
): void {
  if (!existsSync(htmlPath)) return;
  app.get(route, (req, res, next) => {
    if (!isFrontendHost(req.hostname)) return next();
    res.sendFile(htmlPath);
  });
}

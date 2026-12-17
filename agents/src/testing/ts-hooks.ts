/**
 * Lets Node run the TypeScript sources directly (tests and the pull-the-plug demo start the agents
 * as a real child process without a build): an import of `./x.js` from a `.ts` file loads `./x.ts`.
 * Used with `--experimental-transform-types --conditions=@night-watch/source --import <this file>`.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.endsWith(".ts")
    ) {
      const ts = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(join(__dirname, "../../package.json"), "utf-8")
);

export const SERVER_VERSION: string = pkg.version;
export const SERVER_NAME = "a9t";

/** Default HTTP server port */
export const DEFAULT_PORT = 4010;

/** Env var names */
export const ENV_PORT = "PORT";
export const ENV_DATABASE_URL = "DATABASE_URL";
export const ENV_JWT_SECRET = "JWT_SECRET";
export const ENV_ALLOWED_ORIGINS = "ALLOWED_ORIGINS";

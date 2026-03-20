import {
  ENV_JWT_SECRET,
  ENV_DATABASE_URL,
  ENV_ALLOWED_ORIGINS,
  DEFAULT_PORT,
  ENV_PORT,
} from "./constants.js";

export interface EnvConfig {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  allowedOrigins: string[];
}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    console.error(`Missing required env: ${name}`);
    process.exit(1);
  }
  return value.trim();
}

function getOptionalEnv(name: string, defaultValue: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") return defaultValue;
  return value.trim();
}

function parsePort(): number {
  const raw = getOptionalEnv(ENV_PORT, String(DEFAULT_PORT));
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
    console.error(`Invalid ${ENV_PORT}: must be 1-65535`);
    process.exit(1);
  }
  return parsed;
}

/**
 * Load and validate environment configuration.
 * Exits process if required vars are missing or invalid.
 */
export function loadEnv(): EnvConfig {
  const jwtSecret = getRequiredEnv(ENV_JWT_SECRET);
  if (jwtSecret.length < 32) {
    console.error(`${ENV_JWT_SECRET} must be at least 32 characters`);
    process.exit(1);
  }

  const originsRaw = getOptionalEnv(ENV_ALLOWED_ORIGINS, "");
  const allowedOrigins = originsRaw
    ? originsRaw.split(",").map((o) => o.trim()).filter(Boolean)
    : [];

  return {
    port: parsePort(),
    databaseUrl: getRequiredEnv(ENV_DATABASE_URL),
    jwtSecret,
    allowedOrigins,
  };
}

/// <reference types="astro/client" />

/** Injected by vite.define from site.config.mjs */
declare const __SITE_PREVIEW__: boolean;
declare const __SITE_BLOCK_BOTS__: boolean;

declare namespace App {
  interface Locals {
    /** Set by src/middleware.ts on /awesome/* and /api/awesome/* once requireAdmin passes. */
    admin?: { login: string };
  }
}

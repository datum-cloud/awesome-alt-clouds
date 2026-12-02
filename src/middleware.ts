import { defineMiddleware } from "astro:middleware";
import { handleAdminRequest } from "./lib/admin/guard";
import { ensureModePublished } from "./lib/intake/mode";

export const onRequest = defineMiddleware((context, next) => {
  void ensureModePublished(); // once per process; never throws, never delays the request
  return handleAdminRequest(context as unknown as Parameters<typeof handleAdminRequest>[0], next);
});

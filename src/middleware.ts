import { defineMiddleware } from "astro:middleware";
import { handleAdminRequest } from "./lib/admin/guard";

export const onRequest = defineMiddleware((context, next) =>
  handleAdminRequest(context as unknown as Parameters<typeof handleAdminRequest>[0], next)
);
